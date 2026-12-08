import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { addItem, allLists, listText, projectRoot, readList, setItem, todoDir } from "../src/todo.ts";
import { createWebServer } from "../src/web.ts";

const cli = new URL("../dist/cli.js", import.meta.url).pathname;

/** A temp data dir and a temp git project with a subfolder. */
function scratch() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cfind-todo-"))),
    project = join(home, "proj"),
    prior = process.env.CFIND_DATA_DIR;
  mkdirSync(join(project, ".git"), { recursive: true });
  mkdirSync(join(project, "src", "deep"), { recursive: true });
  process.env.CFIND_DATA_DIR = join(home, "data");
  return {
    home,
    project,
    env: { ...process.env, CFIND_DATA_DIR: join(home, "data") },
    done() {
      if (prior === undefined) delete process.env.CFIND_DATA_DIR;
      else process.env.CFIND_DATA_DIR = prior;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const run = (args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string) =>
  spawnSync(process.execPath, [cli, ...args], { cwd, env, input, encoding: "utf8" });

test("T1: a subfolder gives the git root; a folder without git is its own project", () => {
  const s = scratch();
  try {
    assert.equal(projectRoot(join(s.project, "src", "deep")), s.project);
    const loose = join(s.home, "loose");
    mkdirSync(loose);
    assert.equal(projectRoot(loose), loose);
  } finally {
    s.done();
  }
});

test("T2: items get rising ids, the same words are not added twice, and status changes stick", () => {
  const s = scratch();
  try {
    const a = addItem(s.project, "question", "Commit and open PRs?"),
      b = addItem(s.project, "question", "  commit and open prs  "),
      g = addItem(s.project, "goal", "Search under 100 ms");
    assert.equal(a.added, true);
    assert.equal(b.added, false);
    assert.equal(b.item.id, a.item.id);
    assert.equal(g.item.id, a.item.id + 1);
    setItem(s.project, a.item.id, { status: "answered", answer: "yes, both" });
    assert.match(listText(readList(s.project)), /#1 {2}Commit and open PRs\?\n {7}Answer: yes, both/);
    setItem(s.project, a.item.id, { status: "done" });
    // A done question can be asked again as a new item.
    assert.equal(addItem(s.project, "question", "Commit and open PRs?").added, true);
    setItem(s.project, g.item.id, "drop");
    assert.deepEqual(readList(s.project).items.map((i) => i.id), [1, 3]);
    assert.throws(() => setItem(s.project, 99, { status: "done" }), /No item #99/);
    assert.equal(allLists().length, 1);
  } finally {
    s.done();
  }
});

test("T3: eight agents adding at the same moment lose no item", async () => {
  const s = scratch();
  try {
    const mod = new URL("../dist/todo.js", import.meta.url).href,
      script = (n: number) =>
        `import { addItem } from ${JSON.stringify(mod)};` +
        `for (let i = 0; i < 20; i++) addItem(${JSON.stringify(s.project)}, "goal", "agent ${n} item " + i);`;
    await Promise.all(
      Array.from({ length: 8 }, (_, n) =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", script(n)], { env: s.env, stdio: "inherit" });
          child.on("error", reject);
          child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
        }),
      ),
    );
    const items = readList(s.project).items;
    assert.equal(items.length, 160);
    assert.equal(new Set(items.map((i) => i.id)).size, 160);
    assert.deepEqual(readdirSync(todoDir()).filter((n) => !n.endsWith(".json")), [], "no lock or temp file is left");
  } finally {
    s.done();
  }
});

test("T4: a lock left by a writer that died does not block the list", () => {
  const s = scratch();
  try {
    addItem(s.project, "goal", "first");
    const [file] = readdirSync(todoDir());
    const lock = join(todoDir(), file + ".lock");
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    assert.equal(addItem(s.project, "goal", "second").item.id, 2);
  } finally {
    s.done();
  }
});

test("T5: the CLI adds, asks, answers and closes; the hook gives the open items to a new chat", () => {
  const s = scratch();
  try {
    const sub = join(s.project, "src");
    let r = run(["todo", "add", "Ship", "the", "list"], sub, s.env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /added #1/);
    r = run(["ask", "Commit all of this?"], sub, { ...s.env, CLAUDE_CODE_SESSION_ID: "sid-1", CODEX_THREAD_ID: "" });
    assert.match(r.stdout, /waiting for your answer[\s\S]*#2 in cfind todo/);
    assert.deepEqual(readList(s.project).items[1]!.chat, { source: "claude", sid: "sid-1" });
    r = run(["ask", "commit all of this"], s.project, s.env);
    assert.match(r.stdout, /#2 in cfind todo/, "the same question keeps its number");
    // More questions than one `cfind ask` per turn: they go on the list as questions.
    assert.match(run(["todo", "ask", "Which region?"], s.project, s.env).stdout, /added #3/);
    assert.equal(readList(s.project).items[2]!.kind, "question");
    run(["todo", "drop", "3"], s.project, s.env);

    r = run(["todo", "--hook"], s.home, s.env, JSON.stringify({ cwd: sub, hook_event_name: "SessionStart" }));
    assert.equal(r.status, 0);
    const context = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(context.hookEventName, "SessionStart");
    assert.match(context.additionalContext, /Questions:\n {2}#2 {2}Commit all of this\?\nGoals:\n {2}#1 {2}Ship the list/);

    assert.match(run(["todo", "answer", "2", "yes"], s.project, s.env).stdout, /#2 answered/);
    assert.match(run(["todo", "done", "#1"], s.project, s.env).stdout, /#1 done/);
    assert.equal(run(["todo", "done", "7"], s.project, s.env).status, 1);
    assert.equal(run(["todo", "frob"], s.project, s.env).status, 1);
    assert.match(run(["todo"], s.project, s.env).stdout, /#2 {2}Commit all of this\?\n {7}Answer: yes/);

    run(["todo", "done", "2"], s.project, s.env);
    r = run(["todo", "--hook"], s.home, s.env, JSON.stringify({ cwd: s.project }));
    assert.equal(r.stdout, "", "nothing open: the hook adds nothing");
    r = run(["todo", "--hook"], s.home, s.env, "not json");
    assert.equal(r.status, 0, "bad input never fails the session start");
  } finally {
    s.done();
  }
});

test("T6: the dashboard lists, ticks and answers items, refuses unknown projects, and streams changes", async () => {
  const s = scratch();
  const web = createWebServer([]);
  await new Promise<void>((resolve) => web.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(web.server.address() as any).port}`,
    api = (path: string) => `${base}${path}${path.includes("?") ? "&" : "?"}t=${web.token}`,
    post = (body: unknown) =>
      fetch(api("/api/todos"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const events = await fetch(api("/api/events"));
  try {
    addItem(s.project, "question", "Which port?");
    let view = await (await fetch(api("/api/todos"))).json();
    assert.equal(view.projects[0].name, "proj");
    assert.equal(view.projects[0].items[0].text, "Which port?");

    assert.equal((await post({ action: "answer", root: s.project, id: 1, text: "4319" })).status, 200);
    assert.equal((await post({ action: "add", root: s.project, text: "Faster search" })).status, 200);
    assert.equal((await post({ action: "done", root: s.project, id: 1 })).status, 200);
    const item = readList(s.project).items[0]!;
    assert.deepEqual([item.status, item.answer], ["done", "4319"]);

    const refused = await post({ action: "add", root: join(s.home, "elsewhere"), text: "x" });
    assert.equal(refused.status, 500);
    assert.equal(allLists().length, 1, "a request cannot start a list for another path");
    assert.equal((await fetch(`${base}/api/todos`)).status, 403, "no token, no list");

    // An agent writes from its own process; the open stream hears about it.
    const reader = events.body!.getReader(), decoder = new TextDecoder();
    let text = "";
    run(["todo", "add", "From", "an", "agent"], s.project, s.env);
    const end = Date.now() + 3000;
    while (!/event: todos\ndata: .*From an agent/.test(text) && Date.now() < end) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<{ value?: Uint8Array; done: boolean }>((r) => setTimeout(() => r({ done: false }), 200)),
      ]);
      if (done) break;
      if (value) text += decoder.decode(value);
    }
    assert.match(text, /event: todos\ndata: .*From an agent/);
    await reader.cancel();
  } finally {
    web.server.closeAllConnections();
    web.server.close();
    s.done();
  }
});

test("T7: steps belong to one chat: its own list and its resume hook show them, others do not", () => {
  const s = scratch();
  try {
    const a = { source: "claude" as const, sid: "chat-a" }, b = { source: "codex" as const, sid: "chat-b" };
    assert.throws(() => addItem(s.project, "step", "no chat"), /belongs to a chat/);
    addItem(s.project, "goal", "Ship it");
    const one = addItem(s.project, "step", "Write the store", a);
    assert.equal(addItem(s.project, "step", "write the store", a).item.id, one.item.id, "same chat, same step");
    assert.notEqual(addItem(s.project, "step", "Write the store", b).item.id, one.item.id, "another chat, its own step");
    const list = readList(s.project);
    assert.doesNotMatch(listText(list), /Steps for this chat/, "the project list has no steps");
    assert.match(listText(list, "chat-a"), /Goals:\n {2}#1 {2}Ship it\nSteps for this chat:\n {2}#2 {2}Write the store/);
    assert.doesNotMatch(listText(list, "chat-a"), /#3/);

    let r = run(["todo", "step", "Run the tests"], s.project, { ...s.env, CLAUDE_CODE_SESSION_ID: "chat-a" });
    assert.match(r.stdout, /added #4/);
    r = run(["todo", "step", "Orphan"], s.project, { ...s.env, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" });
    assert.equal(r.status, 1);
    r = run(["todo", "--hook"], s.home, s.env, JSON.stringify({ cwd: s.project, session_id: "chat-a", source: "resume" }));
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /Steps for this chat:\n {2}#2 {2}Write the store\n {2}#4 {2}Run the tests/);
    r = run(["todo", "--hook"], s.home, s.env, JSON.stringify({ cwd: s.project, session_id: "new-chat", source: "startup" }));
    assert.doesNotMatch(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /Steps/);
  } finally {
    s.done();
  }
});
