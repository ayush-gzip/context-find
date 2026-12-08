/**
 * Transcript discovery, scanning and rendering.
 *
 * This mirrors src/context_find/store.py, which stays the canonical implementation
 * and is the copy shipped to remote machines over ssh. test/golden.test.ts
 * renders the same fixture through both and fails if they ever drift.
 */
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { homedir } from "node:os";
import { join, basename, dirname, resolve, sep } from "node:path";
import { debug } from "./debug.ts";
import { agyDbs, agyRoots, agyStamp, readChat, type AgyStep } from "./agy.ts";

/** Preambles Claude Code injects into a user turn. Never what the human typed. */
const SKIP_PREFIXES = [
  "<local-command-caveat>", "<local-command-stdout>", "<command-name>",
  "<command-message>", "<command-args>", "<system-reminder>",
  "<ide_opened_file>", "<ide_selection>", "Caveat: The messages below",
];

const ARG_KEYS = ["command", "file_path", "pattern", "path", "query", "url",
                  "description", "prompt", "skill"];

const ANSI_ESCAPE_RE =
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)?|[P^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

export function sanitizeTerminalText(text: string): string {
  if (!text) return "";
  return text.replace(ANSI_ESCAPE_RE, "");
}

/** Codex injects its own wrappers into the user turn. */
const CODEX_SKIP_PREFIXES = [
  "# AGENTS.md instructions", "<environment_context>", "<user_instructions>",
  "<INSTRUCTIONS>", "<recommended_plugins>",
];

export const SOURCES = ["claude", "codex", "agy"] as const;
export type Source = (typeof SOURCES)[number];

export type Style = "user" | "assistant" | "tool" | "meta" | "text";
export type Line = [Style, string];

export interface Session {
  path: string;
  cwd: string;
  branch: string;
  summary: string;
  mtime: number;
  host: string | null;
  source: Source;
  sid: string;
}

export function sessionId(session: Session): string {
  // Codex file names are rollout-<timestamp>-<uuid>, so the id comes from
  // session_meta instead of the stem.
  return session.sid || basename(session.path).replace(/\.jsonl$/, "");
}

/** Codex rollout store. CODEX_HOME wins, as the Codex CLI itself does. */
export function codexRoots(): string[] {
  const base = process.env["CODEX_HOME"];
  const root = join(base ?? join(homedir(), ".codex"), "sessions");
  return isDir(root) ? [root] : [];
}

let extraConfigDirs: string[] = [];

/** Claude config dirs from --extra-dir, searched as if each were a CLAUDE_CONFIG_DIR. */
export function setExtraConfigDirs(dirs: string[]): void {
  extraConfigDirs = dirs.map((dir) => resolve(dir));
}

/** Every transcript store on this machine: CLAUDE_CONFIG_DIR, then --extra-dir, then ~/.claude. */
export function projectsRoots(): string[] {
  const roots: string[] = [];
  const base = process.env["CLAUDE_CONFIG_DIR"];
  const candidates = [...(base ? [base] : []), ...extraConfigDirs, join(homedir(), ".claude")];
  for (const candidate of candidates) {
    const root = join(candidate, "projects");
    if (!roots.includes(root) && isDir(root)) roots.push(root);
  }
  return roots;
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

type Found = [path: string, source: Source];

/** The transcript stores to scan. A search worker has none of the main thread's
 *  module state (--extra-dir, env), so the main thread passes these in. */
export interface StoreRoots { claude: string[]; codex: string[]; agy: string[] }

export function storeRoots(): StoreRoots {
  return { claude: projectsRoots(), codex: codexRoots(), agy: agyRoots() };
}

export function transcripts(root?: string, roots: StoreRoots = storeRoots()): Found[] {
  if (root) {
    const paths: string[] = [];
    walk(root, paths);
    return paths.map((path) => [path, "claude"] as Found);
  }
  const found: Found[] = [];
  for (const base of roots.claude) {
    const paths: string[] = [];
    walk(base, paths);
    found.push(...paths.map((path) => [path, "claude"] as Found));
  }
  for (const base of roots.codex) {
    const paths: string[] = [];
    walk(base, paths);
    found.push(...paths
      .filter((path) => basename(path).startsWith("rollout-"))
      .map((path) => [path, "codex"] as Found));
  }
  for (const base of roots.agy) {
    found.push(...agyDbs(join(base, "conversations")).map((path) => [path, "agy"] as Found));
  }
  return found;
}

export function conversationCounts(): Record<string, number> {
  const tally: Record<string, number> = { claude: 0, codex: 0, agy: 0, last: 0 };
  for (const [path, source] of transcripts()) {
    tally[source] = (tally[source] ?? 0) + 1;
    try {
      tally["last"] = Math.max(tally["last"]!, fileTime(path, source));
    } catch { /* skip unreadable file */ }
  }
  return tally;
}

export function relativeTime(stamp?: number, now?: number): string {
  if (!stamp) return "never";
  const gap = Math.max((now ?? Date.now() / 1000) - stamp, 0);
  const steps: [number, number, string][] = [
    [90, 1, "second"], [5400, 60, "minute"], [172800, 3600, "hour"],
    [1209600, 86400, "day"], [7776000, 604800, "week"],
  ];
  for (const [limit, size, unit] of steps) {
    if (gap < limit) {
      const count = Math.max(Math.trunc(gap / size), 1);
      return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
    }
  }
  const count = Math.max(Math.trunc(gap / 2592000), 1);
  return `${count} month${count === 1 ? "" : "s"} ago`;
}

/** Last change of a transcript, in seconds. An agy chat also changes in its write-ahead log. */
function fileTime(path: string, source: Source): number {
  return (source === "agy" ? agyStamp(path).mtime : statSync(path).mtimeMs) / 1000;
}

/** Codex rollouts open with a session_meta line; Claude transcripts do not.
 *  An agy chat is a .db file. */
export function detectSource(path: string): Source {
  if (path.endsWith(".db")) return "agy";
  try {
    const head = readFileSync(path, "utf8").slice(0, 400);
    return head.includes('"session_meta"') ? "codex" : "claude";
  } catch {
    return "claude";
  }
}

export function codexText(payload: Record<string, any>): string {
  return (payload["content"] ?? [])
    .filter((b: any) => b && typeof b === "object" &&
      ["input_text", "output_text", "text"].includes(b.type))
    .map((b: any) => b.text ?? "")
    .join("\n");
}

export function startsWithCodexSkipped(text: string): boolean {
  return CODEX_SKIP_PREFIXES.some((prefix) => text.startsWith(prefix));
}

function walk(dir: string, found: string[]): void {
  let items;
  try {
    items = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const item of items) {
    const path = join(dir, item.name);
    // subagent sidechains have no session of their own to resume; claude-mem's
    // observer sessions are bot chatter under ~/.claude-mem, not real conversations
    if (item.isDirectory()) {
      if (item.name !== "subagents" && !item.name.includes("claude-mem-observer-sessions")) walk(path, found);
    } else if (item.name.endsWith(".jsonl")) {
      found.push(path);
    }
  }
}

export function entries(path: string): Record<string, any>[] {
  return [...eachEntry(path)];
}

function parseEntry(line: string): Record<string, any> | undefined {
  if (!line.trim()) return undefined;
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    /* a partially written line is not fatal */
  }
  return undefined;
}

/** Entries one at a time, read in 1 MB pieces: a transcript can be hundreds of
 *  MB, and holding all of it parsed at once costs the daemon that much memory. */
export function* eachEntry(path: string): Generator<Record<string, any>> {
  const fd = openSync(path, "r"),
    buffer = Buffer.alloc(1 << 20),
    decoder = new StringDecoder("utf8");
  let rest = "";
  try {
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0; ) {
      // Only the new piece is searched, so a line of many MB is not scanned again each time.
      const text = decoder.write(buffer.subarray(0, n));
      let start = 0;
      for (let end; (end = text.indexOf("\n", start)) !== -1; start = end + 1) {
        const entry = parseEntry(rest + text.slice(start, end));
        rest = "";
        if (entry) yield entry;
      }
      rest += text.slice(start);
    }
    const last = parseEntry(rest + decoder.end());
    if (last) yield last;
  } finally {
    closeSync(fd);
  }
}

