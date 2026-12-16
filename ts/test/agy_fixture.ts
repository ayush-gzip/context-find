/** Builds Antigravity stores out of made-up chats: real table layout, protobuf
 *  encoded with the same field numbers agy.ts reads. Never holds real conversations. */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

// Node 20 has no node:sqlite, so Antigravity chats and their tests need Node 22.
const sqlite = await import("node:sqlite").catch(() => undefined);
export const hasSqlite = !!sqlite;

// --- a tiny protobuf encoder ---------------------------------------------------
const varint = (n: number): Buffer => {
  const out: number[] = [];
  for (; n >= 128; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  out.push(n);
  return Buffer.from(out);
};
/** Varint field. */
export const v = (num: number, n: number) => Buffer.concat([varint(num * 8), varint(n)]);
/** Bytes or string field. */
export const s = (num: number, data: string | Buffer) => {
  const b = typeof data === "string" ? Buffer.from(data) : data;
  return Buffer.concat([varint(num * 8 + 2), varint(b.length), b]);
};
/** Nested message field. */
export const m = (num: number, ...parts: Buffer[]) => s(num, Buffer.concat(parts));
const stamp = (num: number, ms: number) =>
  m(num, v(1, Math.floor(ms / 1000)), v(2, (ms % 1000) * 1e6));

// --- steps ---------------------------------------------------------------------
export interface Step {
  type: number;
  status: number;
  payload: Buffer;
}
const DONE = 3;
/** The Step message: type, status, metadata (time, tool call), then the oneof field. */
const step = (type: number, status: number, ms: number, rest: Buffer[], call?: Buffer): Step => ({
  type, status,
  payload: Buffer.concat([v(1, type), v(4, status), m(5, stamp(1, ms), ...(call ? [call] : [])), ...rest]),
});
export const user = (text: string, ms: number, images: { mime: string; data: string }[] = []): Step =>
  step(14, DONE, ms, [m(19, s(2, text), ...images.map((i) => m(5, s(1, i.data), s(2, i.mime))))]);
export const agent = (text: string, ms: number): Step =>
  step(15, DONE, ms, [m(20, s(1, text), s(3, "thinking that must stay hidden"))]);
export const checkpoint = (title: string, ms: number): Step => step(23, DONE, ms, [m(30, s(10, title))]);
export const system = (text: string, ms: number): Step => step(101, DONE, ms, [m(114, s(1, text))]);
export function tool(name: string, args: Record<string, unknown>, output: string, ms: number,
    options: { status?: number; pending?: boolean; id?: string } = {}): Step {
  const status = options.status ?? DONE,
    call = m(4, s(1, options.id ?? `call-${ms}`), s(2, name), s(3, JSON.stringify(args))),
    pairs = Object.entries(args).map(([k, x]) => m(1, s(1, k), s(2, JSON.stringify(x))));
  return step(132, status, ms, [
    m(140, ...pairs, m(2, s(1, output))),
    ...(status === 7 ? [m(31, s(1, "tool failed"))] : []),
    ...(options.pending ? [m(56, m(3, s(1, "approve")))] : []),
  ], call);
}
/** An older step type, written the way agy 1.x did. */
export const legacyCommand = (command: string, output: string, ms: number): Step =>
  step(21, DONE, ms, [m(28, s(2, "/w/proj"), m(21, s(1, output)), s(23, command))]);

export interface Gen {
  model?: string;
  display?: string;
  input: number;
  output: number;
  cacheWrite?: number;
  cacheRead?: number;
}
const gen = (g: Gen) =>
  m(1,
    m(4, v(1, 1026), v(2, g.input), v(3, g.output), v(4, g.cacheWrite ?? 0), v(5, g.cacheRead ?? 0)),
    s(19, g.model ?? "gemini-test"),
    ...(g.display ? [s(21, g.display)] : []));

export interface Chat {
  id: string;
  /** Folder the chat ran in; becomes a file:// workspace. */
  cwd: string;
  steps: Step[];
  gens?: Gen[];
  parent?: string;
  createdMs?: number;
  /** A row for conversation_summaries.db. */
  summary?: { title?: string; status?: string; parent?: string };
}

// The table layout of a real agy chat file and summaries file, from `sqlite3 .schema`.
const CHAT_SCHEMA = `
CREATE TABLE \`trajectory_meta\` (\`trajectory_id\` text,\`cascade_id\` text,\`trajectory_type\` integer,\`source\` integer,PRIMARY KEY (\`trajectory_id\`));
CREATE TABLE \`steps\` (\`idx\` integer,\`step_type\` integer NOT NULL DEFAULT 0,\`status\` integer NOT NULL DEFAULT 0,\`has_subtrajectory\` numeric NOT NULL DEFAULT false,\`metadata\` blob,\`error_details\` blob,\`permissions\` blob,\`task_details\` blob,\`render_info\` blob,\`step_payload\` blob,\`step_format\` integer NOT NULL DEFAULT 0,PRIMARY KEY (\`idx\`));
CREATE INDEX \`idx_steps_status\` ON \`steps\`(\`status\`);
CREATE INDEX \`idx_steps_step_type\` ON \`steps\`(\`step_type\`);
CREATE TABLE \`gen_metadata\` (\`idx\` integer,\`data\` blob,\`size\` integer NOT NULL DEFAULT 0,PRIMARY KEY (\`idx\`));
CREATE TABLE \`executor_metadata\` (\`idx\` integer,\`data\` blob,PRIMARY KEY (\`idx\`));
CREATE TABLE \`parent_references\` (\`idx\` integer,\`data\` blob,PRIMARY KEY (\`idx\`));
CREATE TABLE \`trajectory_metadata_blob\` (\`id\` text DEFAULT "main",\`data\` blob,PRIMARY KEY (\`id\`));
CREATE TABLE \`battle_mode_infos\` (\`idx\` integer,\`data\` blob,PRIMARY KEY (\`idx\`));`;
const SUMMARY_SCHEMA = `
CREATE TABLE \`conversation_summaries\` (\`conversation_id\` text,\`title\` text NOT NULL DEFAULT "",\`preview\` text NOT NULL DEFAULT "",\`step_count\` integer NOT NULL DEFAULT 0,\`last_modified_time\` datetime NOT NULL,\`workspace_uris\` text NOT NULL,\`status\` text NOT NULL DEFAULT "",\`source\` text NOT NULL DEFAULT "",\`project_id\` text NOT NULL DEFAULT "",\`agent_name\` text NOT NULL DEFAULT "",\`parent_conversation_id\` text NOT NULL DEFAULT "",\`nesting_depth\` integer NOT NULL DEFAULT 0,\`battle_id\` text NOT NULL DEFAULT "",\`winning_conversation_id\` text NOT NULL DEFAULT "",\`not_fully_idle\` numeric NOT NULL DEFAULT false,\`killed\` numeric NOT NULL DEFAULT false,\`last_user_input_time\` datetime NOT NULL,\`last_user_input_step_index\` integer NOT NULL DEFAULT -1,\`app_data_dir\` text NOT NULL DEFAULT "",\`raw_summary\` blob,\`group_id\` text NOT NULL DEFAULT "",PRIMARY KEY (\`conversation_id\`));`;

/** An empty chat file with a writable handle, for tests that add steps later. */
export function createChatDb(file: string, chat: Chat): DatabaseSync {
  const db = new sqlite!.DatabaseSync(file);
  db.exec(CHAT_SCHEMA);
  db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
    Buffer.concat([
      stamp(2, chat.createdMs ?? 1_790_000_000_000),
      ...(chat.parent ? [s(5, chat.parent)] : []),
      s(7, "file://" + encodeURI(chat.cwd)),
    ]));
  addSteps(db, chat.steps, 0, chat.gens ?? []);
  return db;
}

