import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyHook, agyProcess, type HookDeps } from "../src/agyhook.ts";
import { installAgyHooks } from "../src/collector.ts";
import { currentChat } from "../src/todo.ts";
import { resumeCommand } from "../src/live.ts";
import { AgentWorkspace } from "../src/agents.ts";
import { launchdEnv } from "../src/service.ts";
import { IDLE_MS, Sleeper, transcriptFacts, type SleeperDeps } from "../src/sleeper.ts";
import { Monitor } from "../src/monitor.ts";
import { T0, agent, makeStore, tool, user, type Chat } from "./agy_fixture.ts";

const SID = "11111111-aaaa-4bbb-8ccc-000000000001";
const START = "Mon Nov 30 10:20:32 2026";
// pid ppid lstart command: the hook (900) runs under sh (800) under agy (700) under zsh (600).
const PS = [
  `  600     1 Mon Nov 30 09:00:00 2026 -zsh`,
  `  700   600 ${START} /Users/x/.local/bin/agy --conversation ${SID}`,
  `  800   700 ${START} sh -c node hook.js`,
  `  900   800 ${START} node hook.js`,
].join("\n");

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "cfind-agy-live-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function deps(dir: string, over: Partial<HookDeps> = {}): HookDeps {
  return {
    dataDir: join(dir, "data"),
    env: { TMUX_PANE: "%7" },
    ppid: 800,
    ps: () => PS,
    alive: () => true,
    roots: () => [],
    now: () => 1234,
    todo: () => "cfind todo: nothing open for p.",
    ...over,
  };
}
const record = (dir: string, pid = 700) => JSON.parse(readFileSync(join(dir, "data", "live", `${pid}.json`), "utf8"));

test("agyProcess walks up to the agy process, and finds none for another program", () => {
  assert.deepEqual(agyProcess(PS, 800), { pid: 700, start: START });
  assert.deepEqual(agyProcess(PS, 700), { pid: 700, start: START });
  assert.equal(agyProcess(PS, 600), undefined);
  assert.equal(agyProcess(PS.replace("/Users/x/.local/bin/agy", "/usr/bin/agyx"), 800), undefined);
  assert.equal(agyProcess(PS, 12345), undefined);
});

test("hook: each event writes the live record with the right state", () => {
  const { dir, done } = scratch();
  try {
    const run = (input: object, d = deps(dir)) => agyHook({ conversationId: SID, cwd: dir, ...input }, d);
    assert.equal(run({ hookEventName: "SessionStart" }), "{}");
    let r = record(dir);
    assert.deepEqual(
      { ...r, updatedAt: 0 },
      { kind: "interactive", profile: "agy", sessionId: SID, pid: 700, procStart: START, tmux: "%7", status: "idle", updatedAt: 0 },
    );
    assert.equal(r.updatedAt, 1234);
    for (const [event, extra, status] of [
      ["PreInvocation", {}, "busy"],
      ["PreToolUse", { toolCall: { id: "t", name: "run_command", args: {} } }, "busy"],
      ["PostToolUse", {}, "busy"],
      ["Stop", { fullyIdle: true }, "idle"],
      // The turn ended while a background task still runs: the prompt takes input.
      ["Stop", { fullyIdle: false }, "shell"],
    ] as const) {
      assert.equal(run({ hookEventName: event, ...extra }), "{}");
      assert.equal(record(dir).status, status, event);
    }
    // Not in tmux: no pane. An odd pane value is dropped.
    run({ hookEventName: "PreInvocation" }, deps(dir, { env: {} }));
    assert.equal(record(dir).tmux, "");
    run({ hookEventName: "PreInvocation" }, deps(dir, { env: { TMUX_PANE: "%7; rm" } }));
    assert.equal(record(dir).tmux, "");
    // An unknown event writes nothing new and prints {}.
    r = record(dir);
    assert.equal(run({ hookEventName: "Whatever" }), "{}");
    assert.deepEqual(record(dir), r);
  } finally {
    done();
  }
});

