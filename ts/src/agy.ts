/**
 * Antigravity (agy) chats. Each chat is a SQLite file, <store>/conversations/<id>.db,
 * whose steps hold protobuf. Field numbers come from the descriptors inside the agy
 * binary. src/context_find/store.py reads the same files with the same rules, and
 * test/golden.test.ts keeps the two in step.
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";

// --- protobuf wire format ---------------------------------------------------

interface Field {
  f: number;
  w: number;
  /** Varint value. */
  n: number;
  /** Bytes of a length-delimited field. */
  b: Buffer;
}
const NO_BYTES = Buffer.alloc(0);

/** The fields of one message. Nested messages stay bytes until asked for. A broken
 *  tail ends the list instead of throwing: a row being written is not an error. */
export function fields(buf: Uint8Array): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = (): number => {
    let r = 0, mul = 1;
    for (;;) {
      if (i >= buf.length || mul > 2 ** 70) throw new Error("bad varint");
      const c = buf[i++]!;
      r += (c & 0x7f) * mul;
      mul *= 128;
      if (!(c & 0x80)) return r;
    }
  };
  const take = (n: number) => {
    if (i + n > buf.length) throw new Error("short field");
    const b = Buffer.from(buf.subarray(i, i + n));
    i += n;
    return b;
  };
  try {
    while (i < buf.length) {
      const key = varint(), f = Math.floor(key / 8), w = key % 8;
      if (f === 0) break;
      if (w === 0) out.push({ f, w, n: varint(), b: NO_BYTES });
      else if (w === 1) out.push({ f, w, n: 0, b: take(8) });
      else if (w === 2) out.push({ f, w, n: 0, b: take(varint()) });
      else if (w === 5) out.push({ f, w, n: 0, b: take(4) });
      else break;
    }
  } catch {
    /* keep what was read */
  }
  return out;
}

type Msg = Buffer | undefined;
/** The nested message at the path, where each number is a field. */
const sub = (m: Msg, ...path: number[]): Msg => {
  for (const n of path) {
    const x = m && fields(m).find((x) => x.f === n && x.w === 2);
    if (!x) return undefined;
    m = x.b;
  }
  return m;
};
const list = (m: Msg, ...path: number[]): Buffer[] => {
  const last = path.pop()!, parent = sub(m, ...path);
  return parent ? fields(parent).filter((x) => x.f === last && x.w === 2).map((x) => x.b) : [];
};
const str = (m: Msg, ...path: number[]) => sub(m, ...path)?.toString("utf8") ?? "";
const int = (m: Msg, ...path: number[]) => {
  const last = path.pop()!, parent = sub(m, ...path);
  return parent ? (fields(parent).find((x) => x.f === last && x.w === 0)?.n ?? 0) : 0;
};
const has = (m: Msg, ...path: number[]) => sub(m, ...path) !== undefined;
/** A Timestamp {1 seconds, 2 nanos} in milliseconds, or 0. */
const millis = (m: Msg, ...path: number[]) => {
  const t = sub(m, ...path);
  return t ? int(t, 1) * 1000 + Math.floor(int(t, 2) / 1e6) : 0;
};

// --- steps --------------------------------------------------------------------

export const STATUS_WAITING = 9;
const FINAL = new Set([3, 4, 5, 6, 7, 12]);
export const isFinal = (status: number) => FINAL.has(status);

export interface AgyTool {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Short line for the row: the command, path, query or url. */
  summary: string;
  output: string;
  error: boolean;
  /** CommandLine of a shell call. */
  command: string;
}
export interface AgyStep {
  idx: number;
  type: number;
  status: number;
  /** Milliseconds. */
  time: number;
  user?: { text: string; images: string[] };
  agent?: string;
  tool?: AgyTool;
  /** A checkpoint's conversation title. */
  title?: string;
  /** Waiting for the user to approve it. */
  pending: boolean;
}

const SUMMARY_KEYS = ["CommandLine", "AbsolutePath", "TargetFile", "Path", "Query", "query", "Url",
  "Pattern", "DirectoryPath", "SearchDirectory", "SearchPath", "Prompt", "Description"];
const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp)$/, BASE64 = /^[A-Za-z0-9+/]+=*$/;

/** file:///a/b%20c to /a/b c. Anything else comes back unchanged. */
export function uriPath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  let rest = uri.slice(7);
  if (!rest.startsWith("/")) rest = rest.includes("/") ? rest.slice(rest.indexOf("/")) : "/";
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

function toolArgs(json: string, pairs: Buffer[]): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    /* fall back to the key and value pairs the step carries */
  }
  const args: Record<string, unknown> = {};
  for (const p of pairs) {
    const value = str(p, 2);
    try {
      args[str(p, 1)] = JSON.parse(value);
    } catch {
      args[str(p, 1)] = value;
    }
  }
  return args;
}

