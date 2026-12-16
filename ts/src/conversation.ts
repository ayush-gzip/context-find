/** Structured local transcripts for the dashboard chat view. Remote sessions keep
 *  the line renderer, because store.py is the copy that runs on remote machines. */
import { closeSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { agyStamp, isFinal, openAgy, readMeta, readSteps, type AgyDb, type AgyStep } from "./agy.ts";
import { askCommand, askScript, titleCommand, titleScript } from "./asks.ts";
import { withLinks, type PathLink } from "./paths.ts";
import {
  codexText,
  plainText,
  sanitizeTerminalText,
  startsWithCodexSkipped,
  startsWithSkipped,
  stripReminders,
  toolArg,
  type Source,
} from "./store.ts";

export interface ChatTool {
  name: string;
  input: string;
  output?: string;
  error?: boolean;
}
export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "tool" | "note";
  text: string;
  time?: number;
  tool?: ChatTool;
  /** Data URLs of images in a user message or a tool result. */
  images?: string[];
  /** The agent's `cfind ask` question, shown in full in place of the command. */
  question?: boolean;
  /** File paths in the text that open the file. */
  links?: PathLink[];
}

const MAX_MESSAGES = 400,
  KEEP_MESSAGES = 1000,
  MAX_TEXT = 100000,
  MAX_TOOL_TEXT = 8000,
  MAX_IMAGE_CHARS = 8 * 1024 * 1024;

const clip = (text: string, max: number) =>
  text.length > max
    ? text.slice(0, max) + `\n… ${text.length - max} more characters`
    : text;
const clean = (text: string, max = MAX_TEXT) =>
  clip(sanitizeTerminalText(text), max);
const stamp = (value: unknown) => {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? undefined : time;
};
/** Claude Code wraps pasted text in these tags; the text inside is the user's.
 *  A title cut at its length limit can end inside a tag, so `>` is optional. */
export const stripPasteTags = (text: string) =>
  text.replace(/<\/?pasted_content\b[^>]*>?/g, "");
const pretty = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value ?? {}, null, 2);

/** Tool results arrive as a string, text blocks, or tool references. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) =>
      b?.type === "text" || b?.type === "input_text"
        ? (b.text ?? "")
        : b?.type === "tool_reference"
          ? `Loaded tool ${b.tool_name}`
          : b?.type === "image" || b?.type === "input_image"
            ? "[Image]"
            : "",
    )
    .filter(Boolean)
    .join("\n");
}

const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp)$/,
  DATA_URL = /^data:(image\/[a-z]+);base64,[A-Za-z0-9+/]+=*$/;
/** Only image types with plain base64 become data URLs. */
function images(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const b of content) {
    const src = b?.source;
    if (
      b?.type === "image" &&
      src?.type === "base64" &&
      IMAGE_TYPE.test(src.media_type) &&
      /^[A-Za-z0-9+/]+=*$/.test(src.data)
    )
      out.push(`data:${src.media_type};base64,${src.data}`);
    if (b?.type === "input_image" && typeof b.image_url === "string") {
      const m = b.image_url.match(DATA_URL);
      if (m && IMAGE_TYPE.test(m[1])) out.push(b.image_url);
    }
  }
  return out;
}

/** Older Codex shell outputs are JSON with the text under "output". */
function codexOutput(output: unknown): string {
  if (typeof output !== "string") return resultText(output);
  try {
    const parsed = JSON.parse(output);
    if (typeof parsed?.output === "string") return parsed.output;
  } catch {}
  return output;
}

function codexSummary(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    const arg =
      toolArg(parsed) ||
      (Array.isArray(parsed?.cmd) ? parsed.cmd.join(" ") : parsed?.cmd);
    if (typeof arg === "string" && arg) return arg;
  } catch {}
  // Code-mode calls wrap the command in JavaScript, e.g. exec_command({cmd:"ls"}).
  const cmd = raw.match(/\bcmd"?\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (cmd)
    try {
      return JSON.parse(`"${cmd[1]}"`);
    } catch {}
  return raw.trim().split("\n")[0] ?? "";
}