export function plainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && typeof b === "object" && b.type === "text")
      .map((b) => b.text ?? "")
      .join("\n");
  }
  return "";
}

export function startsWithSkipped(text: string): boolean {
  return SKIP_PREFIXES.some((prefix) => text.startsWith(prefix));
}

type Header = [cwd: string, branch: string, summary: string, sid: string];

/** Header from the first real user turn, or null. */
export function header(path: string, source?: Source): Header | null {
  const kind = source ?? detectSource(path);
  if (kind === "codex") return codexHeader(path);
  if (kind === "agy") return agyHeader(path, readChat(path));
  let cwd: string | null = null;
  let branch = "-";
  for (const entry of eachEntry(path)) {
    if (entry["type"] !== "user" || !entry["cwd"]) continue;
    cwd = entry["cwd"];
    branch = entry["gitBranch"] || "-";
    let body = plainText(entry["message"]?.content).trim();
    // A ! command: the command is the title; its output is not a prompt.
    if (body.startsWith("<bash-stdout>")) continue;
    const shell = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(body);
    if (shell) body = "! " + shell[1]!.trim();
    if (cwd && body && !startsWithSkipped(body)) {
      return [cwd, branch, sanitizeTerminalText(body.split(/\s+/).join(" ")), stem(path)];
    }
  }
  return cwd ? [cwd, branch, "(no prompt text)", stem(path)] : null;
}

