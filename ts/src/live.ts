/** Input to sessions that a terminal process owns: type into its tmux pane, or
 *  stop the process so the dashboard can continue the session. */
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { LiveRecord } from "./monitor.ts";
import { quoteForPosixShell } from "./remote.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Never blocks: the daemon keeps answering the dashboard while a slow or hung
 *  tmux call waits for its timeout. A failed exit rejects with `code` set. */
const run = (cmd: string, args: string[], input?: string, timeout = 3000) =>
  new Promise<string>((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { encoding: "utf8", timeout, env: { ...process.env, TZ: "UTC" } },
      (error, out) => (error ? reject(error) : resolve(out.trim())),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
const quiet = (cmd: string, args: string[]) => run(cmd, args).catch(() => "");
/** Only for startInTmux and procStart, which callers use without await. */
const quietSync = (cmd: string, args: string[]) => {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, TZ: "UTC" },
    }).trim();
  } catch {
    return "";
  }
};

/** launchd starts the daemon without Homebrew on PATH. */
function tmuxBin() {
  if (process.env["CFIND_TMUX_BIN"]) return process.env["CFIND_TMUX_BIN"];
  const dirs = [
    ...(process.env["PATH"] ?? "").split(":"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const found = dirs.map((d) => join(d, "tmux")).find((p) => existsSync(p));
  if (!found) throw new Error("tmux was not found");
  return found;
}

const BATCH = 5;

/** Starts a command in a new window of a detached tmux session on the default
 *  server: `cfind`, then `cfind-2`, `cfind-3`… with at most five windows each.
 *  A session is made on first use, and goes away with its last window. tmux
 *  runs the arguments without a shell. Returns the new pane and its process. */
export function startInTmux(cwd: string, command: string[], session?: string) {
  const tmux = tmuxBin(),
    // Not run(): its TZ=UTC would stay in a tmux server that this call starts.
    start = (args: string[]) =>
      execFileSync(
        tmux,
        [...args, "-P", "-F", "#{pane_id} #{pane_pid}", "-c", cwd, ...command],
        { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] },
      ).trim(),
    // Empty when no tmux server runs.
    windows = new Map<string, number>();
  for (const name of quietSync(tmux, ["list-windows", "-a", "-F", "#{session_name}"]).split("\n"))
    if (name) windows.set(name, (windows.get(name) ?? 0) + 1);
  let n = 1;
  while ((windows.get(n === 1 ? "cfind" : `cfind-${n}`) ?? 0) >= BATCH) n++;
  // A woken chat goes back to its own tmux session while that session lives.
  const name = session && windows.has(session) ? session : n === 1 ? "cfind" : `cfind-${n}`,
    add = () => start(["new-window", "-d", "-t", `${name}:`]),
    make = () => start(["new-session", "-d", "-s", name, "-x", "160", "-y", "45"]);
  let line: string;
  try {
    line = windows.has(name) ? add() : make();
  } catch {
    // The session was made, or went away, in between.
    line = windows.has(name) ? make() : add();
  }
  const [pane = "", pid = ""] = line.split(" ");
  if (!/^%\d+$/.test(pane) || !Number(pid))
    throw new Error("tmux did not start the terminal");
  return { pane, pid: Number(pid) };
}

/** Start time in the format Claude records: `ps -o lstart=` in UTC. */
export const procStart = (pid: number) =>
  quietSync("ps", ["-o", "lstart=", "-p", String(pid)]).replace(/\s+/g, " ");

/** A chat of Antigravity (agy), whose terminal takes other keys than Claude's. */
export const isAgy = (r: Pick<LiveRecord, "profile">) =>
  r.profile === "agy" || r.profile === "agy-app" || r.profile.startsWith("agy:");

// "shell": the turn ended but background shell tasks still run; the prompt takes input.
const BUSY = ["busy", "running", "shell"];
/** Keys typed into a permission or question menu would pick an option. */
function ready(r: LiveRecord | undefined, busyOk: boolean) {
  if (!r) throw new Error("This session is no longer open in a terminal");
  if (r.status === "idle" || (busyOk && BUSY.includes(r.status))) return;
  throw new Error(
    r.status === "waiting"
      ? "The session is waiting for an answer in its terminal"
      : "The session is replying in its terminal. Send when it finishes",
  );
}

async function verify(r: LiveRecord, busyOk = false) {
  ready(r, busyOk);
  await sameProcess(r);
}

/** A PID can be reused, so the recorded start time must match before any action. */
async function sameProcess(r: LiveRecord) {
  const start = (await quiet("ps", ["-o", "lstart=", "-p", String(r.pid)])).replace(/\s+/g, " ");
  if (!r.procStart || start !== r.procStart.replace(/\s+/g, " "))
    throw new Error("Could not confirm the terminal process for this session");
}

/** tmux reuses pane ids, so the pane must still run this session's process. */
async function checkPane(r: LiveRecord) {
  const tmux = tmuxBin(),
    panePid = Number(
      await quiet(tmux, ["display-message", "-p", "-t", r.tmux!, "#{pane_pid}"]),
    );
  if (!panePid || !(await ancestors(r.pid)).includes(panePid))
    throw new Error("The tmux pane no longer runs this session");
  return tmux;
}

async function ancestors(pid: number) {
  const parent = new Map(
      (await quiet("ps", ["-A", "-o", "pid=,ppid="]))
        .split("\n")
        .map((l) => l.trim().split(/\s+/).map(Number) as [number, number]),
    ),
    out: number[] = [];
  for (let p = pid; p > 1 && out.length < 20; p = parent.get(p) ?? 0) out.push(p);
  return out;
}

/** `current` re-reads the record: a menu can open while the text is pasted, and
 *  then Enter must not be sent. */
export async function sendToPane(
  r: LiveRecord,
  text: string,
  current: () => LiveRecord | undefined = () => r,
) {
  if (!r.tmux) throw new Error("This session is not in tmux");
  await verify(r, true);
  const tmux = await checkPane(r);
  // Control characters could end the bracketed paste early and act as keys.
  const clean = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ""),
    buffer = "cfind-" + randomBytes(4).toString("hex");
  ready(current(), true);
  await run(tmux, ["load-buffer", "-b", buffer, "-"], clean);
  await run(tmux, ["paste-buffer", "-d", "-p", "-r", "-b", buffer, "-t", r.tmux]);
  await sleep(150);
  try {
    ready(current(), true);
  } catch (e) {
    throw new Error(
      `${(e as Error).message}. Your text is in its input box but was not sent`,
    );
  }
  await run(tmux, ["send-keys", "-t", r.tmux, "Enter"]);
}