/** A /command line or its output, in the tags Claude Code logs them with. */
function localCommand(
  text: string,
): { command?: string; output: string } | undefined {
  const name = /^<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (name) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1];
    return {
      command: clean(`${name[1]} ${args ?? ""}`.trim(), 300),
      output: "",
    };
  }
  const output =
    /^<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/.exec(text);
  return output ? { output: output[2]! } : undefined;
}

/** A `! command` typed in Claude Code, and its output: logged as two user turns
 *  in tags, or one turn when the dashboard ran it. cfind escapes < > & in them. */
function shellCommand(
  text: string,
): { command?: string; output?: string; error?: boolean } | undefined {
  const unescape = (s: string) =>
    s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const input = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(text),
    out =
      /<bash-stdout>([\s\S]*?)<\/bash-stdout>\s*<bash-stderr>([\s\S]*?)<\/bash-stderr>/.exec(
        text,
      );
  if (!input && !(out && text.startsWith("<bash-stdout>"))) return undefined;
  const stdout = unescape(out?.[1] ?? "").trim(),
    stderr = unescape(out?.[2] ?? "").trim();
  return {
    command: input ? unescape(input[1]!).trim() : undefined,
    output: out ? [stdout, stderr].filter(Boolean).join("\n") : undefined,
    error: !stdout && !!stderr,
  };
}

/** Message state for one transcript, built one record at a time. */
class Parser {
  out: ChatMessage[] = [];
  /** Messages trimmed from the front; they stay counted in `omitted`. */
  dropped = 0;
  /** New or changed since the caller last cleared it. */
  changed = new Set<ChatMessage>();
  private tools = new Map<string, ChatMessage>();
  // A command typed in Claude Code's own terminal (/model, /cost) is logged as a
  // caveat, then the command and its output, all with the caveat's promptId.
  private localPrompts = new Set<unknown>();
  private localNote?: ChatMessage;
  /** The last `! command` row, which its output turn fills in. */
  private shellRow?: string;
  readonly source: Source;
  /** The chat's folder, for relative paths in its messages. */
  cwd?: string;
  constructor(source: Source) {
    this.source = source;
  }

  private get count() {
    return this.dropped + this.out.length;
  }
  private push(m: ChatMessage) {
    this.out.push(m);
    this.changed.add(m);
  }
  private tool(
    id: string,
    name: string,
    summary: string,
    input: string,
    time?: number,
  ) {
    const m: ChatMessage = {
      id,
      role: "tool",
      text: clean(summary.split(/\s+/).join(" "), 300),
      time,
      tool: { name: clean(name, 200), input: clean(input, MAX_TOOL_TEXT) },
    };
    this.tools.set(id, m);
    this.push(m);
  }
  /** The agent's `cfind ask` question: its own message, in full, not a cut-off
   *  command row. The call's output is dropped with it. */
  private ask(id: string, question: string, time?: number) {
    this.push({
      id,
      role: "assistant",
      text: clean(question),
      time,
      question: true,
    });
  }
  /** The agent's `cfind title`: a grey line, not a command row. */
  private titled(id: string, title: string, time?: number) {
    this.push({ id, role: "note", text: `Title: ${clean(title)}`, time });
  }
  private result(id: string, output: string, error = false, content?: unknown) {
    const m = this.tools.get(id);
    if (m?.tool) {
      m.tool.output = clean(output, MAX_TOOL_TEXT);
      m.tool.error = error || undefined;
      const pics = images(content);
      if (pics.length) m.images = pics.slice(0, 4);
      this.changed.add(m);
    }
  }
  /** Keeps memory flat for long transcripts; only the newest messages are shown. */
  trim() {
    if (this.out.length <= KEEP_MESSAGES * 2) return;
    const gone = this.out.splice(0, this.out.length - KEEP_MESSAGES);
    this.dropped += gone.length;
    for (const m of gone) {
      if (m.tool) this.tools.delete(m.id);
      this.changed.delete(m);
    }
  }