test("hook: profile comes from the store that holds the chat, else the transcript path", () => {
  const { dir, done } = scratch();
  try {
    const cwd = join(dir, "proj");
    mkdirSync(cwd);
    const app = makeStore([{ id: SID, cwd, steps: [user("hi", T0)] }], "antigravity", join(dir, "g"));
    agyHook({ conversationId: SID, hookEventName: "PreInvocation" }, deps(dir, { roots: () => [app.store] }));
    assert.equal(record(dir).profile, "agy-app");
    const other = "22222222-aaaa-4bbb-8ccc-000000000002";
    agyHook({ conversationId: other, hookEventName: "PreInvocation", transcriptPath: "/p/.gemini/antigravity/transcript.jsonl" }, deps(dir));
    assert.equal(record(dir).profile, "agy-app");
    agyHook({ conversationId: other, hookEventName: "PreInvocation", transcriptPath: "/p/.gemini/antigravity-cli/t.jsonl" }, deps(dir));
    assert.equal(record(dir).profile, "agy");
  } finally {
    done();
  }
});

test("hook: SessionStart drops records of ended chats and reused pids, and keeps others", () => {
  const { dir, done } = scratch();
  try {
    const live = join(dir, "data", "live");
    mkdirSync(live, { recursive: true });
    const put = (name: string, r: object) => writeFileSync(join(live, name), JSON.stringify(r));
    const base = { kind: "interactive", profile: "agy", sessionId: "x", procStart: START, status: "idle", tmux: "", updatedAt: 1 };
    put("601.json", { ...base, pid: 601 });
    put("602.json", { ...base, pid: 602, procStart: "Mon Jan  1 00:00:00 2001" });
    put("603.json", { ...base, pid: 603 });
    put("604.json", { ...base, pid: 604, profile: "other" });
    const ps = PS + `\n  602 1 ${START} /bin/other\n  603 1 ${START} /Users/x/.local/bin/agy`;
    agyHook({ conversationId: SID, hookEventName: "SessionStart" }, deps(dir, { ps: () => ps, alive: (p) => p !== 601 }));
    assert.deepEqual(readdirSync(live).sort(), ["603.json", "604.json", "700.json"]);
  } finally {
    done();
  }
});

test("hook: SessionStart prints the todo context as an injected system message", () => {
  const { dir, done } = scratch();
  try {
    const seen: string[][] = [];
    const out = agyHook(
      { conversationId: SID, hookEventName: "SessionStart", cwd: "/work/p" },
      deps(dir, { todo: (cwd, sid) => (seen.push([cwd, sid]), "cfind todo for p\nGoals:\n  #1  ship") }),
    );
    assert.deepEqual(JSON.parse(out), { injectSteps: [{ systemMessage: { systemMessage: "cfind todo for p\nGoals:\n  #1  ship" } }] });
    assert.deepEqual(seen, [["/work/p", SID]]);
    // The workspace path stands in for a missing cwd. Other events never inject.
    agyHook({ conversationId: SID, hookEventName: "SessionStart", workspacePaths: ["/w2"] }, deps(dir, { todo: (cwd) => (seen.push([cwd]), "x") }));
    assert.deepEqual(seen.at(-1), ["/w2"]);
    assert.equal(agyHook({ conversationId: SID, hookEventName: "PreInvocation", cwd: "/w" }, deps(dir, { todo: () => "x" })), "{}");
  } finally {
    done();
  }
});