/** The pane's screen as plain text, for menus the transcript does not record,
 *  and whether its window has other panes and is zoomed on this one. Makes the
 *  same process and pane checks as the other calls, without blocking. */
export async function capturePane(r: LiveRecord) {
  if (!r.tmux) throw new Error("This session is not in tmux");
  // No tmux call until the process is confirmed.
  const start = await quiet("ps", ["-o", "lstart=", "-p", String(r.pid)]);
  if (!r.procStart || start.replace(/\s+/g, " ") !== r.procStart.replace(/\s+/g, " "))
    throw new Error("Could not confirm the terminal process for this session");
  const tmux = tmuxBin(),
    show = (format: string) => quiet(tmux, ["display-message", "-p", "-t", r.tmux, format]),
    [table, panePid, info] = await Promise.all([
      quiet("ps", ["-A", "-o", "pid=,ppid="]),
      show("#{pane_pid}"),
      show("#{window_panes} #{window_zoomed_flag} #{pane_active}"),
    ]);
  const parent = new Map(
      table.split("\n").map((l) => l.trim().split(/\s+/).map(Number) as [number, number]),
    ),
    [panes, zoomed, active] = info.split(" ");
  let p = r.pid;
  for (let i = 0; i < 20 && p > 1 && p !== Number(panePid); i++) p = parent.get(p) ?? 0;
  if (!Number(panePid) || p !== Number(panePid))
    throw new Error("The tmux pane no longer runs this session");
  // No -e: tmux leaves out colours and other escape codes.
  const screen = await run(tmux, ["capture-pane", "-p", "-t", r.tmux]);
  return {
    screen: screen
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
      .split("\n")
      .slice(-40)
      .join("\n"),
    split: Number(panes) > 1,
    zoomed: zoomed === "1" && active === "1",
  };
}

// Panes this daemon zoomed: the pane that had the keyboard, and whether that
// pane was zoomed.
const zooms = new Map<string, { pane: string; zoomed: boolean }>();

/** Zooms the pane to fill its tmux window, as prefix z does, so a short pane
 *  shows a whole menu. Zooming makes it the window's active pane, so unzooming
 *  gives the keyboard back to the pane that had it. */