function toolOf(id: string, name: string, args: Record<string, unknown>, output: string, error: boolean): AgyTool {
  const key = SUMMARY_KEYS.find((k) => typeof args[k] === "string" && (args[k] as string).trim());
  return {
    id, name, args, output, error,
    summary: key ? (args[key] as string).split(/\s+/).filter(Boolean).join(" ") : "",
    command: typeof args["CommandLine"] === "string" ? (args["CommandLine"] as string) : "",
  };
}

export function decodeStep(idx: number, type: number, status: number, payload: Uint8Array): AgyStep {
  const p = Buffer.from(payload.buffer, payload.byteOffset, payload.length);
  const step: AgyStep = {
    idx, type, status, time: millis(p, 5, 1),
    pending: status === STATUS_WAITING && has(p, 56) && !has(p, 147),
  };
  const failed = status === 7,
    error = () => str(p, 31, 1) || str(p, 31, 2) || str(p, 31, 3);
  if (type === 14) {
    const text = (str(p, 19, 2) || str(p, 19, 1)).trim(),
      images: string[] = [];
    for (const img of list(p, 19, 5)) {
      const mime = str(img, 2), data = str(img, 1);
      if (IMAGE_TYPE.test(mime) && BASE64.test(data)) images.push(`data:${mime};base64,${data}`);
    }
    if (text || images.length) step.user = { text, images };
  } else if (type === 15) {
    const text = str(p, 20, 1).trim();
    if (text) step.agent = text;
  } else if (type === 132) {
    const call = sub(p, 5, 4),
      name = str(call, 2) || "tool",
      args = toolArgs(str(call, 3), list(p, 140, 1));
    step.tool = toolOf(str(call, 1) || `step${idx}`, name, args,
      str(p, 140, 2, 1) || (failed ? error() : ""), failed);
  } else if (type === 21) {
    const command = str(p, 28, 23) || str(p, 28, 25) || str(p, 28, 1);
    step.tool = toolOf(`step${idx}`, "run_command", { CommandLine: command, Cwd: str(p, 28, 2) },
      str(p, 28, 21, 1) || str(p, 28, 4) || (failed ? error() : ""), failed);
  } else if (type === 8) {
    step.tool = toolOf(`step${idx}`, "view_file", { AbsolutePath: uriPath(str(p, 14, 1)) },
      str(p, 14, 4) || (failed ? error() : ""), failed);
  } else if (type === 9) {
    step.tool = toolOf(`step${idx}`, "list_dir", { DirectoryPath: uriPath(str(p, 15, 1)) },
      list(p, 15, 2).map((b) => b.toString("utf8")).join("\n") || (failed ? error() : ""), failed);
  } else if (type === 5) {
    step.tool = toolOf(`step${idx}`, "code_action", { Description: str(p, 10, 26) || str(p, 10, 8) },
      failed ? error() : "", failed);
  } else if (type === 23) {
    const title = str(p, 30, 10).trim();
    if (title) step.title = title;
  }
  return step;
}

// --- files --------------------------------------------------------------------

/** Every store: <gemini dir>/antigravity-cli and /antigravity, or the one named by
 *  ANTIGRAVITY_APP_DATA_DIR. A store counts when it holds conversations/*.db. */
export function agyRoots(): string[] {
  const gemini = process.env["ANTIGRAVITY_GEMINI_DIR"] || join(homedir(), ".gemini"),
    names = ["antigravity-cli", "antigravity"],
    extra = process.env["ANTIGRAVITY_APP_DATA_DIR"];
  if (extra && !names.includes(extra)) names.push(extra);
  const roots: string[] = [];
  for (const name of names) {
    const root = resolve(gemini, name);
    if (!roots.includes(root) && agyDbs(join(root, "conversations")).length) roots.push(root);
  }
  return roots;
}

/** The monitor profile of a store folder: the CLI and the app each have one. */
export function agyProfile(root: string): { id: string; label: string } {
  const name = basename(root);
  return name === "antigravity-cli"
    ? { id: "agy", label: "Antigravity CLI" }
    : name === "antigravity"
      ? { id: "agy-app", label: "Antigravity" }
      : { id: `agy:${name}`, label: `Antigravity · ${name}` };
}

/** The chat files in a conversations folder. */
export function agyDbs(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => n.endsWith(".db")).sort().map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/** Size and time of a chat file with its write-ahead log: changes when either does. */
export function agyStamp(path: string): { size: number; mtime: number; ino: number } {
  const st = statSync(path);
  let size = st.size, mtime = st.mtimeMs;
  try {
    const wal = statSync(path + "-wal");
    size += wal.size;
    mtime = Math.max(mtime, wal.mtimeMs);
  } catch {
    /* no log */
  }
  return { size, mtime, ino: st.ino };
}

export interface AgyDb {
  db: DatabaseSync;
  close(): void;
}
let sqlite: typeof import("node:sqlite") | undefined;