test("hook: any error, bad input or no agy process ends with {} and no throw", () => {
  const { dir, done } = scratch();
  try {
    const boom = () => {
      throw new Error("ps failed");
    };
    assert.equal(agyHook({ conversationId: SID, hookEventName: "PreInvocation" }, deps(dir, { ps: boom })), "{}");
    assert.equal(agyHook(null, deps(dir)), "{}");
    assert.equal(agyHook({ conversationId: "../etc", hookEventName: "PreInvocation" }, deps(dir)), "{}");
    assert.equal(agyHook({ conversationId: SID, hookEventName: "PreInvocation" }, deps(dir, { ppid: 600 })), "{}");
    assert.equal(existsSync(join(dir, "data", "live", "700.json")), false);
    assert.equal(agyHook({ conversationId: SID, hookEventName: "SessionStart", cwd: "/x" }, deps(dir, { todo: boom })), "{}");
    // A data dir that cannot be written to.
    writeFileSync(join(dir, "file"), "");
    assert.equal(agyHook({ conversationId: SID, hookEventName: "PreInvocation" }, deps(dir, { dataDir: join(dir, "file") })), "{}");
  } finally {
    done();
  }
});

test("hook: the script run by node prints {} for bad stdin and exits 0", async () => {
  const { spawnSync } = await import("node:child_process");
  const { dir, done } = scratch();
  try {
    const r = spawnSync(
      process.execPath,
      ["--loader", new URL("./typescript-loader.mjs", import.meta.url).pathname, new URL("../src/agyhook.ts", import.meta.url).pathname, join(dir, "data")],
      { input: "not json", encoding: "utf8", env: { ...process.env, ANTIGRAVITY_CSRF_TOKEN: "secret-value" } },
    );
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), "{}");
    assert.ok(!r.stdout.includes("secret-value") && !r.stderr.includes("secret-value"));
  } finally {
    done();
  }
});

test("installer: merges a cfind entry, keeps other hooks and indent, backs up once, is idempotent", () => {
  const { dir, done } = scratch();
  try {
    const gemini = join(dir, "gemini"),
      file = join(gemini, "config", "hooks.json");
    mkdirSync(join(gemini, "config"), { recursive: true });
    const original = '{\n    "lint": {\n        "enabled": false,\n        "Stop": [{ "command": "./lint.sh" }]\n    }\n}\n';
    writeFileSync(file, original);
    assert.equal(installAgyHooks(gemini, join(dir, "data")), true);
    const hooks = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(hooks.lint, JSON.parse(original).lint);
    assert.equal(hooks.cfind.enabled, true);
    for (const event of ["SessionStart", "PreInvocation", "Stop"]) {
      assert.equal(hooks.cfind[event].length, 1);
      assert.equal(hooks.cfind[event][0].type, "command");
      assert.match(hooks.cfind[event][0].command, /agyhook\.js' '.*data'$/);
      assert.equal(hooks.cfind[event][0].timeout, 5);
    }
    assert.equal(hooks.cfind.PreToolUse[0].matcher, "*");
    assert.equal(hooks.cfind.PreToolUse[0].hooks.length, 1);
    assert.match(readFileSync(file, "utf8"), /^\{\n {4}"lint"/);
    assert.equal(readFileSync(file + ".cfind-backup", "utf8"), original);
    const after = readFileSync(file, "utf8");
    assert.equal(installAgyHooks(gemini, join(dir, "data")), false);
    assert.equal(readFileSync(file, "utf8"), after);
    // A changed data folder replaces the entry; the first backup stays.
    assert.equal(installAgyHooks(gemini, join(dir, "data2")), true);
    assert.equal(Object.keys(JSON.parse(readFileSync(file, "utf8"))).length, 2);
    assert.equal(readFileSync(file + ".cfind-backup", "utf8"), original);
  } finally {
    done();
  }
});

test("installer: creates the file when none exists, and leaves a broken one alone", () => {
  const { dir, done } = scratch();
  try {
    const gemini = join(dir, "gemini"),
      file = join(gemini, "config", "hooks.json");
    installAgyHooks(gemini, join(dir, "data"));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))), ["cfind"]);
    assert.equal(existsSync(file + ".cfind-backup"), false);
    writeFileSync(file, "{ nope");
    assert.throws(() => installAgyHooks(gemini, join(dir, "data")), /not valid JSON/);
    assert.equal(readFileSync(file, "utf8"), "{ nope");
    writeFileSync(file, "[]");
    assert.throws(() => installAgyHooks(gemini, join(dir, "data")), /not a JSON object/);
  } finally {
    done();
  }
});