  handle(entry: Record<string, any>) {
    const cwd = entry["cwd"] ?? entry["payload"]?.cwd;
    if (typeof cwd === "string" && cwd) this.cwd = cwd;
    if (this.source === "codex") this.codexEntry(entry);
    else this.claudeEntry(entry);
  }

  /** Drops the messages of steps from `from` on, so a step that changed is read again. */
  rewind(from: number) {
    for (let m; (m = this.out.at(-1)) && Number.parseInt(m.id) >= from; ) {
      this.out.pop();
      this.tools.delete(m.id);
      this.changed.delete(m);
    }
  }

  /** An Antigravity step. Message ids start with the step number, which rewind() reads. */
  agyStep(step: AgyStep) {
    const id = String(step.idx),
      time = step.time || undefined;
    if (step.user) {
      const pics = step.user.images.slice(0, 4);
      this.push({
        id,
        role: "user",
        text: clean(step.user.text),
        time,
        images: pics.length ? pics : undefined,
      });
    } else if (step.agent) this.push({ id, role: "assistant", text: clean(step.agent), time });
    else if (step.tool) {
      const t = step.tool,
        shell = t.name === "run_command" && t.command,
        asked = shell ? askCommand(t.command, true) : undefined,
        titled = shell ? titleCommand(t.command) : undefined;
      if (asked) return this.ask(id, asked, time);
      if (titled) return this.titled(id, titled, time);
      this.tool(id, t.name, t.summary, pretty(t.args), time);
      // A step still running has no output yet.
      if (t.output || isFinal(step.status)) this.result(id, t.output, t.error);
    }
  }

  /** The last step waits for the user to approve it. */
  agyApproval(step: AgyStep) {
    this.push({ id: `${step.idx}:approval`, role: "note", text: "Waiting for your approval", time: step.time || undefined });
  }

  private codexEntry(entry: Record<string, any>) {
    const p = entry["payload"] ?? {},
      time = stamp(entry["timestamp"]);
    if (entry["type"] !== "response_item") return;
    const id = String(p.id ?? p.call_id ?? this.count);
    if (p.type === "message") {
      const text = codexText(p).trim(),
        pics = p.role === "user" ? images(p.content) : [];
      if (!text && !pics.length) return;
      if (p.role === "user" && !startsWithCodexSkipped(text))
        this.push({
          id,
          role: "user",
          text: clean(text),
          time,
          images: pics.length ? pics : undefined,
        });
      if (p.role === "assistant")
        this.push({ id, role: "assistant", text: clean(text), time });
    } else if (p.type === "function_call" || p.type === "custom_tool_call") {
      const raw = String(p.arguments ?? p.input ?? "");
      let asked: string | undefined, titled: string | undefined;
      // A script with more than the one call keeps its tool row.
      if (p.type === "custom_tool_call") {
        if (raw.match(/exec_command/g)?.length === 1) {
          asked = askScript(raw, true);
          titled = titleScript(raw);
        }
      } else
        try {
          const a = JSON.parse(raw),
            cmd = a.cmd ?? a.command,
            command = Array.isArray(cmd) ? cmd.join(" ") : String(cmd ?? "");
          asked = askCommand(command, true);
          titled = titleCommand(command);
        } catch {}
      if (asked) return this.ask(String(p.call_id ?? id), asked, time);
      if (titled) return this.titled(String(p.call_id ?? id), titled, time);
      this.tool(
        String(p.call_id ?? id),
        String(p.name ?? "tool"),
        codexSummary(raw),
        pretty(raw),
        time,
      );
    } else if (p.type === "local_shell_call") {
      const command = [p.action?.command ?? []].flat().join(" ");
      this.tool(String(p.call_id ?? id), "shell", command, command, time);
    } else if (
      p.type === "function_call_output" ||
      p.type === "custom_tool_call_output" ||
      p.type === "local_shell_call_output"
    )
      this.result(String(p.call_id), codexOutput(p.output), false, p.output);
  }

