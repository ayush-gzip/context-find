import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { monitorDir } from "./monitor.ts";
import { quoteForPosixShell } from "./remote.ts";

export function recordSignal(
  profile: string,
  input: any,
  dataDir = monitorDir(),
  kind = "hook",
) {
  if (!input || typeof input !== "object") return;
  const sessionId = input.session_id;
  if (typeof sessionId !== "string") return;
  const event = input.hook_event_name || "statusline";
  const states: Record<string, string> = {
    SessionStart: "idle",
    UserPromptSubmit: "running",
    PreToolUse: "running",
    PostToolUse: "running",
    PermissionRequest: "waiting",
    Notification: "waiting",
    Stop: "idle",
    SessionEnd: "stopped",
    SubagentStart: "running",
    SubagentStop: "complete",
  };
  const choices =
    event === "PreToolUse" || event === "PermissionRequest"
      ? choicesOf(input)
      : undefined;
  const signal = {
    kind,
    profile,
    sessionId,
    agentId: input.agent_id,
    agentType: input.agent_type,
    event,
    cwd: input.cwd ?? input.workspace?.current_dir,
    model: input.model?.display_name ?? input.model?.id,
    state: choices ? "waiting" : (states[event] ?? "unknown"),
    ...(choices ? { choices } : {}),
    updatedAt: Date.now(),
    ...(kind === "statusline"
      ? {
          rate_limits: input.rate_limits,
          cost: input.cost,
          context_window: input.context_window,
        }
      : {}),
  };
  const dir = join(dataDir, "signals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = createHash("sha256")
    .update(`${profile}|${sessionId}|${input.agent_id ?? ""}|${kind}`)
    .digest("hex");
  const path = join(dir, key + ".json"),
    temp = path + `.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(signal), { mode: 0o600 });
  renameSync(temp, path);
}

/** The questions of an AskUserQuestion that waits in a terminal, for an answer
 *  card. Both PreToolUse and PermissionRequest carry them. The next hook event
 *  of the session replaces the signal, so an answered question goes away by
 *  itself. Only what the card shows, cut to fixed sizes. */
export function choicesOf(input: any) {
  if (input.tool_name !== "AskUserQuestion") return;
  const questions = input.tool_input?.questions;
  if (!Array.isArray(questions) || !questions.length) return;
  const text = (v: unknown, max: number) => String(v ?? "").slice(0, max);
  const kept = questions.slice(0, 4).map((q: any) => ({
    header: text(q?.header, 60),
    question: text(q?.question, 1000),
    multiSelect: q?.multiSelect === true,
    options: (Array.isArray(q?.options) ? q.options : [])
      .slice(0, 8)
      .map((o: any) => ({
        label: text(o?.label, 200),
        description: text(o?.description, 500),
      })),
  }));
  // PermissionRequest has no tool_use_id; both events must give the same id.
  const id = createHash("sha256").update(JSON.stringify(kept)).digest("hex").slice(0, 16);
  return { id, questions: kept };
}

export function installClaudeProfile(
  configDir: string,
  profile: string,
  dataDir = monitorDir(),
) {
  mkdirSync(configDir, { recursive: true });
  const path = join(configDir, "settings.json");
  const original = existsSync(path) ? readFileSync(path, "utf8") : "{}";
  const settings = JSON.parse(original);
  if (!existsSync(path + ".cfind-backup"))
    writeFileSync(path + ".cfind-backup", original, { mode: 0o600 });
  const script = fileURLToPath(import.meta.url).replace(/\.ts$/, ".js");
  const command = `${quoteForPosixShell(process.execPath)} ${quoteForPosixShell(script)}`;
  const args = ` ${quoteForPosixShell(profile)} ${quoteForPosixShell(dataDir)}`;
  const originalStatus = settings.statusLine?.command;
  if (!originalStatus?.includes(`${script}' statusline`)) {
    const encoded = Buffer.from(originalStatus || "").toString("base64");
    settings.statusLine = {
      ...settings.statusLine,
      type: "command",
      command:
        command + " statusline" + args + " " + quoteForPosixShell(encoded),
    };
  }
  settings.hooks ??= {};
  for (const event of [
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PermissionRequest",
    "Stop",
    "SubagentStart",
    "SubagentStop",
  ]) {
    const entries = (settings.hooks[event] ??= []);
    if (
      !entries.some((e: any) =>
        e.hooks?.some((h: any) => h.command?.includes(script)),
      )
    )
      entries.push({
        hooks: [
          {
            type: "command",
            command: command + " hook" + args,
            timeout: 5,
            async: true,
          },
        ],
      });
  }
  addTodoHook(settings);
  const temp = path + ".cfind-tmp";
  writeFileSync(temp, JSON.stringify(settings, null, 2) + "\n", {
    mode: 0o600,
  });
  renameSync(temp, path);
}