export async function zoomPane(r: LiveRecord, on: boolean) {
  if (!r.tmux) throw new Error("This session is not in tmux");
  await sameProcess(r);
  const tmux = await checkPane(r),
    pane = r.tmux,
    zoom = (p: string) => run(tmux, ["resize-pane", "-Z", "-t", p]),
    [, flag, active = ""] =
      (await run(tmux, [
        "list-panes",
        "-t",
        pane,
        "-F",
        "#{pane_active} #{window_zoomed_flag} #{pane_id}",
      ]))
        .split("\n")
        .find((l) => l.startsWith("1 "))
        ?.split(" ") ?? [],
    zoomed = flag === "1",
    mine = zoomed && active === pane;
  if (on) {
    if (mine) return;
    // resize-pane -Z unzooms a window that is zoomed on any pane.
    if (zoomed) await zoom(active);
    await zoom(pane);
    zooms.set(pane, { pane: active, zoomed });
    return;
  }
  const before = zooms.get(pane);
  zooms.delete(pane);
  // Someone changed the window since; leave it as it is.
  if (!mine) return;
  await zoom(pane);
  if (!before || before.pane === pane) return;
  // That pane may have closed since.
  await quiet(tmux, ["select-pane", "-t", before.pane]);
  if (before.zoomed) await quiet(tmux, ["resize-pane", "-Z", "-t", before.pane]);
}

// Enough to move through a menu and pick or close it. Letters are menu keys too,
// such as s for "this session only" in Claude's model picker.
const KEYS = new Set([
  "Up",
  "Down",
  "Left",
  "Right",
  "Enter",
  "Escape",
  "Tab",
  "BTab",
  "Space",
  // Editing keys, for typing an answer in the terminal view.
  "BSpace",
  "DC",
  "Home",
  "End",
  ..."123456789",
  ..."abcdefghijklmnopqrstuvwxyz",
]);

// Claude's terminal: Ctrl+X Ctrl+S sends the queued messages now, stopping the
// reply or the ! command that runs.
const COMBOS: Record<string, string[]> = { "send-now": ["C-x", "C-s"] };

/** One named key into the pane, such as Down or Enter in a terminal menu. */
export async function sendKey(r: LiveRecord, key: string) {
  if (key === "send-now" && isAgy(r))
    throw new Error("Antigravity has no key that sends at once. It sends queued messages when it finishes");
  const keys = COMBOS[key] ?? (KEYS.has(key) ? [key] : undefined);
  if (!keys) throw new Error("Unknown key");
  if (!r.tmux) throw new Error("This session is not in tmux");
  await sameProcess(r);
  await run(await checkPane(r), ["send-keys", "-t", r.tmux, ...keys]);
}

/** Picks an option of Claude's question menu (AskUserQuestion) that waits in
 *  the pane: the menu takes the option's number as pick and send. Only while
 *  the pane shows that question and option, so a stale card cannot press a key
 *  in some other screen. `option` counts from 0. */
export async function answerMenu(r: LiveRecord, question: string, option: number, label: string) {
  // Antigravity's menus do not take a number key, so they are answered in the terminal view.
  if (isAgy(r)) throw new Error("Answer this in the terminal view");
  if (r.status !== "waiting") throw new Error("The question is no longer waiting");
  if (!Number.isInteger(option) || option < 0 || option > 8) throw new Error("Unknown option");
  const flat = (text: string) => text.replace(/\s+/g, " ").trim(),
    screen = flat((await capturePane(r)).screen);
  if (!screen.includes(flat(question).slice(0, 60)) || !screen.includes(`${option + 1}. ${flat(label).slice(0, 40)}`))
    throw new Error("The terminal no longer shows this question. Answer it in the terminal view");
  await run(await checkPane(r), ["send-keys", "-t", r.tmux, String(option + 1)]);
}

/** Characters typed in the terminal view. They go through a paste buffer, not
 *  send-keys, whose arguments tmux parses: a trailing ; would end the command.
 *  No -p, so the program reads them as typing. Control characters go only as
 *  named keys. */
export async function typeText(r: LiveRecord, text: string) {
  const typed = text.replace(/[\x00-\x1f\x7f]/g, ""),
    buffer = "cfind-" + randomBytes(4).toString("hex");
  if (!typed || typed.length > 1000) throw new Error("Type up to 1000 characters");
  if (!r.tmux) throw new Error("This session is not in tmux");
  await sameProcess(r);
  const tmux = await checkPane(r);
  await run(tmux, ["load-buffer", "-b", buffer, "-"], typed);
  await run(tmux, ["paste-buffer", "-d", "-r", "-b", buffer, "-t", r.tmux]);
}

