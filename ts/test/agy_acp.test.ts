import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentWorkspace, applyAcpUpdate, newAgent, type Agent } from "../src/agents.ts";
import { agyHook } from "../src/agyhook.ts";

const wait = async (cond: () => boolean, what: string, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out: " + what);
    await new Promise((r) => setTimeout(r, 15));
  }
};

function setup(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cfind-acp-")),
    bin = join(dir, "agy"),
    saved = { ...process.env };
  copyFileSync(new URL("./fake_acp.cjs", import.meta.url).pathname, bin);
  writeFileSync(bin, "#!/usr/bin/env node\n" + readFileSync(bin, "utf8"));
  chmodSync(bin, 0o755);
  mkdirSync(join(dir, "proj"));
  mkdirSync(join(dir, "g", "antigravity-cli", "conversations"), { recursive: true });
  const log = join(dir, "log");
  process.env["CFIND_AGY_BIN"] = bin;
  process.env["FAKE_LOG"] = log;
  process.env["CFIND_DATA_DIR"] = join(dir, "data");
  process.env["CLAUDE_CODE_SESSION_ID"] = "leak";
  process.env["ANTIGRAVITY_CSRF_TOKEN"] = "secret-value";
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const w = new AgentWorkspace(
    [{ id: "agy", source: "agy", label: "Antigravity CLI", path: join(dir, "g", "antigravity-cli", "conversations") }],
    join(dir, "data"),
  );
  const sent = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const agent = (id: string) => w.snapshot().agents.find((a) => a.id === id) as Agent;
  return {
    dir, w, sent, agent, cwd: join(dir, "proj"),
    done: () => {
      w.close();
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("acp: create, stream, tool rows with output, plan, usage, title, then idle", async () => {
  const t = setup();
  try {
    const a = await t.w.create("agy", t.cwd, "plain request");
    await wait(() => t.agent(a.id).state === "idle", "idle");
    const s = t.agent(a.id);
    assert.equal(s.sid, "s-1");
    assert.equal(s.model, "Model One");
    assert.deepEqual(s.messages.filter((m) => m.role === "assistant").map((m) => m.text), ["Hello world", " done"]);
    assert.ok(!JSON.stringify(s.messages).includes("secret thinking"));
    const bash = s.messages.find((m) => m.id === "t1")!;
    assert.equal(bash.tool?.name, "Bash");
    assert.equal(bash.tool?.input, "cat notes.txt");
    assert.equal(bash.tool?.output, "file body");
    assert.equal(bash.images?.length, 1);
    const edit = s.messages.find((m) => m.id === "t2")!;
    assert.equal(edit.tool?.name, "Edit");
    assert.match(edit.tool!.input, /\/w\/a\.ts/);
    assert.match(s.messages.find((m) => m.role === "note")!.text, /\[x\] Step one\n- \[ \] Step two/);
    assert.deepEqual(s.usage, { used: 1200, size: 1000000 });
    assert.equal(s.title, "Notes chat");
    // The prompt, and what cfind told agy about itself.
    const init = t.sent().find((m) => m.argv)!;
    assert.equal(init.argv[0], "acp");
    assert.equal(init.argv[2], join(t.dir, "g"));
    assert.deepEqual(init.argv.slice(3), ["--app-data-dir", "antigravity-cli"]);
    assert.deepEqual(init.env, ["CFIND_ACP"], "chat variables are removed");
    const hello = t.sent().find((m) => m.in?.method === "initialize")!.in.params;
    assert.equal(hello.clientCapabilities.terminal, false);
    assert.equal(hello.clientCapabilities.fs.readTextFile, false);
    assert.deepEqual(t.sent().find((m) => m.in?.method === "session/new")!.in.params, { cwd: t.cwd, mcpServers: [] });
    // Follow-up on the same session, queued while it ran, goes out after.
    await t.w.send(a.id, "plain again");
    await wait(() => t.agent(a.id).messages.filter((m) => m.role === "user").length === 2 && t.agent(a.id).state === "idle", "second turn");
    assert.equal(t.sent().filter((m) => m.in?.method === "session/new").length, 1);
    assert.equal(t.sent().filter((m) => m.in?.method === "session/prompt").length, 2);
  } finally {
    t.done();
  }
});

test("acp: unknown update kinds are ignored and logged once", () => {
  const a = newAgent("agy", "/w", "x"),
    seen: string[] = [];
  applyAcpUpdate(a, { sessionUpdate: "future_thing" }, (k) => seen.push(k));
  applyAcpUpdate(a, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hidden" } });
  assert.deepEqual(seen, ["future_thing"]);
  assert.deepEqual(a.messages, []);
});

test("acp: permission card has Claude's shape, allow once / always / deny map to options", async () => {
  const t = setup();
  try {
    for (const [answer, option] of [
      [{ allow: true }, "o-once"],
      [{ allow: true, always: true }, "o-always"],
      [{ allow: false }, "o-no"],
    ] as const) {
      const a = await t.w.create("agy", t.cwd, "approve this");
      await wait(() => t.agent(a.id).state === "waiting", "waiting");
      const p = t.agent(a.id).pending!;
      assert.equal(p.method, "can_use_tool");
      assert.equal(p.params.tool_name, "Bash");
      assert.deepEqual(p.params.input, { command: "rm -rf build" });
      assert.deepEqual(p.params.permission_suggestions, [{ type: "addRules", destination: "session" }]);
      await t.w.respond(a.id, { ...answer, requestId: p.id });
      await wait(() => t.agent(a.id).state === "idle", "idle");
      const s = t.agent(a.id);
      assert.ok(s.messages.some((m) => m.role === "assistant" && m.text === "outcome:" + option), option);
      assert.equal(s.pending, undefined);
      assert.equal(s.messages.find((m) => m.id === "t-ap")?.tool?.error, option === "o-no" ? true : undefined);
      t.w.dismiss(a.id);
    }
  } finally {
    t.done();
  }
});

test("acp: a stale answer is refused", async () => {
  const t = setup();
  try {
    const a = await t.w.create("agy", t.cwd, "approve");
    await wait(() => t.agent(a.id).state === "waiting", "waiting");
    await assert.rejects(t.w.respond(a.id, { allow: true, requestId: "old" }), /changed or expired/);
    await t.w.respond(a.id, { allow: true });
    await wait(() => t.agent(a.id).state === "idle", "idle");
  } finally {
    t.done();
  }
});

test("acp: a question form becomes an AskUserQuestion card and the answers go back", async () => {
  const t = setup();
  try {
    const a = await t.w.create("agy", t.cwd, "question please");
    await wait(() => t.agent(a.id).state === "waiting", "waiting");
    const p = t.agent(a.id).pending!;
    assert.equal(p.params.tool_name, "AskUserQuestion");
    const qs = p.params.input.questions;
    assert.equal(qs[0].question, "Which color?");
    assert.deepEqual(qs[0].options.map((o: any) => o.label), ["red", "blue"]);
    assert.deepEqual(qs[1].options, []);
    await t.w.respond(a.id, { allow: true, answers: { "Which color?": ["blue"], "Any notes?": ["none"] } });
    await wait(() => t.agent(a.id).state === "idle", "idle");
    const reply = t.agent(a.id).messages.find((m) => m.text.startsWith("answer:"))!;
    assert.deepEqual(JSON.parse(reply.text.slice(7)), { action: "accept", content: { color: "blue", notes: "none" } });
    assert.ok(t.agent(a.id).messages.some((m) => m.role === "user" && /blue/.test(m.text)));
  } finally {
    t.done();
  }
});

test("acp: cancel interrupts a running reply; send-now cancels and sends the queue", async () => {
  const t = setup();
  try {
    const a = await t.w.create("agy", t.cwd, "slow one");
    await wait(() => t.agent(a.id).state === "running" && t.agent(a.id).messages.some((m) => m.text === "working"), "running");
    await t.w.cancel(a.id);
    assert.equal(t.agent(a.id).state, "stopped");
    await wait(() => t.sent().some((m) => m.in?.method === "session/cancel" && m.in.params.sessionId === "s-1"), "cancel sent");
    // A new agent: send-now with a queued message.
    const b = await t.w.create("agy", t.cwd, "slow two");
    await wait(() => t.agent(b.id).messages.some((m) => m.text === "working"), "working");
    await t.w.send(b.id, "plain next");
    assert.equal(t.agent(b.id).queue.length, 1);
    await t.w.sendNow(b.id);
    await wait(() => t.agent(b.id).state === "idle" && t.agent(b.id).queue.length === 0, "queue sent");
    assert.ok(t.agent(b.id).messages.some((m) => m.text === "Hello world"));
  } finally {
    t.done();
  }
});

test("acp: mode and model changes reach the session, also when picked before it exists", async () => {
  const t = setup();
  try {
    const a = await t.w.create("agy", t.cwd, "plain");
    await wait(() => t.agent(a.id).state === "idle", "idle");
    t.w.setMode(a.id, "plan");
    await wait(() => t.sent().some((m) => m.in?.method === "session/set_mode"), "set_mode");
    assert.deepEqual(t.sent().find((m) => m.in?.method === "session/set_mode")!.in.params, { sessionId: "s-1", modeId: "plan" });
    await wait(() => t.agent(a.id).mode === "plan", "mode echoed");
    assert.equal(t.agent(a.id).permissionMode, "manual");
    t.w.setMode(a.id, "auto");
    await wait(() => t.agent(a.id).permissionMode === "auto", "auto");
    t.w.setMode(a.id, "manual");
    await wait(() => t.agent(a.id).mode === "default", "default");
    assert.throws(() => t.w.setMode(a.id, "bogus"), /Unknown mode/);
    await t.w.send(a.id, "/model Model Two");
    assert.deepEqual(t.sent().find((m) => m.in?.method === "session/set_model")!.in.params, { sessionId: "s-1", modelId: "m2" });
    assert.equal(t.agent(a.id).model, "Model Two");
    // Before the session exists: applied when it opens.
    const b = await t.w.create("agy", t.cwd, "");
    t.w.setMode(b.id, "accept-edits");
    await wait(() => t.agent(b.id).state === "idle" && t.agent(b.id).sid !== undefined, "b open");
    await wait(() => t.sent().some((m) => m.in?.method === "session/set_mode" && m.in.params.modeId === "accept-edits"), "mode applied");
  } finally {
    t.done();
  }
});

test("acp: resume an existing chat without replaying history; load is the fallback", async () => {
  for (const noResume of [false, true]) {
    const t = setup(noResume ? { FAKE_NO_RESUME: "1" } : {});
    try {
      const a = await t.w.create("agy", t.cwd, "plain", "conv-1", "/h");
      await wait(() => t.agent(a.id).state === "idle", "idle");
      const s = t.agent(a.id);
      assert.equal(s.sid, "conv-1");
      assert.equal(t.sent().some((m) => m.in?.method === "session/new"), false);
      assert.equal(t.sent().some((m) => m.in?.method === "session/load"), noResume);
      assert.ok(!s.messages.some((m) => /old (question|answer)/.test(m.text)), "history is not replayed");
      assert.equal(s.model, "Model Two");
      assert.deepEqual(s.messages.filter((m) => m.role === "assistant").map((m) => m.text), ["Hello world", " done"]);
    } finally {
      t.done();
    }
  }
  const t = setup();
  try {
    const a = await t.w.create("agy", t.cwd, "plain", "foreign-1");
    await wait(() => t.agent(a.id).state === "failed", "failed");
    assert.match(t.agent(a.id).error!, /another Antigravity app/);
  } finally {
    t.done();
  }
});

test("acp: slash commands and models from agy, and the first listing without a session", async () => {
  const t = setup();
  try {
    // No session yet: models come from `agy models`.
    let names = (await t.w.commands("agy", t.cwd)).map((c) => c.name);
    assert.deepEqual(names, ["model", "model Model One", "model Model Two"]);
    const a = await t.w.create("agy", t.cwd, "plain");
    await wait(() => t.agent(a.id).state === "idle", "idle");
    const list = await t.w.commands("agy", t.cwd);
    assert.deepEqual(list.map((c) => c.name), ["model", "model m1", "model m2", "plan", "compact"]);
    assert.equal(list.find((c) => c.name === "plan")!.hint, "task");
    // A leading slash command goes to agy as the prompt text.
    await t.w.send(a.id, "/compact");
    await wait(() => t.agent(a.id).messages.filter((m) => m.role === "user").length === 2 && t.agent(a.id).state === "idle", "second");
    const prompts = t.sent().filter((m) => m.in?.method === "session/prompt");
    assert.equal(prompts.at(-1)!.in.params.prompt[0].text, "/compact");
  } finally {
    t.done();
  }
});

test("acp: signed in and signed out", async () => {
  const on = setup();
  try {
    assert.deepEqual(await on.w.accounts(), [{ profile: "agy", connected: true }]);
  } finally {
    on.done();
  }
  const off = setup({ FAKE_AUTH: "out" });
  try {
    assert.deepEqual(await off.w.accounts(), [{ profile: "agy", connected: false }]);
    const a = await off.w.create("agy", off.cwd, "plain");
    await wait(() => off.agent(a.id).state === "failed", "failed");
    assert.match(off.agent(a.id).error!, /Not signed in/);
  } finally {
    off.done();
  }
});

test("acp: a crash fails the running turn, and the next message starts a new process and resumes", async () => {
  const t = setup();
  try {
    const a = await t.w.create("agy", t.cwd, "plain");
    await wait(() => t.agent(a.id).state === "idle", "idle");
    await t.w.send(a.id, "crash now");
    await wait(() => t.agent(a.id).state === "failed", "failed");
    assert.match(t.agent(a.id).error!, /exited \(3\)/);
    await t.w.send(a.id, "plain after");
    await wait(() => t.agent(a.id).state === "idle" && t.agent(a.id).messages.filter((m) => m.text === "Hello world").length === 2, "recovered");
    assert.equal(t.sent().filter((m) => m.argv).length, 2, "a second process");
    assert.ok(t.sent().some((m) => m.in?.method === "session/resume" && m.in.params.sessionId === "s-1"));
  } finally {
    t.done();
  }
});

test("acp: an idle agent sleeps (process ends) and the next message wakes it", async () => {
  const t = setup();
  try {
    const a = await t.w.create("agy", t.cwd, "plain");
    await wait(() => t.agent(a.id).state === "idle", "idle");
    assert.deepEqual(t.w.sleepable().map((x) => x.id), [a.id]);
    t.w.sleepAgent(a.id);
    assert.equal(t.agent(a.id).asleep, true);
    assert.deepEqual(t.w.sleepable(), []);
    await wait(() => t.sent().some((m) => m.in?.method === "session/close"), "close sent");
    await t.w.send(a.id, "plain wake");
    await wait(() => t.agent(a.id).state === "idle" && t.agent(a.id).messages.filter((m) => m.text === "Hello world").length === 2, "woke");
    assert.equal(t.agent(a.id).asleep, undefined);
    assert.ok(t.sent().some((m) => m.in?.method === "session/resume"));
  } finally {
    t.done();
  }
});

test("acp: a command row with cfind ask sets the ask, and images go as ACP image blocks", async () => {
  const t = setup();
  try {
    const { saveUpload } = await import("../src/uploads.ts");
    const png = Buffer.from("iVBORw0KGgo=", "base64"),
      id = saveUpload(png) as string;
    const a = await t.w.create("agy", t.cwd, "plain ask me", undefined, undefined, [id]);
    await wait(() => t.agent(a.id).state === "idle", "idle");
    assert.equal(t.agent(a.id).ask, "Which branch?");
    assert.ok(t.agent(a.id).messages.some((m) => m.question && m.text === "Which branch?"));
    const blocks = t.sent().find((m) => m.in?.method === "session/prompt")!.in.params.prompt;
    assert.equal(blocks[0].type, "image");
    assert.equal(blocks[0].data, png.toString("base64"));
  } finally {
    t.done();
  }
});

test("acp: the hook ignores events from a dashboard agent process", () => {
  const out = agyHook(
    { conversationId: "abc", hookEventName: "SessionStart", cwd: "/w" },
    { dataDir: "/nonexistent/x", env: { CFIND_ACP: "1" }, ppid: 1, ps: () => { throw new Error("must not run"); }, alive: () => true, roots: () => [], now: () => 1, todo: () => "x" },
  );
  assert.equal(out, "{}");
});

test("acp: open in terminal closes the session and hands off to agy --conversation; login opens agy", { skip: spawnSync("tmux", ["-V"]).status !== 0 }, async () => {
  const t = setup(),
    socket = `cfind-acp-${process.pid}`,
    prior = process.env["CFIND_TMUX_BIN"],
    tmux = (...args: string[]) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8" }).trim();
  writeFileSync(join(t.dir, "tmux"), `#!/bin/sh\nexec tmux -L ${socket} -f /dev/null "$@"\n`, { mode: 0o700 });
  process.env["CFIND_TMUX_BIN"] = join(t.dir, "tmux");
  try {
    const a = await t.w.create("agy", t.cwd, "plain");
    await wait(() => t.agent(a.id).state === "idle", "idle");
    t.w.setMode(a.id, "plan");
    await wait(() => t.agent(a.id).mode === "plan", "plan");
    const r = await t.w.openInTerminal(a.id);
    assert.equal(r.sid, "s-1");
    assert.match(r.pane, /^%\d+$/);
    assert.equal(t.w.snapshot().agents.length, 0);
    await wait(() => t.sent().some((m) => m.in?.method === "session/close"), "close");
    const cmd = tmux("list-panes", "-a", "-F", "#{pane_start_command}");
    assert.match(cmd, /--conversation s-1 --mode plan/);
    assert.doesNotMatch(cmd, /secret-value/);
    const login = await t.w.login("agy");
    assert.equal(login.state, "running");
    assert.match(tmux("list-panes", "-a", "-F", "#{pane_start_command}"), /agy/);
    // Not while it works.
    const b = await t.w.create("agy", t.cwd, "slow");
    await wait(() => t.agent(b.id).state === "running", "running");
    await assert.rejects(t.w.openInTerminal(b.id), /Wait for the reply/);
  } finally {
    try { tmux("kill-server"); } catch {}
    if (prior === undefined) delete process.env["CFIND_TMUX_BIN"]; else process.env["CFIND_TMUX_BIN"] = prior;
    t.done();
  }
});
