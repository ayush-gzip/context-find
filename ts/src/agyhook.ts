/** The hook that Antigravity (agy) runs for each event of a terminal chat. It
 *  records the chat in <dataDir>/live/<pid>.json, the way a Claude terminal
 *  does, so the dashboard knows its state and tmux pane. At the start of a chat
 *  it also prints the project's open todo items for the agent.
 *
 *  It runs on every tool call, so it must be quick, and it must never fail the
 *  agent: any error ends with `{}` and exit code 0. It prints nothing from the
 *  environment, and never reads agy's token variables. */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agyDbs, agyProfile, agyRoots } from "./agy.ts";
import { monitorDir } from "./monitor.ts";
import { listText, projectRoot, readList } from "./todo.ts";

export interface HookDeps {
  dataDir: string;
  env: Record<string, string | undefined>;
  /** Process id of the hook's parent. */
  ppid: number;
  /** `ps -A -o pid=,ppid=,lstart=,command=` with TZ=UTC. */
  ps(): string;
  alive(pid: number): boolean;
  /** Folders of the stores: <gemini>/antigravity-cli and so on. */
  roots(): string[];
  now(): number;
  todo(cwd: string, sid: string): string;
}

const STATUS: Record<string, string> = {
  SessionStart: "idle",
  PreInvocation: "busy",
  PreToolUse: "busy",
  PostToolUse: "busy",
  PostInvocation: "busy",
};

interface Proc {
  pid: number;
  ppid: number;
  start: string;
  command: string;
}
function processes(table: string): Map<number, Proc> {
  const out = new Map<number, Proc>();
  for (const line of table.split("\n")) {
    // The start time is five words: Mon Nov 30 10:20:32 2026.
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(line);
    if (m)
      out.set(Number(m[1]), {
        pid: Number(m[1]),
        ppid: Number(m[2]),
        start: m[3]!.replace(/\s+/g, " "),
        command: m[4]!,
      });
  }
  return out;
}

/** The agy process above the hook: the first ancestor that runs `agy`. */
export function agyProcess(table: string, from: number): { pid: number; start: string } | undefined {
  const procs = processes(table);
  for (let p = from, i = 0; p > 1 && i < 20; i++) {
    const proc = procs.get(p);
    if (!proc) return undefined;
    if (/^(?:\S*\/)?agy(?:\s|$)/.test(proc.command)) return { pid: proc.pid, start: proc.start };
    p = proc.ppid;
  }
  return undefined;
}

/** The profile of the store that holds the chat; before its file exists, the
 *  store named in the transcript path, else the CLI's. */
function profileOf(deps: HookDeps, sid: string, input: any): string {
  for (const root of deps.roots())
    if (agyDbs(join(root, "conversations")).some((p) => basename(p) === sid + ".db")) return agyProfile(root).id;
  const path = String(input.transcriptPath ?? "");
  if (/\/antigravity\//.test(path)) return "agy-app";
  return "agy";
}

/** Runs one hook event; returns what to print. */
export function agyHook(input: any, deps: HookDeps): string {
  try {
    const sid = input?.conversationId,
      event = String(input?.hookEventName ?? "");
    if (typeof sid !== "string" || !/^[\w-]+$/.test(sid)) return "{}";
    // A dashboard agent (agy acp) is not a terminal chat.
    if (deps.env["CFIND_ACP"] === "1") return "{}";
    const status =
      event === "Stop" ? (input.fullyIdle === false ? "shell" : "idle") : (STATUS[event] ?? undefined);
    const agy = status ? agyProcess(deps.ps(), deps.ppid) : undefined;
    if (status && agy) {
      const dir = join(deps.dataDir, "live"),
        file = join(dir, `${agy.pid}.json`),
        pane = /^%\d+$/.test(deps.env["TMUX_PANE"] ?? "") ? deps.env["TMUX_PANE"] : "";
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const record = {
        kind: "interactive",
        profile: profileOf(deps, sid, input),
        sessionId: sid,
        pid: agy.pid,
        procStart: agy.start,
        tmux: pane,
        status,
        updatedAt: deps.now(),
      };
      writeFileSync(file + ".tmp", JSON.stringify(record), { mode: 0o600 });
      renameSync(file + ".tmp", file);
      if (event === "SessionStart") dropStale(dir, deps, agy.pid);
    }
    if (event === "SessionStart") {
      const cwd = String(input.cwd || input.workspacePaths?.[0] || ""),
        text = cwd ? deps.todo(cwd, sid) : "";
      if (text && !text.startsWith("cfind todo: nothing open"))
        return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
    }
  } catch {}
  return "{}";
}

/** Records of chats whose process ended, or whose pid another program now uses. */
function dropStale(dir: string, deps: HookDeps, keep: number) {
  const procs = processes(deps.ps());
  for (const name of readdirSync(dir)) {
    const pid = Number(/^(\d+)\.json$/.exec(name)?.[1]);
    if (!pid || pid === keep) continue;
    try {
      const r = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (r.kind !== "interactive" || !String(r.profile).startsWith("agy")) continue;
      if (!deps.alive(pid) || procs.get(pid)?.start !== String(r.procStart).replace(/\s+/g, " "))
        rmSync(join(dir, name), { force: true });
    } catch {}
  }
}

export function realDeps(dataDir = monitorDir()): HookDeps {
  return {
    dataDir,
    env: process.env,
    ppid: process.ppid,
    ps: () =>
      execFileSync("ps", ["-A", "-o", "pid=,ppid=,lstart=,command="], {
        encoding: "utf8",
        timeout: 3000,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, TZ: "UTC" },
      }),
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    roots: agyRoots,
    now: Date.now,
    todo: (cwd, sid) => listText(readList(projectRoot(cwd)), sid),
  };
}

/** Reads the event from stdin and prints the answer. Used by `cfind hook agy` and
 *  by this file when agy runs it directly, which skips the larger cli.js. */
export function runAgyHook(dataDir?: string) {
  let out = "{}";
  try {
    let input: any = {};
    try {
      input = JSON.parse(readFileSync(0, "utf8") || "{}");
    } catch {}
    out = agyHook(input, realDeps(dataDir));
  } catch {}
  process.stdout.write(out + "\n");
}

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  runAgyHook(process.argv[2]);
  process.exit(0);
}