  private claudeEntry(entry: Record<string, any>) {
    const kind = entry["type"],
      time = stamp(entry["timestamp"]),
      content = entry["message"]?.content;
    if (entry["isSidechain"]) return;
    if (kind === "user" && typeof content === "string") {
      if (entry["isMeta"] && content.startsWith("<local-command-caveat>")) {
        this.localPrompts.add(entry["promptId"]);
        return;
      }
      const shell = shellCommand(content);
      if (shell) {
        const id = String(entry["uuid"] ?? this.count);
        const row = this.shellRow ? this.tools.get(this.shellRow) : undefined;
        // Output with no open row (its command was trimmed or already has output) gets its own row.
        if (shell.command !== undefined || !row || row.tool?.output !== undefined) {
          const command = shell.command ?? "";
          this.tool(id, "Shell", command ? "! " + command : "! command output", command, time);
          this.shellRow = id;
        }
        if (shell.output !== undefined)
          this.result(this.shellRow!, shell.output || "(no output)", shell.error);
        return;
      }
      const local =
        localCommand(content) ??
        // A message typed while a command runs can get the command's promptId.
        (!entry["isMeta"] &&
        entry["origin"]?.kind !== "human" &&
        entry["promptId"] &&
        this.localPrompts.has(entry["promptId"])
          ? { output: content }
          : undefined);
      if (local) {
        const text = clean(local.output.replace(/`/g, "").trim(), 300);
        if (local.command !== undefined)
          this.push(
            (this.localNote = {
              id: String(entry["uuid"] ?? this.count),
              role: "note",
              text: [local.command, text].filter(Boolean).join(": "),
              time,
            }),
          );
        else if (this.localNote && this.out.at(-1) === this.localNote) {
          if (text) {
            this.localNote.text += ": " + text;
            this.changed.add(this.localNote);
          }
        } else if (text)
          this.push({
            id: String(entry["uuid"] ?? this.count),
            role: "note",
            text,
            time,
          });
        return;
      }
    }
    if (kind === "user") {
      // Claude Code reports finished background tasks as a user turn.
      if (entry["origin"]?.kind === "task-notification") {
        const summary = plainText(content).match(
          /<summary>([\s\S]*?)<\/summary>/,
        )?.[1];
        if (summary?.trim())
          this.push({
            id: String(entry["uuid"] ?? this.count),
            role: "note",
            text: clean(summary.trim(), 300),
            time,
          });
        return;
      }
      if (entry["isCompactSummary"]) {
        this.push({
          id: String(entry["uuid"] ?? this.count),
          role: "note",
          text: "Conversation compacted",
          time,
        });
        return;
      }
      for (const b of Array.isArray(content) ? content : [])
        if (b?.type === "tool_result")
          this.result(
            String(b.tool_use_id),
            resultText(b.content),
            !!b.is_error,
            b.content,
          );
      const text = stripPasteTags(stripReminders(plainText(content))).trim(),
        pics = images(content);
      if ((text || pics.length) && !entry["isMeta"] && !startsWithSkipped(text))
        this.push({
          id: String(entry["uuid"] ?? this.count),
          role: "user",
          text: clean(text),
          time,
          images: pics.length ? pics : undefined,
        });
    } else if (kind === "attachment") {
      // A message typed while Claude works is delivered as an attachment.
      const a = entry["attachment"],
        text = stripPasteTags(stripReminders(plainText(a?.prompt))).trim();
      if (a?.type === "queued_command" && a.origin?.kind === "human" && text)
        this.push({
          id: String(entry["uuid"] ?? a.source_uuid ?? this.count),
          role: "user",
          text: clean(text),
          time,
        });
    } else if (kind === "assistant") {
      (Array.isArray(content) ? content : []).forEach((b: any, i: number) => {
        // With thinkingDisplay "updates", the terminal shows the few thinking
        // blocks that carry text as the agent's own lines.
        const said =
          b?.type === "text"
            ? b.text
            : b?.type === "thinking" && entry["thinkingDisplay"] === "updates"
              ? b.thinking
              : "";
        if (String(said ?? "").trim())
          this.push({
            id: `${entry["uuid"] ?? this.count}:${i}`,
            role: "assistant",
            text: clean(String(said).trim()),
            time,
          });
        if (b?.type !== "tool_use") return;
        const bash = b.name === "Bash" && typeof b.input?.command === "string",
          asked = bash ? askCommand(b.input.command, true) : undefined,
          titled = bash ? titleCommand(b.input.command) : undefined;
        if (asked) this.ask(String(b.id), asked, time);
        else if (titled) this.titled(String(b.id), titled, time);
        else
          this.tool(
            String(b.id),
            String(b.name ?? "tool"),
            toolArg(b.input),
            pretty(b.input),
            time,
          );
      });
    }
  }
}

export interface ChatView {
  messages: ChatMessage[];
  omitted: number;
}

/** Follows one transcript: each update reads only the bytes appended since the last. */
export class ConversationReader {
  private parser?: Parser;
  private ino = -1;
  /** Bytes fully read; `pending` holds a line that is not finished yet. */
  private offset = 0;
  private pending = Buffer.alloc(0);
  readonly path: string;
  /** An Antigravity chat is a database: `offset` and `agyTime` are its size and time
   *  with its log, `agyFrom` the first step to read again (new, or still running). */
  private readonly agy: boolean;
  private agyTime = 0;
  private agyFrom = 0;
  private agyOpen?: number;
  private agyTail?: AgyStep;
  constructor(path: string) {
    this.path = path;
    this.agy = path.endsWith(".db");
  }

  /** True once a read has started; the first read of a big chat is `load()`. */
  get started(): boolean {
    return this.ino !== -1;
  }

  /** "reset" when the file was replaced or cut short; otherwise the new or changed
   *  messages that are still in view. */
  update(): "reset" | ChatView {
    if (this.agy) return this.agyUpdate();
    const st = statSync(this.path),
      reset = this.begin(st);
    // An open chat checks every second; most checks find nothing new.
    this.readSlices(st.size, Infinity);
    return this.finish(reset);
  }

  /** The first read of a chat, in 1 MB slices with a turn of the event loop
   *  between them, so a 300 MB file does not hold up other requests. */
  async load(): Promise<void> {
    if (this.agy) return this.agyLoad();
    const st = statSync(this.path);
    this.begin(st);
    while (this.readSlices(st.size, 1 << 20)) await new Promise((r) => setImmediate(r));
    this.finish(false);
  }

  private agyUpdate(): "reset" | ChatView {
    const now = agyStamp(this.path),
      reset = this.ino !== -1 && now.ino !== this.ino;
    if (!reset && this.parser && now.size === this.offset && now.mtime === this.agyTime)
      return { messages: [], omitted: 0 };
    const h = openAgy(this.path);
    try {
      if (reset || !this.parser) {
        this.parser = new Parser("agy");
        this.agyFrom = 0;
      }
      this.agyBegin(h);
      while (this.agyRead(h, -1) > 0);
      this.agyEnd(now);
    } finally {
      h.close();
    }
    const changed = this.parser.changed;
    this.parser.changed = new Set();
    return reset ? "reset" : this.view(changed);
  }

  private async agyLoad(): Promise<void> {
    const now = agyStamp(this.path), h = openAgy(this.path);
    try {
      this.parser = new Parser("agy");
      this.agyFrom = 0;
      this.agyBegin(h);
      while (this.agyRead(h, 200) > 0) await new Promise((r) => setImmediate(r));
      this.agyEnd(now);
    } finally {
      h.close();
    }
    this.parser.changed = new Set();
  }

  private agyBegin(h: AgyDb) {
    const p = this.parser!;
    p.rewind(this.agyFrom);
    p.cwd = readMeta(h).workspaces[0] ?? p.cwd;
    this.agyOpen = this.agyTail = undefined;
  }

  /** Feeds the next steps; how many it read. */
  private agyRead(h: AgyDb, limit: number): number {
    const steps = readSteps(h, this.agyTail ? this.agyTail.idx + 1 : this.agyFrom, limit);
    for (const step of steps) {
      this.parser!.agyStep(step);
      if (!isFinal(step.status)) this.agyOpen ??= step.idx;
      this.agyTail = step;
    }
    this.parser!.trim();
    return steps.length;
  }

  private agyEnd(now: { size: number; mtime: number; ino: number }) {
    const last = this.agyTail;
    if (last?.pending) this.parser!.agyApproval(last);
    if (last) this.agyFrom = this.agyOpen ?? last.idx + 1;
    this.ino = now.ino;
    this.offset = now.size;
    this.agyTime = now.mtime;
  }

  private begin(st: Stats): boolean {
    if (st.ino === this.ino && st.size >= this.offset + this.pending.length) return false;
    const reset = this.ino !== -1;
    this.ino = st.ino;
    this.parser = undefined;
    this.offset = 0;
    this.pending = Buffer.alloc(0);
    return reset;
  }

  /** Reads up to `limit` bytes of what is new. True when more remains. */
  private readSlices(size: number, limit: number): boolean {
    let at = this.offset + this.pending.length;
    const stop = Math.min(size, at + limit);
    if (at >= size) return false;
    const fd = openSync(this.path, "r");
    try {
      const chunk = Buffer.allocUnsafe(Math.min(4 * 1024 * 1024, stop - at));
      while (at < stop) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, stop - at), at);
        if (!n) return false;
        at += n;
        this.lines(Buffer.concat([this.pending, chunk.subarray(0, n)]));
        this.parser?.trim();
      }
    } finally {
      closeSync(fd);
    }
    return at < size;
  }

  private finish(reset: boolean): "reset" | ChatView {
    // A last line without its newline still counts once it is complete JSON, as in
    // a full read. A later newline then only adds an empty line.
    if (this.pending.length && this.record(this.pending.toString("utf8"))) {
      this.offset += this.pending.length;
      this.pending = Buffer.alloc(0);
    }
    const p = this.parser;
    if (!p) return reset ? "reset" : { messages: [], omitted: 0 };
    const changed = p.changed;
    p.changed = new Set();
    return reset ? "reset" : this.view(changed);
  }

  /** The newest messages, with images up to the response budget. */
  view(only?: Set<ChatMessage>): ChatView {
    const p = this.parser;
    if (!p) return { messages: [], omitted: 0 };
    const shown = p.out.slice(-MAX_MESSAGES),
      messages = (only ? shown.filter((m) => only.has(m)) : shown).map((m) => withLinks(m, p.cwd));
    // Newest images first, until the response budget is used.
    let budget = MAX_IMAGE_CHARS;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (!m.images) continue;
      const keep = m.images.filter((url) => (budget -= url.length) >= 0),
        dropped = m.images.length - keep.length;
      if (dropped)
        messages[i] = {
          ...m,
          images: keep.length ? keep : undefined,
          text: [
            m.text,
            `[${dropped} image${dropped > 1 ? "s" : ""} not shown]`,
          ]
            .filter(Boolean)
            .join("\n"),
        };
    }
    return {
      messages,
      omitted: p.dropped + Math.max(0, p.out.length - MAX_MESSAGES),
    };
  }

  private lines(data: Buffer) {
    let start = 0,
      end: number;
    while ((end = data.indexOf(10, start)) >= 0) {
      this.record(data.subarray(start, end).toString("utf8"));
      this.offset += end + 1 - start;
      start = end + 1;
    }
    this.pending = Buffer.from(data.subarray(start));
  }

  /** Same rules as entries(): blank and broken lines are skipped. */
  private record(line: string): boolean {
    if (!line.trim()) return false;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return false;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return false;
    // detectSource() reads the first 400 characters of the file.
    this.parser ??= new Parser(line.slice(0, 400).includes('"session_meta"') ? "codex" : "claude");
    this.parser.handle(entry as Record<string, any>);
    return true;
  }
}

export function readConversation(path: string): ChatView {
  const reader = new ConversationReader(path);
  reader.update();
  return reader.view();
}