test("launchd keeps the Antigravity folders", () => {
  const env = launchdEnv({ PATH: "/bin", ANTIGRAVITY_GEMINI_DIR: "/g", ANTIGRAVITY_APP_DATA_DIR: "x", ANTIGRAVITY_CSRF_TOKEN: "secret" });
  assert.equal(env["ANTIGRAVITY_GEMINI_DIR"], "/g");
  assert.equal(env["ANTIGRAVITY_APP_DATA_DIR"], "x");
  assert.equal(env["ANTIGRAVITY_CSRF_TOKEN"], undefined);
});

test("cfind todo, ask and title find an Antigravity chat by its conversation id", () => {
  assert.deepEqual(currentChat({ ANTIGRAVITY_CONVERSATION_ID: SID }), { source: "agy", sid: SID });
  // Its own variable wins over one inherited from the program that started it.
  assert.deepEqual(currentChat({ ANTIGRAVITY_CONVERSATION_ID: SID, CLAUDE_CODE_SESSION_ID: "c" }), { source: "agy", sid: SID });
  assert.deepEqual(currentChat({ CLAUDE_CODE_SESSION_ID: "c" }), { source: "claude", sid: "c" });
  assert.equal(currentChat({ ANTIGRAVITY_CONVERSATION_ID: "../x" }), undefined);
  assert.equal(currentChat({}), undefined);
});

test("resuming matches agy --conversation, --resume and -r, and not other words", () => {
  const re = resumeCommand(SID);
  for (const line of [
    `/Users/x/.local/bin/agy --conversation ${SID}`,
    `agy --resume ${SID}`,
    `/bin/sh /d/agy -r ${SID} --mode plan`,
    `agy --mode plan --conversation ${SID}`,
    `claude --resume ${SID}`,
    `/x/claude --model m --resume ${SID} --permission-mode plan`,
  ])
    assert.ok(re.test(line), line);
  for (const line of [
    `agy --conversation ${SID}x`,
    `agy ${SID}`,
    `agyx --conversation ${SID}`,
    `sh -c : 'agy' '--conversation' '${SID}'`,
    `codex resume ${SID}`,
  ])
    assert.ok(!re.test(line), line);
});

function workspace(dir: string) {
  return new AgentWorkspace(
    [
      { id: "claude", source: "claude", label: "Claude", path: join(dir, "c", "projects") },
      { id: "agy", source: "agy", label: "Antigravity CLI", path: join(dir, "g", "conversations") },
    ],
    join(dir, "data"),
  );
}