function stem(path: string): string {
  return basename(path).replace(/\.jsonl$/, "");
}

function agyHeader(path: string, chat: { steps: AgyStep[]; cwd: string }): Header | null {
  const prompt = chat.steps.find((s) => s.user?.text)?.user!.text,
    id = basename(path).replace(/\.db$/, "");
  if (prompt) return [chat.cwd, "-", sanitizeTerminalText(prompt.split(/\s+/).join(" ")), id];
  return chat.cwd ? [chat.cwd, "-", "(no prompt text)", id] : null;
}

/** What the human typed, what the agent replied, and the shell commands it ran. */
function agyText(steps: AgyStep[]): string {
  const parts: string[] = [];
  for (const s of steps) {
    const t = s.user?.text ?? s.agent ?? s.tool?.command.trim();
    if (t) parts.push(t);
  }
  return parts.join("\n");
}

function codexHeader(path: string): Header | null {
  let cwd: string | null = null;
  let sid = "";
  for (const entry of eachEntry(path)) {
    const payload = entry["payload"] ?? {};
    if (entry["type"] === "session_meta") {
      cwd = payload.cwd ?? null;
      sid = payload.session_id ?? payload.id ?? "";
      continue;
    }
    if (entry["type"] === "response_item" && payload.type === "message" &&
        payload.role === "user") {
      const body = codexText(payload).trim();
      if (cwd && body && !startsWithCodexSkipped(body)) {
        return [cwd, "-", sanitizeTerminalText(body.split(/\s+/).join(" ")), sid];
      }
    }
  }
  return cwd ? [cwd, "-", "(no prompt text)", sid] : null;
}

export function stripReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ");
}

/** Text of one entry if it is part of the real conversation - what the human typed
 *  and what the agent replied. Tool output, reasoning, and every injected block
 *  (skill catalogs, system reminders, session boilerplate) are left out, so a
 *  search for "elastic" finds sessions that actually discuss it, not ones that
 *  merely carry the aws-containers skill blurb. Original case; callers lowercase
 *  to match. */
function messageText(entry: Record<string, any>, source: Source): string | null {
  if (source === "codex") {
    const p = entry["payload"] ?? {};
    if (entry["type"] !== "response_item" || p.type !== "message") return null;
    if (p.role !== "user" && p.role !== "assistant") return null;
    const t = codexText(p).trim();
    return t && !(p.role === "user" && startsWithCodexSkipped(t)) ? t : null;
  }
  const role = entry["type"];
  if (role !== "user" && role !== "assistant") return null;
  let t = plainText(entry["message"]?.content).trim();
  if (!t) return null;
  if (role === "user") {
    t = stripReminders(t).trim();
    if (!t || startsWithSkipped(t)) return null;
  }
  return t;
}

