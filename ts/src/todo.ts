/** A project's list of goals and open questions. Agents add to it with
 *  `cfind todo` and `cfind ask`; the dashboard shows it and can tick items.
 *  One file per project, outside the repo, so nothing gets into a commit. */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { monitorDir } from "./monitor.ts";

/** A step belongs to one chat: the chat view shows it, the project list does not. */
export type Kind = "goal" | "question" | "step";
export type Status = "open" | "answered" | "done";
export interface Chat {
  source: "claude" | "codex" | "agy";
  sid: string;
}
export interface Item {
  id: number;
  kind: Kind;
  text: string;
  status: Status;
  answer?: string;
  chat?: Chat;
  created: number;
  updated: number;
}
export interface List {
  root: string;
  next: number;
  items: Item[];
}

const MAX_TEXT = 2000,
  MAX_ITEMS = 500,
  KEEP_DONE_MS = 30 * 24 * 3600 * 1000,
  LOCK_WAIT_MS = 3000,
  STALE_LOCK_MS = 10000;

export const todoDir = () => join(monitorDir(), "todos");
const fileOf = (root: string) =>
  join(todoDir(), createHash("sha256").update(root).digest("hex").slice(0, 16) + ".json");

/** The git root above `cwd`, else `cwd` itself. A subfolder gives the same list. */
export function projectRoot(cwd: string): string {
  const start = realpathSync(cwd);
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

export const projectName = (root: string) => basename(root) || root;

const clip = (text: string) => {
  const t = text.trim();
  return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT - 1) + "…" : t;
};
/** Two wordings that differ only in case, spaces or end punctuation are the same item. */
const same = (a: string, b: string) => {
  const n = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/[\s.?!:]+$/, "").trim();
  return n(a) === n(b);
};

function read(root: string): List {
  try {
    const list = JSON.parse(readFileSync(fileOf(root), "utf8")) as List;
    if (list.root === root && Array.isArray(list.items)) return list;
  } catch {}
  return { root, next: 1, items: [] };
}

export const readList = (root: string) => read(root);

/** Every list, newest change first. */
export function allLists(): List[] {
  let names: string[] = [];
  try {
    names = readdirSync(todoDir()).filter((n) => n.endsWith(".json"));
  } catch {}
  const lists: List[] = [];
  for (const n of names) {
    try {
      const list = JSON.parse(readFileSync(join(todoDir(), n), "utf8")) as List;
      if (typeof list.root === "string" && Array.isArray(list.items)) lists.push(list);
    } catch {}
  }
  const last = (l: List) => Math.max(0, ...l.items.map((i) => i.updated));
  return lists.sort((a, b) => last(b) - last(a));
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Read, change and write one list under a lock, so two agents that write at
 *  the same moment cannot drop each other's items. */
function update<T>(root: string, change: (list: List) => T): T {
  mkdirSync(todoDir(), { recursive: true, mode: 0o700 });
  const file = fileOf(root),
    lock = file + ".lock",
    until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A writer that died keeps its lock; a lock this old is not held any more.
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmSync(lock, { force: true });
      } catch {}
      if (Date.now() > until) throw new Error("The todo list is busy. Try again");
      pause(20);
    }
  }
  try {
    const list = read(root),
      result = change(list),
      now = Date.now();
    list.items = list.items
      .filter((i) => i.status !== "done" || now - i.updated < KEEP_DONE_MS)
      .slice(-MAX_ITEMS);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(list, null, 2) + "\n", { mode: 0o600 });
    renameSync(temp, file);
    return result;
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Adds an item, or gives back the open one with the same words. */
export function addItem(root: string, kind: Kind, text: string, chat?: Chat) {
  const words = clip(text);
  if (!words) throw new Error("Give the words of the item");
  if (kind === "step" && !chat)
    throw new Error("A step belongs to a chat: run it from Claude Code or Codex");
  return update(root, (list) => {
    const old = list.items.find(
      (i) =>
        i.kind === kind &&
        i.status !== "done" &&
        same(i.text, words) &&
        (kind !== "step" || i.chat?.sid === chat?.sid),
    );
    if (old) return { item: old, added: false };
    const now = Date.now(),
      item: Item = { id: list.next++, kind, text: words, status: "open", created: now, updated: now };
    if (chat) item.chat = chat;
    list.items.push(item);
    return { item, added: true };
  });
}

export function setItem(
  root: string,
  id: number,
  change: { status: Status; answer?: string } | "drop",
) {
  return update(root, (list) => {
    const at = list.items.findIndex((i) => i.id === id);
    if (at < 0) throw new Error(`No item #${id} in this project's list`);
    const item = list.items[at]!;
    if (change === "drop") {
      list.items.splice(at, 1);
      return item;
    }
    item.status = change.status;
    if (change.answer !== undefined) item.answer = clip(change.answer);
    item.updated = Date.now();
    return item;
  });
}

/** The chat that runs this command, from the variables Claude Code, Codex and Antigravity set. */
export function currentChat(env = process.env): Chat | undefined {
  // Antigravity sets this in the shell of each tool call of its chat.
  if (/^[\w-]+$/.test(env["ANTIGRAVITY_CONVERSATION_ID"] ?? ""))
    return { source: "agy", sid: env["ANTIGRAVITY_CONVERSATION_ID"]! };
  if (env["CLAUDE_CODE_SESSION_ID"]) return { source: "claude", sid: env["CLAUDE_CODE_SESSION_ID"] };
  if (env["CODEX_THREAD_ID"]) return { source: "codex", sid: env["CODEX_THREAD_ID"] };
  return undefined;
}

/** The list as an agent reads it: open questions, answers not yet acted on, open
 *  goals, and the open steps of the chat that reads it. */
export function listText(list: List, sid?: string): string {
  const live = list.items.filter(
      (i) => i.status !== "done" && (i.kind !== "step" || (!!sid && i.chat?.sid === sid)),
    ),
    questions = live.filter((i) => i.kind === "question"),
    goals = live.filter((i) => i.kind === "goal"),
    steps = live.filter((i) => i.kind === "step");
  if (!live.length) return `cfind todo: nothing open for ${projectName(list.root)}.`;
  const line = (i: Item) =>
    `  #${i.id}  ${i.text}` + (i.status === "answered" ? `\n       Answer: ${i.answer ?? ""}` : "");
  const out = [`cfind todo for ${projectName(list.root)} (${list.root})`];
  if (questions.length) out.push("Questions:", ...questions.map(line));
  if (goals.length) out.push("Goals:", ...goals.map(line));
  if (steps.length) out.push("Steps for this chat:", ...steps.map(line));
  out.push(
    `Close an item with: cfind todo done N. Record an answer from chat with: cfind todo answer N "ANSWER".`,
  );
  return out.join("\n");
}