test("agents: agy terminal words are built for agy, and nothing routes agy to Claude", async () => {
  const { dir, done } = scratch();
  const saved = { ...process.env };
  try {
    process.env["CFIND_AGY_BIN"] = "/opt/agy/bin/agy";
    process.env["CFIND_CLAUDE_BIN"] = "/opt/claude/bin/claude";
    process.env["ANTIGRAVITY_CSRF_TOKEN"] = "secret-value";
    mkdirSync(join(dir, "proj"));
    const w = workspace(dir);
    // agy cannot run here, so only the built-in /model entry is listed.
    assert.deepEqual((await w.commands("agy", dir)).map((c) => c.name), ["model"]);
    assert.deepEqual(w.snapshot().agents, []);
    const words = w.resumeWords("agy", SID, "acceptEdits", "Gemini 3.1 Pro (High)");
    assert.equal(words[0], "env");
    assert.deepEqual(words.slice(-5), ["/opt/agy/bin/agy", "--conversation", SID, "--mode", "accept-edits"]);
    assert.ok(!words.includes("--model") && !words.includes("--resume") && !words.some((x) => /claude/.test(x)));
    // The chat and server variables of the agy that started the daemon are removed, not passed.
    for (const key of ["ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN", "CLAUDE_CODE_SESSION_ID", "ANTHROPIC_API_KEY", "CODEX_THREAD_ID"])
      assert.ok(words.join(" ").includes(`-u ${key}`), key);
    assert.ok(!words.some((x) => x.includes("secret-value")));
    assert.deepEqual(w.resumeWords("agy", SID).slice(-3), ["/opt/agy/bin/agy", "--conversation", SID]);
    assert.deepEqual(w.resumeWords("agy", SID, "bypassPermissions").slice(-3), ["/opt/agy/bin/agy", "--conversation", SID]);
    // Claude keeps its own words, and also drops agy's per-chat variables.
    const claude = w.resumeWords("claude", SID, "plan", "opus");
    assert.ok(claude.includes("/opt/claude/bin/claude") && claude.includes("--resume") && !claude.includes("--conversation"));
    assert.ok(claude.join(" ").includes("-u ANTIGRAVITY_CSRF_TOKEN"));
    w.close();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    done();
  }
});

function agyStore(dir: string, steps: Chat["steps"], gens: Chat["gens"] = []) {
  const cwd = join(dir, "proj");
  mkdirSync(cwd, { recursive: true });
  const store = makeStore([{ id: SID, cwd, steps, gens }], "antigravity-cli", join(dir, "g"));
  return { cwd, db: join(store.conversations, SID + ".db"), store };
}

test("sleeper facts for an agy chat: latest model, and a recent schedule call is a pending timer", () => {
  const { dir, done } = scratch();
  try {
    const { db } = agyStore(dir, [user("hi", T0), agent("ok", T0 + 1000)], [
      { model: "old-model", input: 1, output: 1 },
      { display: "Gemini 3.1 Pro (High)", input: 1, output: 1 },
    ]);
    assert.deepEqual(transcriptFacts(db, T0 + 5000), { mode: undefined, model: "Gemini 3.1 Pro (High)", timers: false });
    const { db: db2 } = agyStore(join(dir, "b"), [user("hi", T0), tool("schedule", { When: "in 1h" }, "ok", T0 + 1000)]);
    assert.equal(transcriptFacts(db2, T0 + 3600_000).timers, true);
    assert.equal(transcriptFacts(db2, T0 + 25 * 3600_000).timers, false);
    assert.deepEqual(transcriptFacts(join(dir, "missing.db"), T0), { mode: undefined, model: undefined, timers: false });
  } finally {
    done();
  }
});

test("sleeper: an idle agy chat beyond the recent ones sleeps and wakes with its own words", async () => {
  const { dir, done } = scratch();
  try {
    const { db } = agyStore(dir, [user("hi", T0), agent("ok", T0 + 1000)]);
    const now = T0 + 3 * 3600_000,
      sessions: any[] = [],
      live: any[] = [],
      ended: string[] = [],
      started: string[][] = [];
    for (let i = 0; i < 6; i++) {
      const id = i === 0 ? SID : `3333333${i}-aaaa-4bbb-8ccc-000000000003`;
      sessions.push({
        id, profile: "agy", source: "agy", path: i === 0 ? db : join(dir, `${id}.db`), cwd: "/w", title: "", model: "", parent: null,
        updatedAt: now - (6 - i) * 3600_000, startedAt: 0, state: "idle", tokens: {}, usageAvailable: false,
      });
      live.push({ profile: "agy", sessionId: id, pid: 1000 + i, procStart: "s", tmux: `%${i}`, status: "idle", updatedAt: 0, kind: "interactive" });
    }
    const deps: SleeperDeps = {
      sessions: () => sessions,
      live: () => live,
      held: () => 0,
      watched: () => false,
      spots: async () => new Map(live.map((r) => [r.tmux, { pane: r.tmux, panePid: 500, onScreen: false, inMode: false, session: "Work", window: 1, paneIndex: 0, layout: "" }])),
      end: async (r) => void (ended.push(r.sessionId), live.splice(live.indexOf(r), 1)),
      startOf: async () => "shell-start",
      typeInShell: async () => false,
      start: (_cwd, words) => void started.push(words),
      words: (_p, sid) => ["agy", "--conversation", sid],
      agents: () => [],
      sleepAgent: () => {},
      bootTime: async () => 0,
      tmuxStart: async () => undefined,
      reopen: async () => {},
      resuming: async () => false,
      now: () => now,
    };
    const s = new Sleeper(deps, join(dir, "sessions.json"));
    await s.tick();
    assert.deepEqual(ended, [SID]);
    assert.equal(s.row("agy", SID)?.state, "asleep");
    assert.equal(s.row("agy", SID)?.model, undefined);
    await s.wake("agy", SID);
    assert.deepEqual(started.at(-1), ["agy", "--conversation", SID]);
    assert.ok(IDLE_MS > 0);
  } finally {
    done();
  }
});