/** Lines of a file from byte `from` up to byte `size`, read in 1 MB pieces.
 *  `mark.end` is the byte after the last line that ended with a newline. A final
 *  line without a newline is yielded with complete=false. */
function* entriesFrom(path: string, from: number, size: number, mark: { end: number }):
    Generator<{ entry: Record<string, any>; complete: boolean }> {
  const fd = openSync(path, "r"), buffer = Buffer.alloc(1 << 20);
  let pieces: Buffer[] = [], at = from;
  mark.end = from;
  try {
    while (at < size) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - at), at);
      if (n <= 0) break;
      let start = 0;
      for (let end; (end = buffer.indexOf(10, start)) !== -1 && end < n; start = end + 1) {
        pieces.push(Buffer.from(buffer.subarray(start, end)));
        const entry = parseEntry(Buffer.concat(pieces).toString("utf8"));
        pieces = [];
        mark.end = at + end + 1;
        if (entry) yield { entry, complete: true };
      }
      if (start < n) pieces.push(Buffer.from(buffer.subarray(start, n)));
      at += n;
    }
    if (pieces.length) {
      const entry = parseEntry(Buffer.concat(pieces).toString("utf8"));
      if (entry) yield { entry, complete: false };
    }
  } finally {
    closeSync(fd);
  }
}

/** The line the query sits on, whitespace-collapsed and windowed to ~140 chars
 *  around the hit, for the row preview. Kept identical to store.py _snippet. */
function matchSnippet(text: string, needle: string): string | null {
  const i = text.toLowerCase().indexOf(needle);
  if (i < 0) return null;
  const start = text.lastIndexOf("\n", i) + 1;
  let end = text.indexOf("\n", i);
  if (end < 0) end = text.length;
  const line = text.slice(start, end).replace(/\s+/g, " ").trim();
  const MAX = 140;
  if (line.length <= MAX) return sanitizeTerminalText(line);
  const at = line.toLowerCase().indexOf(needle);
  const from = Math.max(0, at - 40);
  const clip = line.slice(from, from + MAX);
  return sanitizeTerminalText((from > 0 ? "…" : "") + clip + (from + MAX < line.length ? "…" : ""));
}

// Message text is about 1% of a transcript, so the daemon keeps it, and the
// header. A file that only grew (same inode, same start) is read from the last
// complete line; any other change reads the whole file again.
type Cached = {
  size: number; mtime: number; ino: number;
  /** Text of the lines up to `offset`, which ends after a newline. */
  committed: string; offset: number;
  /** Text of a last line that has no newline yet but is already valid JSON. */
  tail: string;
  /** First bytes of the file, to notice a file rewritten in place. */
  fingerprint: string;
  text: string;
  head?: Header | null;
};
const searchCache = new Map<string, Cached>();
const FINGERPRINT_BYTES = 256;

function fingerprintOf(path: string, size: number): string {
  const fd = openSync(path, "r"), buffer = Buffer.alloc(Math.min(FINGERPRINT_BYTES, size));
  try {
    readSync(fd, buffer, 0, buffer.length, 0);
  } finally {
    closeSync(fd);
  }
  return buffer.toString("latin1");
}

/** A chat is a database, so any change reads all of it again. */
function cachedAgy(path: string): Cached {
  const { size, mtime, ino } = agyStamp(path),
    hit = searchCache.get(path);
  if (hit && hit.size === size && hit.mtime === mtime && hit.ino === ino) return hit;
  const chat = readChat(path), text = agyText(chat.steps);
  const entry: Cached = {
    size, mtime, ino, committed: text, offset: 0, tail: "", fingerprint: "", text,
    head: agyHeader(path, chat),
  };
  searchCache.set(path, entry);
  return entry;
}