/** Opens a chat read-only without creating a file next to it. A chat that is open
 *  in agy has a write-ahead log, which a read-only open could not read without
 *  writing a -shm beside it, so that case reads a copy in a temp folder. */
export function openAgy(path: string): AgyDb {
  sqlite ??= createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const abs = resolve(path);
  if (!existsSync(abs + "-wal")) {
    const db = new sqlite.DatabaseSync(pathToFileURL(abs).href + "?immutable=1", { readOnly: true });
    return { db, close: () => db.close() };
  }
  const dir = mkdtempSync(join(tmpdir(), "cfind-agy-")), copy = join(dir, "chat.db");
  try {
    for (const ext of ["", "-wal", "-shm"]) if (existsSync(abs + ext)) copyFileSync(abs + ext, copy + ext);
    const db = new sqlite.DatabaseSync(copy, { readOnly: true });
    return {
      db,
      close() {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

const bytes = (v: unknown) => (v instanceof Uint8Array ? v : new Uint8Array());

/** Steps from `from` on, oldest first. */
export function readSteps(h: AgyDb, from = 0, limit = -1): AgyStep[] {
  const rows = h.db
    .prepare("SELECT idx, step_type, status, step_payload FROM steps WHERE idx >= ? ORDER BY idx LIMIT ?")
    .all(from, limit) as { idx: number; step_type: number; status: number; step_payload: unknown }[];
  return rows.map((r) => decodeStep(r.idx, r.step_type, r.status, bytes(r.step_payload)));
}

export interface AgyMeta {
  /** Milliseconds; 0 when unknown. */
  created: number;
  parent: string;
  workspaces: string[];
}
export function readMeta(h: AgyDb): AgyMeta {
  const row = h.db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get() as
    { data: unknown } | undefined;
  const m = row ? Buffer.from(bytes(row.data)) : undefined;
  return {
    created: millis(m, 2),
    parent: str(m, 5),
    workspaces: list(m, 7).map((b) => uriPath(b.toString("utf8"))),
  };
}

export interface AgyRequest {
  idx: number;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thinking: number;
}
/** One row per model request. */
export function readRequests(h: AgyDb, after = -1): AgyRequest[] {
  const rows = h.db.prepare("SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx").all(after) as
    { idx: number; data: unknown }[];
  return rows.map((r) => {
    const m = Buffer.from(bytes(r.data));
    return {
      idx: r.idx,
      model: str(m, 1, 21) || str(m, 1, 19),
      input: int(m, 1, 4, 2),
      output: int(m, 1, 4, 3),
      cacheWrite: int(m, 1, 4, 4),
      cacheRead: int(m, 1, 4, 5),
      thinking: int(m, 1, 4, 9),
    };
  });
}

export interface AgySummary {
  title: string;
  /** IDLE, RUNNING, BUSY or CANCELING, as the status text without its prefix. */
  status: string;
  parent: string;
  modified: number;
}
/** The row agy keeps for a chat in <store>/conversation_summaries.db. */
export function readSummary(store: string, id: string): AgySummary | undefined {
  const file = join(store, "conversation_summaries.db");
  if (!existsSync(file)) return undefined;
  const h = openAgy(file);
  try {
    const row = h.db
      .prepare("SELECT title, status, parent_conversation_id AS parent, last_modified_time AS modified " +
        "FROM conversation_summaries WHERE conversation_id = ?")
      .get(id) as { title: string; status: string; parent: string; modified: string } | undefined;
    if (!row) return undefined;
    const modified = Date.parse(String(row.modified));
    return {
      title: String(row.title ?? "").trim(),
      status: String(row.status ?? "").replace(/^CASCADE_RUN_STATUS_/, ""),
      parent: String(row.parent ?? ""),
      modified: Number.isNaN(modified) ? 0 : modified,
    };
  } finally {
    h.close();
  }
}

/** Every step of a chat, with its folder. For the search and the line renderer. */
export function readChat(path: string): { steps: AgyStep[]; cwd: string } {
  const h = openAgy(path);
  try {
    return { steps: readSteps(h), cwd: readMeta(h).workspaces[0] ?? "" };
  } finally {
    h.close();
  }
}

/** What the sleeper needs from the end of a chat: its model and the latest steps. */
export function readRecent(path: string, steps = 300): { model: string; steps: AgyStep[] } {
  const h = openAgy(path);
  try {
    const top = (h.db.prepare("SELECT MAX(idx) AS n FROM steps").get() as { n: number | null }).n ?? -1,
      gen = (h.db.prepare("SELECT MAX(idx) AS n FROM gen_metadata").get() as { n: number | null }).n ?? -1;
    const requests = readRequests(h, gen - 4);
    return { model: [...requests].reverse().find((r) => r.model)?.model ?? "", steps: readSteps(h, Math.max(0, top - steps + 1)) };
  } finally {
    h.close();
  }
}