test("monitor: an agy chat with a live record is open in tmux, and an approval shows as waiting", async () => {
  const { dir, done } = scratch();
  try {
    const cwd = join(dir, "proj");
    mkdirSync(cwd);
    const WAIT = "22222222-aaaa-4bbb-8ccc-000000000002",
      store = makeStore(
        [
          { id: SID, cwd, steps: [user("hi", T0), agent("ok", T0 + 1)], summary: { status: "CASCADE_RUN_STATUS_IDLE" } },
          { id: WAIT, cwd, steps: [user("go", T0), tool("run_command", { CommandLine: "rm x" }, "", T0 + 1, { status: 9, pending: true })], summary: { status: "CASCADE_RUN_STATUS_RUNNING" } },
        ],
        "antigravity-cli",
        join(dir, "g"),
      ),
      data = join(dir, "data");
    mkdirSync(join(data, "live"), { recursive: true });
    // Started by a short-lived process, so its start time is real and then gone.
    const me = process.pid,
      { execFileSync } = await import("node:child_process"),
      start = execFileSync("ps", ["-o", "lstart=", "-p", String(me)], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } }).replace(/\s+/g, " ").trim();
    const put = (name: string, sid: string, status: string, procStart = start) =>
      writeFileSync(join(data, "live", name), JSON.stringify({ kind: "interactive", profile: "agy", sessionId: sid, pid: me, procStart, tmux: "%4", status, updatedAt: Date.now() }));
    put("a.json", SID, "busy");
    put("b.json", WAIT, "busy");
    const monitor = new Monitor({ roots: [{ id: "agy", label: "Antigravity CLI", source: "agy", path: store.conversations }], dataDir: data });
    await monitor.refresh();
    const by = (id: string) => monitor.snapshot().sessions.find((x) => x.id === id)!;
    assert.equal(by(SID).state, "running");
    assert.equal(by(SID).open, true);
    assert.equal(by(SID).tmux, true);
    // The hook only knew "busy"; the chat's own file says it waits for approval.
    assert.equal(by(WAIT).state, "waiting");
    assert.equal(monitor.live("agy", WAIT)?.status, "waiting");
    put("a.json", SID, "idle");
    assert.equal(by(SID).state, "idle");
    // A pid that another program now uses does not keep the chat open.
    put("a.json", SID, "idle", "Mon Jan  1 00:00:00 2001");
    const fresh = new Monitor({ roots: [{ id: "agy", label: "Antigravity CLI", source: "agy", path: store.conversations }], dataDir: data });
    await fresh.refresh();
    assert.equal(fresh.snapshot().sessions.find((x) => x.id === SID)!.open, undefined);
  } finally {
    done();
  }
});