function cached(path: string, source: Source): Cached {
  if (source === "agy") return cachedAgy(path);
  const { size, mtimeMs, ino } = statSync(path),
    hit = searchCache.get(path);
  if (hit && hit.size === size && hit.mtime === mtimeMs && hit.ino === ino) return hit;
  const fingerprint = fingerprintOf(path, size),
    grew = !!hit && hit.ino === ino && size > hit.size && hit.fingerprint === fingerprint;
  const mark = { end: 0 }, parts: string[] = [];
  let tail = "";
  for (const { entry, complete } of entriesFrom(path, grew ? hit!.offset : 0, size, mark)) {
    const t = messageText(entry, source);
    if (!t) continue;
    if (complete) parts.push(t); else tail = t;
  }
  const base = grew ? hit!.committed : "",
    committed = parts.length ? (base ? base + "\n" : "") + parts.join("\n") : base,
    // The old header stays right unless it was still waiting for a real user turn.
    keepHead = grew && hit!.head && hit!.head[2] !== "(no prompt text)",
    entry: Cached = {
      size, mtime: mtimeMs, ino, committed, offset: mark.end, tail, fingerprint,
      text: tail ? (committed ? committed + "\n" + tail : tail) : committed,
      head: keepHead ? hit!.head : undefined,
    };
  searchCache.set(path, entry);
  return entry;
}
const cachedSearchText = (path: string, source: Source) => cached(path, source).text;
function cachedHeader(path: string, source: Source) {
  const entry = cached(path, source);
  if (entry.head === undefined) entry.head = header(path, source);
  return entry.head;
}

/** Fills the search cache a file at a time, so the caller keeps answering. */
export async function warmSearch(roots?: StoreRoots): Promise<void> {
  for (const [path, source] of transcripts(undefined, roots)) {
    try {
      cachedHeader(path, source);
    } catch {
      /* unreadable file, skip */
    }
    await new Promise((r) => setImmediate(r));
  }
}