export function addSteps(db: DatabaseSync, steps: Step[], from: number, gens: Gen[] = [], genFrom = 0) {
  const insert = db.prepare("INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)");
  steps.forEach((x, i) => insert.run(from + i, x.type, x.status, x.payload));
  const insertGen = db.prepare("INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)");
  gens.forEach((g, i) => insertGen.run(genFrom + i, gen(g)));
}

/** A gemini folder with one store: <home>/<appDataDir>/conversations/<id>.db. Returns
 *  the gemini folder, which ANTIGRAVITY_GEMINI_DIR points at, and the store folder. */
export function makeStore(chats: Chat[], appDataDir = "antigravity-cli", gemini = mkdtempSync(join(tmpdir(), "cfind-agy-store-"))) {
  const store = join(gemini, appDataDir);
  mkdirSync(join(store, "conversations"), { recursive: true });
  for (const chat of chats) createChatDb(join(store, "conversations", chat.id + ".db"), chat).close();
  const summaries = new sqlite!.DatabaseSync(join(store, "conversation_summaries.db"));
  summaries.exec(SUMMARY_SCHEMA);
  const insert = summaries.prepare(
    "INSERT INTO conversation_summaries (conversation_id, title, status, parent_conversation_id, workspace_uris, " +
    "last_modified_time, last_user_input_time) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const c of chats)
    if (c.summary)
      insert.run(c.id, c.summary.title ?? "", c.summary.status ?? "CASCADE_RUN_STATUS_IDLE", c.summary.parent ?? "",
        JSON.stringify(["file://" + c.cwd]), "2026-11-30 10:00:00.000000+00:00", "2026-11-30 09:59:00.000000+00:00");
  summaries.close();
  return { gemini, store, conversations: join(store, "conversations") };
}

export const T0 = Date.UTC(2026, 10, 30, 10, 0, 0);
const PNG = "iVBORw0KGgo=";

/** A chat that touches every step kind the reader knows. */
export function sampleChat(cwd: string, notes: string, id = "11111111-aaaa-4bbb-8ccc-000000000001"): Chat {
  return {
    id, cwd, parent: "parent-chat",
    steps: [
      user("deploy the  staging stack to eu west 1", T0, [{ mime: "image/png", data: PNG }]),
      system("injected system text", T0 + 500),
      agent("I will check the plan first.", T0 + 1000),
      tool("run_command", { CommandLine: "terraform   plan -out=tf.plan", Cwd: cwd }, "Plan: 3 to add", T0 + 2000),
      tool("view_file", { AbsolutePath: notes }, "file body", T0 + 3000),
      tool("write_to_file", { TargetFile: notes, CodeContent: "x" }, "written", T0 + 4000),
      tool("run_command", { CommandLine: "false" }, "", T0 + 5000, { status: 7 }),
      tool("run_command", { CommandLine: 'cfind ask "Apply the plan now?"' }, "ok", T0 + 6000),
      tool("run_command", { CommandLine: 'cfind title "Staging deploy"' }, "ok", T0 + 7000),
      checkpoint("Checkpoint title", T0 + 8000),
      agent("Plan is ready, applying.", T0 + 9000),
      legacyCommand("ls -la", "total 0", T0 + 10000),
    ],
    gens: [
      { display: "Gemini Test (High)", input: 100, output: 10, cacheRead: 5, cacheWrite: 2 },
      { model: "gemini-raw", input: 200, output: 20 },
    ],
    summary: { title: "Summary title", status: "CASCADE_RUN_STATUS_IDLE" },
  };
}