/** Esc stops the reply or the ! command. A stopped ! command comes back into the
 *  input box in shell mode, and the next message would be added to it, so
 *  Ctrl+U clears the text and Backspace leaves shell mode. */
export async function stopPane(r: LiveRecord) {
  await sendKey(r, "Escape");
  // Antigravity's Esc stops the reply; nothing else is known to need cleaning up.
  if (isAgy(r)) return;
  await sleep(300);
  await run(await checkPane(r), ["send-keys", "-t", r.tmux!, "C-u", "BSpace"]);
}

export async function takeOver(r: LiveRecord) {
  if (r.tmux) throw new Error("This session is in tmux. Send to it instead");
  await verify(r);
  process.kill(r.pid, "SIGTERM");
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    try {
      process.kill(r.pid, 0);
    } catch {
      return;
    }
  }
  throw new Error("The terminal session did not stop");
}

async function gone(pid: number, ms: number) {
  for (let waited = 0; waited < ms; waited += 100) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(100);
  }
  return false;
}

const RULE = /^[─╭╰]{3}/;
/** A message that Claude suggests in an empty box: dim from its first letter.
 *  Only a plain dim code counts, because 38;5;2 is a colour. */
const SUGGESTED = /([❯>](?:\x1b\[[\d;]*m|[ \u00a0])*)\x1b\[(?:0;)?2m[^\x1b]*/g;
/** The text in Claude's input box, from the bottom of its screen, captured with
 *  its styles so that a suggested message is not taken for a draft. Undefined
 *  when no input box is on screen, for example while a menu is open. */
export function draftOf(screen: string) {
  const lines = screen
    .replace(SUGGESTED, "$1")
    .replace(/\x1b\[[\d;]*m/g, "")
    .split("\n").map((l) => l.replace(/^│ ?/, "").replace(/\s*│$/, ""));
  for (let i = lines.length - 1; i > 0; i--) {
    // Claude draws a no-break space after the prompt sign.
    const prompt = RULE.test(lines[i - 1]!) && /^[❯>](?:[ \u00a0]|$)(.*)$/.exec(lines[i]!);
    if (!prompt) continue;
    const text = [prompt[1]!];
    for (let j = i + 1; j < lines.length && !RULE.test(lines[j]!); j++) text.push(lines[j]!);
    return text.join("\n").trim();
  }
  return undefined;
}

/** Ends an idle Claude chat so its memory and MCP helpers are freed: `/exit` in
 *  its pane, or SIGTERM outside tmux, where nothing can be typed. Never SIGKILL,
 *  which would leave its MCP helpers behind. Refuses when the input box holds a
 *  draft, because exit would lose it. If `/exit` does not end it, Claude may ask
 *  something (such as work that still runs), so the chat is left running. */
export async function endChat(r: LiveRecord, exitMs = 10000) {
  if (r.status !== "idle") throw new Error("The chat is not idle");
  await sameProcess(r);
  if (isAgy(r)) return endAgy(r, exitMs);
  if (!r.tmux) {
    process.kill(r.pid, "SIGTERM");
    if (!(await gone(r.pid, exitMs))) throw new Error("Claude did not stop");
    return;
  }
  const tmux = await checkPane(r),
    draft = draftOf(await run(tmux, ["capture-pane", "-e", "-p", "-t", r.tmux]));
  if (draft === undefined) throw new Error("Claude's input box is not on screen");
  if (draft) throw new Error("Text waits in the input box");
  await run(tmux, ["send-keys", "-t", r.tmux, "-l", "/exit"]);
  await sleep(300);
  await run(tmux, ["send-keys", "-t", r.tmux, "Enter"]);
  if (await gone(r.pid, exitMs)) return;
  // Close what it shows, and clear the command if it is still in the box.
  await sameProcess(r);
  await run(tmux, ["send-keys", "-t", r.tmux, "Escape"]);
  await sleep(300);
  await run(tmux, ["send-keys", "-t", r.tmux, "C-u"]);
  throw new Error("Claude did not close");
}

/** Ctrl+D twice exits Antigravity, and only when its input box is empty, so a
 *  draft is never lost. Without tmux, SIGTERM. */
async function endAgy(r: LiveRecord, exitMs: number) {
  if (!r.tmux) {
    process.kill(r.pid, "SIGTERM");
    if (!(await gone(r.pid, exitMs))) throw new Error("Antigravity did not stop");
    return;
  }
  const tmux = await checkPane(r);
  await run(tmux, ["send-keys", "-t", r.tmux, "C-d"]);
  await sleep(300);
  if (await gone(r.pid, 1000)) return;
  await sameProcess(r);
  await run(tmux, ["send-keys", "-t", r.tmux, "C-d"]);
  if (!(await gone(r.pid, exitMs))) throw new Error("Antigravity did not close. Text may wait in its input box");
}

export interface Spot {
  pane: string;
  panePid: number;
  /** The pane has the keyboard in the window an attached tmux client shows.
   *  Other panes of that window show too, but idle ones may sleep. */
  onScreen: boolean;
  /** Copy mode: someone scrolls or selects in the pane. */
  inMode: boolean;
  session: string;
  window: number;
  paneIndex: number;
  /** The window's pane layout, to rebuild it after a restart. */
  layout: string;
}
/** Every pane on the default tmux server. Empty when no server runs. */
export async function paneSpots() {
  const out = new Map<string, Spot>();
  let tmux: string;
  try {
    tmux = tmuxBin();
  } catch {
    return out;
  }
  const table = await quiet(tmux, [
    "list-panes",
    "-a",
    "-F",
    "#{pane_id} #{pane_pid} #{pane_active}#{window_active} #{session_attached} #{pane_in_mode} #{window_index} #{pane_index} #{window_layout} #{session_name}",
  ]);
  for (const line of table.split("\n")) {
    const [pane = "", pid, active, attached, mode, window, index, layout = "", ...name] = line.split(" ");
    if (/^%\d+$/.test(pane))
      out.set(pane, {
        pane,
        panePid: Number(pid),
        onScreen: active === "11" && Number(attached) > 0,
        inMode: mode !== "0",
        session: name.join(" "),
        window: Number(window),
        paneIndex: Number(index),
        layout,
      });
  }
  return out;
}

/** The command line of a Claude or Antigravity process that resumes this chat. */
export const resumeCommand = (sid: string) =>
  new RegExp(
    `(^|/)(claude(\\s.*)?\\s--resume|agy(\\s.*)?\\s(--conversation|--resume|-r))\\s+${sid}(\\s|$)`,
  );

/** A Claude or Antigravity process that resumes this chat but has not recorded it yet, for
 *  example while it waits at a startup question, with its tmux pane if any. */
export async function resuming(profile: string, sid: string): Promise<LiveRecord | undefined> {
  if (!/^[\w-]+$/.test(sid)) return undefined;
  const table = await quiet("ps", ["-A", "-o", "pid=,ppid=,args="]),
    parent = new Map<number, number>(),
    found: number[] = [],
    resume = resumeCommand(sid);
  for (const line of table.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    parent.set(Number(m[1]), Number(m[2]));
    if (resume.test(m[3]!)) found.push(Number(m[1]));
  }
  if (!found.length) return undefined;
  const panes = new Map([...(await paneSpots()).values()].map((p) => [p.panePid, p.pane]));
  const paneOf = (pid: number) => {
    for (let p = pid, i = 0; i < 20 && p > 1; i++, p = parent.get(p) ?? 0) if (panes.has(p)) return panes.get(p)!;
    return "";
  };
  // One in tmux first: its screen can show here.
  const pid = found.find((p) => paneOf(p)) ?? found[0]!;
  return { profile, sessionId: sid, pid, procStart: procStart(pid), tmux: paneOf(pid), status: "starting", updatedAt: Date.now() };
}

/** When the Mac started, in ms. */
export async function bootTime() {
  const sec = /sec = (\d+)/.exec(await quiet("sysctl", ["-n", "kern.boottime"]))?.[1];
  return Number(sec ?? 0) * 1000;
}

/** When the default tmux server started, in ms; undefined when none runs. */
export async function tmuxStart() {
  let tmux: string;
  try {
    tmux = tmuxBin();
  } catch {
    return undefined;
  }
  const sec = Number(await quiet(tmux, ["display-message", "-p", "#{start_time}"]));
  return sec ? sec * 1000 : undefined;
}

/** Runs a command in your login shell, which stays in the pane after the
 *  command ends, as when you start Claude yourself. */
export function inShell(words: string[], shell = userInfo().shell || "/bin/zsh") {
  return [
    shell,
    "-ic",
    `${words.map(quoteForPosixShell).join(" ")}; exec ${quoteForPosixShell(shell)} -l`,
  ];
}

/** Opens chats in tmux the way they were: each tmux session by its name, each
 *  window with its chats as panes, and the old layout when it still fits. */
export async function reopen(
  groups: { session: string; layout?: string; chats: { cwd: string; words: string[] }[] }[],
) {
  const tmux = tmuxBin(),
    // Not run(): its TZ=UTC would stay in a tmux server that this call starts.
    call = (args: string[]) =>
      new Promise<string>((resolve, reject) =>
        execFile(tmux, args, { encoding: "utf8", timeout: 3000 }, (e, out) =>
          e ? reject(e) : resolve(out.trim()),
        ),
      ),
    sessions = new Set(
      (await quiet(tmux, ["list-sessions", "-F", "#{session_name}"])).split("\n").filter(Boolean),
    );
  for (const g of groups) {
    let window = "";
    for (const c of g.chats) {
      const where = window
        ? ["split-window", "-d", "-t", window]
        : sessions.has(g.session)
          ? ["new-window", "-d", "-t", `${g.session}:`]
          : ["new-session", "-d", "-s", g.session, "-x", "160", "-y", "45"];
      const made = await call([...where, "-P", "-F", "#{session_name}:#{window_index}", "-c", c.cwd, ...inShell(c.words)]);
      sessions.add(g.session);
      window ||= made;
      // Tiled after each split, so the next split still has room.
      if (where[0] === "split-window") await quiet(tmux, ["select-layout", "-t", window, "tiled"]);
    }
    // A layout string fits only the same number of panes; tmux refuses it otherwise.
    if (window && g.layout) await quiet(tmux, ["select-layout", "-t", window, g.layout]);
  }
}

export const startOf = async (pid: number) =>
  (await quiet("ps", ["-o", "lstart=", "-p", String(pid)])).replace(/\s+/g, " ");

/** Types a command into a pane whose shell waits at its prompt, as if you
 *  typed it there. False, with nothing typed, when the pane is gone, runs
 *  another shell or a program, or is in copy mode. */
export async function typeInShell(pane: string, shellPid: number, shellStart: string, words: string[]) {
  const tmux = tmuxBin(),
    [pid, mode] = (await quiet(tmux, ["display-message", "-p", "-t", pane, "#{pane_pid} #{pane_in_mode}"])).split(" ");
  if (Number(pid) !== shellPid || mode !== "0" || (await startOf(shellPid)) !== shellStart) return false;
  const table = await quiet("ps", ["-A", "-o", "ppid="]);
  if (table.split("\n").some((l) => Number(l) === shellPid)) return false;
  const buffer = "cfind-" + randomBytes(4).toString("hex");
  await run(tmux, ["send-keys", "-t", pane, "C-u"]);
  await run(tmux, ["load-buffer", "-b", buffer, "-"], words.map(quoteForPosixShell).join(" "));
  // No -p: a shell without bracketed paste would show its escape codes.
  await run(tmux, ["paste-buffer", "-d", "-r", "-b", buffer, "-t", pane]);
  await sleep(150);
  await run(tmux, ["send-keys", "-t", pane, "Enter"]);
  return true;
}

/** Which process has a Codex session file open. The shared background helper
 *  (`codex app-server --listen unix://`) keeps each loaded thread's file open; a
 *  Codex window started with --no-daemon keeps its own. */
export async function codexHolder(path: string): Promise<"helper" | "other" | "none"> {
  let pids: string[];
  try {
    pids = (
      await run(process.env["CFIND_LSOF_BIN"] || "/usr/sbin/lsof", ["-t", "--", path])
    )
      .split(/\s+/)
      .filter(Boolean);
  } catch (e: any) {
    // lsof exits 1 when no process has the file open.
    if (e?.code === 1) return "none";
    throw new Error("Could not check which process has this session open");
  }
  if (!pids.length) return "none";
  const commands = await Promise.all(pids.map((pid) => quiet("ps", ["-o", "command=", "-p", pid])));
  return commands.some((c) => /\bapp-server\b.*--listen\s+unix:/.test(c)) ? "helper" : "other";
}

/** Documented: the helper runs the message now, or after the current turn. */
export async function queueCodex(thread: string, text: string) {
  await run(
    process.env["CFIND_CODEX_BIN"] ?? "codex",
    ["queue", "--thread", thread, "--message", text.replace(/\0/g, "")],
    undefined,
    15000,
  );
}