/** A SessionStart hook that gives each new chat its project's open goals and
 *  questions. It runs in step, not async, because its output is the context. */
function addTodoHook(settings: any) {
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url)),
    command = `${quoteForPosixShell(process.execPath)} ${quoteForPosixShell(cli)} todo --hook`;
  settings.hooks ??= {};
  const entries = (settings.hooks.SessionStart ??= []);
  if (!entries.some((e: any) => e.hooks?.some((h: any) => h.command?.includes("todo --hook"))))
    entries.push({ hooks: [{ type: "command", command, timeout: 5 }] });
}

/** The same hook for Codex, in `$CODEX_HOME/hooks.json`. Codex asks once to trust it. */
export function installCodexHooks(codexHome: string) {
  mkdirSync(codexHome, { recursive: true });
  const path = join(codexHome, "hooks.json"),
    settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  addTodoHook(settings);
  const temp = path + ".cfind-tmp";
  writeFileSync(temp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}

/** The hooks that tell cfind about each Antigravity chat, as one entry named
 *  "cfind" in `<gemini dir>/config/hooks.json`. Other entries stay as they are, and
 *  the file keeps its indent. The first change saves the old file beside it. */
export function installAgyHooks(
  geminiDir = process.env["ANTIGRAVITY_GEMINI_DIR"] || join(homedir(), ".gemini"),
  dataDir = monitorDir(),
) {
  const dir = join(geminiDir, "config"),
    path = join(dir, "hooks.json"),
    original = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  let hooks: any = {};
  if (original?.trim()) {
    try {
      hooks = JSON.parse(original);
    } catch {
      throw new Error(`${path} is not valid JSON, so cfind left it alone`);
    }
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks))
      throw new Error(`${path} is not a JSON object, so cfind left it alone`);
  }
  const script = fileURLToPath(new URL("./agyhook.js", import.meta.url)),
    handler = {
      type: "command",
      command: `${quoteForPosixShell(process.execPath)} ${quoteForPosixShell(script)} ${quoteForPosixShell(dataDir)}`,
      timeout: 5,
    },
    entry = {
      enabled: true,
      SessionStart: [handler],
      PreToolUse: [{ matcher: "*", hooks: [handler] }],
      PreInvocation: [handler],
      Stop: [handler],
    };
  if (JSON.stringify(hooks["cfind"]) === JSON.stringify(entry)) return false;
  hooks["cfind"] = entry;
  const indent = /^\n?([ \t]+)"/m.exec(original ?? "")?.[1] ?? "  ";
  mkdirSync(dir, { recursive: true });
  if (original !== undefined && !existsSync(path + ".cfind-backup"))
    writeFileSync(path + ".cfind-backup", original, { mode: 0o600 });
  const temp = path + ".cfind-tmp";
  writeFileSync(temp, JSON.stringify(hooks, null, indent) + "\n", { mode: 0o600 });
  renameSync(temp, path);
  return true;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [mode, profile, dataDir, encoded] = process.argv.slice(2);
  const input = readFileSync(0, "utf8");
  try {
    recordSignal(
      profile!,
      JSON.parse(input),
      dataDir,
      mode === "statusline" ? "statusline" : "hook",
    );
  } catch {}
  if (mode === "statusline" && encoded) {
    const command = Buffer.from(encoded, "base64").toString("utf8");
    if (command) {
      const result = spawnSync(command, {
        shell: true,
        input,
        encoding: "utf8",
        timeout: 4000,
        maxBuffer: 1024 * 1024,
      });
      if (result.stdout) process.stdout.write(result.stdout);
    }
  }
}