export function searchLocalTranscripts(query = "", root?: string, roots?: StoreRoots): Session[] {
  const started = Date.now();
  const needle = query.toLowerCase();
  const candidates = transcripts(root, roots);
  if (!root) {
    const live = new Set(candidates.map(([path]) => path));
    for (const path of searchCache.keys()) if (!live.has(path)) searchCache.delete(path);
  }
  const found: Session[] = [];
  let skipped = 0;
  let errors = 0;
  for (const [path, source] of candidates) {
    try {
      let summary: string | null = null;
      if (needle) {
        const text = cachedSearchText(path, source);
        if (!text.toLowerCase().includes(needle)) {
          skipped += 1;
          continue;
        }
        summary = matchSnippet(text, needle);
      }
      const head = cachedHeader(path, source);
      if (!head) {
        skipped += 1;
        continue;
      }
      found.push({
        path, cwd: head[0], branch: head[1], summary: summary ?? head[2],
        mtime: fileTime(path, source), host: null, source, sid: head[3],
      });
    } catch {
      /* unreadable file, skip */
      errors += 1;
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  debug(`local scan completed: ${candidates.length} candidates, ${found.length} matched, ${skipped} skipped, ${errors} errors, ${Date.now() - started}ms`);
  return found;
}

export function toolArg(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  for (const key of ARG_KEYS) {
    const value = (payload as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) return value.split(/\s+/).join(" ");
  }
  return "";
}

function timeOfDay(stamp: unknown): string {
  if (typeof stamp !== "string" || stamp.length < 16) return "";
  const moment = new Date(stamp);
  if (Number.isNaN(moment.getTime())) return stamp.slice(11, 16);
  return String(moment.getHours()).padStart(2, "0") + ":" +
         String(moment.getMinutes()).padStart(2, "0");
}

const BLANK = /^\s+$/;

/**
 * Greedy wrap matching Python textwrap.wrap defaults, which store.py uses.
 * Whitespace runs inside a line are preserved, dropped at a line break, and
 * a word longer than the width is broken rather than left to overflow.
 */
function wrap(text: string, width: number): string[] {
  const chunks = text.split(/(\s+)/).filter((chunk) => chunk !== "");
  const lines: string[] = [];
  let current: string[] = [];
  let length = 0;

  const flush = () => {
    while (current.length && BLANK.test(current[current.length - 1]!)) current.pop();
    const line = current.join("");
    if (line) lines.push(line);
    current = [];
    length = 0;
  };

  for (const chunk of chunks) {
    if (current.length === 0 && BLANK.test(chunk)) continue;
    if (length + chunk.length <= width) {
      current.push(chunk);
      length += chunk.length;
      continue;
    }
    flush();
    if (BLANK.test(chunk)) continue;
    let rest = chunk;
    while (rest.length > width) {
      lines.push(rest.slice(0, width));
      rest = rest.slice(width);
    }
    if (rest) {
      current = [rest];
      length = rest.length;
    }
  }
  flush();
  return lines.length ? lines : [""];
}

export function renderTranscript(path: string, width = 100, showAll = false, asciiOnly = false,
                       source?: Source): Line[] {
  const kind = source ?? detectSource(path);
  if (kind === "codex") return renderCodex(path, width, showAll, asciiOnly);
  if (kind === "agy") return renderAgy(path, width, showAll, asciiOnly);
  const [bar, gear, arrow] = asciiOnly ? ["-", "*", "->"] : ["─", "⚙", "⤷"];
  const cols = Math.max(Math.trunc(width), 30);
  const out: Line[] = [];

  const speaker = (label: string, stamp: string, style: Style) => {
    const tail = stamp ? "  " + stamp : "";
    const fill = Math.max(cols - label.length - tail.length - 5, 3);
    if (out.length) out.push(["meta", ""]);
    out.push([style, bar!.repeat(2) + " " + label + " " + bar!.repeat(fill) + tail]);
  };

  const body = (text: string) => {
    for (const para of sanitizeTerminalText(text).split("\n")) {
      if (!para.trim()) {
        out.push(["text", ""]);
        continue;
      }
      for (const line of wrap(para, cols - 4)) out.push(["text", "   " + line]);
    }
  };

  for (const entry of entries(path)) {
    const kind = entry["type"];
    const stamp = timeOfDay(entry["timestamp"]);
    const message = entry["message"];
    const msgObj = (message && typeof message === "object") ? message : {};
    const content = msgObj.content;

    if (kind === "user") {
      const results = Array.isArray(content)
        ? content.filter((b) => b && typeof b === "object" && b.type === "tool_result")
        : [];
      const text = plainText(content).trim();
      if (results.length && !text) {
        if (showAll) {
          for (const block of results) {
            const size = String(block.content ?? "").length;
            out.push(["meta", `   ${arrow} result, ${size} chars`]);
          }
        }
        continue;
      }
      if (!text || (startsWithSkipped(text) && !showAll)) continue;
      speaker("You", stamp, "user");
      body(text);
    } else if (kind === "assistant") {
      for (const block of Array.isArray(content) ? content : []) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && (block.text ?? "").trim()) {
          speaker("Claude", stamp, "assistant");
          body(String(block.text).trim());
        } else if (block.type === "tool_use") {
          const toolName = sanitizeTerminalText(String(block.name ?? "?"));
          const toolInput = sanitizeTerminalText(toolArg(block.input));
          const line = `   ${gear} ${toolName}  ${toolInput}`;
          out.push(["tool", line.slice(0, cols - 1)]);
        }
      }
    } else if (showAll) {
      out.push(["meta", "   · " + String(kind)]);
    }
  }

  return out.length ? out : [["meta", "(nothing to show)"]];
}

/** Codex rollouts: response_item envelopes rather than Claude's flat turns. */
function renderCodex(path: string, width: number, showAll: boolean,
                     asciiOnly: boolean): Line[] {
  const [bar, gear] = asciiOnly ? ["-", "*"] : ["─", "⚙"];
  const cols = Math.max(Math.trunc(width), 30);
  const out: Line[] = [];

  const speaker = (label: string, stamp: string, style: Style) => {
    const tail = stamp ? "  " + stamp : "";
    const fill = Math.max(cols - label.length - tail.length - 5, 3);
    if (out.length) out.push(["meta", ""]);
    out.push([style, bar!.repeat(2) + " " + label + " " + bar!.repeat(fill) + tail]);
  };

  const body = (text: string) => {
    for (const para of sanitizeTerminalText(text).split("\n")) {
      if (!para.trim()) {
        out.push(["text", ""]);
        continue;
      }
      for (const line of wrap(para, cols - 4)) out.push(["text", "   " + line]);
    }
  };

  for (const entry of entries(path)) {
    const kind = entry["type"];
    const payload = entry["payload"] ?? {};
    const stamp = timeOfDay(entry["timestamp"]);

    if (kind === "response_item" && payload.type === "message") {
      const text = codexText(payload).trim();
      if (!text) continue;
      if (payload.role === "user") {
        if (startsWithCodexSkipped(text) && !showAll) continue;
        speaker("You", stamp, "user");
        body(text);
      } else if (payload.role === "assistant") {
        speaker("Codex", stamp, "assistant");
        body(text);
      } else if (showAll) {
        speaker(String(payload.role), stamp, "meta");
        body(text);
      }
    } else if (kind === "response_item" &&
               ["function_call", "custom_tool_call", "local_shell_call"].includes(payload.type)) {
      const args = sanitizeTerminalText(String(payload.arguments ?? payload.input ?? "").split(/\s+/).join(" "));
      const toolName = sanitizeTerminalText(String(payload.name ?? "?"));
      const line = `   ${gear} ${toolName}  ${args}`;
      out.push(["tool", line.slice(0, cols - 1)]);
    } else if (showAll && kind === "response_item") {
      out.push(["meta", "   · " + String(payload.type)]);
    }
  }

  return out.length ? out : [["meta", "(nothing to show)"]];
}

function clock(ms: number): string {
  if (!ms) return "";
  const moment = new Date(ms);
  return String(moment.getHours()).padStart(2, "0") + ":" + String(moment.getMinutes()).padStart(2, "0");
}

/** Antigravity chats: the user's turns, the agent's replies and its tool calls. */
function renderAgy(path: string, width: number, showAll: boolean, asciiOnly: boolean): Line[] {
  const [bar, gear] = asciiOnly ? ["-", "*"] : ["─", "⚙"];
  const cols = Math.max(Math.trunc(width), 30);
  const out: Line[] = [];

  const speaker = (label: string, stamp: string, style: Style) => {
    const tail = stamp ? "  " + stamp : "";
    const fill = Math.max(cols - label.length - tail.length - 5, 3);
    if (out.length) out.push(["meta", ""]);
    out.push([style, bar!.repeat(2) + " " + label + " " + bar!.repeat(fill) + tail]);
  };

  const body = (text: string) => {
    for (const para of sanitizeTerminalText(text).split("\n")) {
      if (!para.trim()) {
        out.push(["text", ""]);
        continue;
      }
      for (const line of wrap(para, cols - 4)) out.push(["text", "   " + line]);
    }
  };

  for (const step of readChat(path).steps) {
    if (step.user) {
      speaker("You", clock(step.time), "user");
      body(step.user.text);
    } else if (step.agent) {
      speaker("Antigravity", clock(step.time), "assistant");
      body(step.agent);
    } else if (step.tool) {
      const line = `   ${gear} ${sanitizeTerminalText(step.tool.name)}  ${sanitizeTerminalText(step.tool.summary)}`;
      out.push(["tool", line.slice(0, cols - 1)]);
    } else if (showAll) {
      out.push(["meta", "   · step " + step.type]);
    }
  }

  return out.length ? out : [["meta", "(nothing to show)"]];
}

export function prettyPath(cwd: string): string {
  const home = sanitizeTerminalText(homedir()).split(sep).join("/");
  const folder = sanitizeTerminalText(cwd).split("\\").join("/");
  return folder.startsWith(home) ? "~" + folder.slice(home.length) : folder;
}
