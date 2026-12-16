import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";

import { agyRoots, openAgy, readSteps } from "../src/agy.ts";
import { ConversationReader, readConversation } from "../src/conversation.ts";
import { Monitor, dashboardProfiles } from "../src/monitor.ts";
import { denied, resetLinks } from "../src/paths.ts";
import { validateRemoteSessions } from "../src/remote.ts";
import {
  conversationCounts, detectSource, header, renderTranscript, searchLocalTranscripts,
  storeRoots, transcripts,
} from "../src/store.ts";
import { T0, addSteps, agent, checkpoint, createChatDb, makeStore, sampleChat, tool, user, v, m, s,
  type Chat } from "./agy_fixture.ts";

const PNG = "iVBORw0KGgo=";

function withEnv(env: Record<string, string | undefined>, body: () => void | Promise<void>) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const put = (values: Record<string, string | undefined>) => {
    for (const [k, x] of Object.entries(values)) {
      if (x === undefined) delete process.env[k];
      else process.env[k] = x;
    }
  };
  put(env);
  const done = () => put(saved);
  try {
    const r = body();
    if (r instanceof Promise) return r.finally(done);
    done();
  } catch (e) {
    done();
    throw e;
  }
}

function scratch(): { dir: string; notes: string; cwd: string } {
  const dir = mkdtempSync(join(tmpdir(), "cfind-agy-test-")),
    cwd = join(dir, "proj");
  mkdirSync(cwd);
  const notes = join(cwd, "NOTES.md");
  writeFileSync(notes, "# notes\n");
  return { dir, notes, cwd };
}

test("stores: CLI and app stores count only with conversations/*.db, and the env can add one", () => {
  const { dir, cwd } = scratch();
  try {
    const cli = makeStore([sampleChat(cwd, join(cwd, "NOTES.md"))], "antigravity-cli", join(dir, "g"));
    makeStore([sampleChat(cwd, join(cwd, "NOTES.md"), "22222222-aaaa-4bbb-8ccc-000000000002")], "antigravity", cli.gemini);
    makeStore([], "empty-store", cli.gemini);
    mkdirSync(join(cli.gemini, "custom", "conversations"), { recursive: true });
    withEnv({ ANTIGRAVITY_GEMINI_DIR: cli.gemini, ANTIGRAVITY_APP_DATA_DIR: undefined }, () => {
      assert.deepEqual(agyRoots(), [join(cli.gemini, "antigravity-cli"), join(cli.gemini, "antigravity")]);
      assert.deepEqual(storeRoots().agy, agyRoots());
      assert.equal(conversationCounts()["agy"], 2);
      assert.ok(transcripts().filter(([, source]) => source === "agy").length === 2);
    });
    makeStore([sampleChat(cwd, join(cwd, "NOTES.md"), "33333333-aaaa-4bbb-8ccc-000000000003")], "custom", cli.gemini);
    withEnv({ ANTIGRAVITY_GEMINI_DIR: cli.gemini, ANTIGRAVITY_APP_DATA_DIR: "custom" }, () => {
      assert.equal(agyRoots().length, 3);
      assert.equal(agyRoots().at(-1), join(cli.gemini, "custom"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("profiles: the CLI is agy and the app is agy-app", () => {
  const { dir, cwd, notes } = scratch();
  try {
    const store = makeStore([sampleChat(cwd, notes)], "antigravity-cli", join(dir, "g"));
    makeStore([sampleChat(cwd, notes, "22222222-aaaa-4bbb-8ccc-000000000002")], "antigravity", store.gemini);
    withEnv({ ANTIGRAVITY_GEMINI_DIR: store.gemini, ANTIGRAVITY_APP_DATA_DIR: undefined }, () => {
      const profiles = dashboardProfiles().filter((p) => p.source === "agy");
      assert.deepEqual(profiles.map((p) => [p.id, p.label]),
        [["agy", "Antigravity CLI"], ["agy-app", "Antigravity"]]);
      assert.ok(profiles[0]!.path.endsWith("antigravity-cli/conversations"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("search and header read user text, agent text and command lines only", () => {
  const { dir, cwd, notes } = scratch();
  try {
    const store = makeStore([sampleChat(cwd, notes)], "antigravity-cli", join(dir, "g")),
      roots = { claude: [], codex: [], agy: [store.store] },
      path = join(store.conversations, "11111111-aaaa-4bbb-8ccc-000000000001.db");
    assert.equal(detectSource(path), "agy");
    assert.deepEqual(header(path), [cwd, "-", "deploy the staging stack to eu west 1", "11111111-aaaa-4bbb-8ccc-000000000001"]);
    const find = (q: string) => searchLocalTranscripts(q, undefined, roots);
    const hit = find("-out=tf.plan");
    assert.equal(hit.length, 1);
    assert.equal(hit[0]!.source, "agy");
    assert.equal(hit[0]!.cwd, cwd);
    assert.equal(hit[0]!.sid, "11111111-aaaa-4bbb-8ccc-000000000001");
    assert.equal(hit[0]!.summary, "terraform plan -out=tf.plan");
    assert.equal(find("applying")[0]?.summary, "Plan is ready, applying.");
    assert.equal(find("EU WEST 1").length, 1);
    // Tool output, thinking, system text and the cfind ask text of a result are not searched.
    for (const q of ["Plan: 3 to add", "hidden", "injected system", "file body"]) assert.equal(find(q).length, 0, q);
    assert.equal(find("").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plain render names the agent Antigravity and hides system steps", () => {
  const { dir, cwd, notes } = scratch();
  try {
    const store = makeStore([sampleChat(cwd, notes)], "antigravity-cli", join(dir, "g")),
      path = join(store.conversations, "11111111-aaaa-4bbb-8ccc-000000000001.db"),
      lines = renderTranscript(path, 80, false, true);
    const text = lines.map(([, t]) => t).join("\n");
    assert.match(text, /^-- You -+/m);
    assert.match(text, /^-- Antigravity -+/m);
    assert.match(text, /\* run_command {2}terraform plan -out=tf\.plan/);
    assert.doesNotMatch(text, /injected system|hidden/);
    assert.ok(renderTranscript(path, 80, true, true).some(([, t]) => t === "   · step 101"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reader: messages, tools with output, images, ask card, title and links", () => {
  resetLinks();
  const { dir, cwd, notes } = scratch();
  try {
    const store = makeStore([sampleChat(cwd, notes)], "antigravity-cli", join(dir, "g"));
    let view!: ReturnType<typeof readConversation>;
    // Links point only into the home folder or the macOS temp folders, and CI runs on Linux.
    withEnv({ HOME: dir }, () => {
      view = readConversation(join(store.conversations, "11111111-aaaa-4bbb-8ccc-000000000001.db"));
    });
    const rows = view.messages;
    assert.equal(rows[0]!.role, "user");
    assert.equal(rows[0]!.text, "deploy the  staging stack to eu west 1");
    assert.deepEqual(rows[0]!.images, [`data:image/png;base64,${PNG}`]);
    assert.equal(rows[0]!.time, T0);
    assert.equal(rows[1]!.role, "assistant");
    assert.equal(rows[1]!.text, "I will check the plan first.");
    const plan = rows[2]!;
    assert.equal(plan.role, "tool");
    assert.equal(plan.tool!.name, "run_command");
    assert.equal(plan.text, "terraform plan -out=tf.plan");
    assert.equal(plan.tool!.output, "Plan: 3 to add");
    assert.match(plan.tool!.input, /"CommandLine": "terraform {3}plan/);
    assert.equal(rows[3]!.text, notes);
    // A file the agent wrote links to it, with the chat's folder known.
    assert.equal(rows[4]!.tool!.name, "write_to_file");
    assert.deepEqual(rows[4]!.links?.map((l) => l.path), [notes]);
    assert.equal(rows[3]!.links, undefined);
    assert.equal(rows[5]!.tool!.error, true);
    assert.equal(rows[5]!.tool!.output, "tool failed");
    const ask = rows[6]!;
    assert.equal(ask.question, true);
    assert.equal(ask.role, "assistant");
    assert.equal(ask.text, "Apply the plan now?");
    assert.deepEqual([rows[7]!.role, rows[7]!.text], ["note", "Title: Staging deploy"]);
    assert.equal(rows[8]!.text, "Plan is ready, applying.");
    assert.equal(rows[9]!.tool!.name, "run_command");
    assert.equal(rows[9]!.tool!.output, "total 0");
    assert.equal(rows.length, 10);
    assert.ok(!JSON.stringify(rows).includes("hidden"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reader: at most four images per message and a step waiting for approval shows a note", () => {
  const { dir, cwd } = scratch();
  try {
    const pics = Array.from({ length: 6 }, () => ({ mime: "image/png", data: PNG })),
      store = makeStore([{
        id: "44444444-aaaa-4bbb-8ccc-000000000004", cwd,
        steps: [
          user("look at these", T0, [...pics, { mime: "text/html", data: PNG }]),
          tool("run_command", { CommandLine: "rm -rf build" }, "", T0 + 1000, { status: 9, pending: true }),
        ],
      }], "antigravity-cli", join(dir, "g")),
      rows = readConversation(join(store.conversations, "44444444-aaaa-4bbb-8ccc-000000000004.db")).messages;
    assert.equal(rows[0]!.images!.length, 4);
    assert.equal(rows[1]!.tool!.output, undefined);
    assert.equal(rows[2]!.text, "Waiting for your approval");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live chat: a writer with a write-ahead log is read from a copy, nothing is created beside it", async () => {
  const { dir, cwd } = scratch();
  const file = join(dir, "55555555-aaaa-4bbb-8ccc-000000000005.db");
  const db = createChatDb(file, { id: "x", cwd, steps: [user("first question", T0)] });
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA wal_autocheckpoint=0");
  try {
    // These rows exist only in the log: the main file has not been checkpointed.
    addSteps(db, [agent("answer from the log", T0 + 1000), tool("run_command", { CommandLine: "ls" }, "", T0 + 2000, { status: 2 })], 1);
    const before = readdirSync(dir).sort();
    assert.ok(before.includes("55555555-aaaa-4bbb-8ccc-000000000005.db-wal"));

    const reader = new ConversationReader(file);
    await reader.load();
    assert.deepEqual(reader.view().messages.map((x) => x.text), ["first question", "answer from the log", "ls"]);
    assert.equal(reader.view().messages[2]!.tool!.output, undefined);
    assert.equal(header(file)![2], "first question");
    assert.deepEqual(readdirSync(dir).sort(), before);

    // Nothing changed: no work, no messages.
    assert.deepEqual(reader.update(), { messages: [], omitted: 0 });

    // The running step finishes and a new reply arrives: both come back, the old ones do not.
    await new Promise((r) => setTimeout(r, 15));
    addSteps(db, [tool("run_command", { CommandLine: "ls" }, "a.txt", T0 + 2000), agent("done", T0 + 3000)], 2);
    const update = reader.update();
    assert.notEqual(update, "reset");
    if (update === "reset") return;
    assert.deepEqual(update.messages.map((x) => [x.text, x.tool?.output]), [["ls", "a.txt"], ["done", undefined]]);
    assert.equal(reader.view().messages.length, 4);
    assert.deepEqual(readdirSync(dir).sort(), before);

    // A copy of the log read with no chat open leaves the folder alone as well.
    const steps = (() => {
      const h = openAgy(file);
      try {
        return readSteps(h).length;
      } finally {
        h.close();
      }
    })();
    assert.equal(steps, 4);
    assert.deepEqual(readdirSync(dir).sort(), before);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a chat without a log is opened immutable and gets no -shm or -wal", () => {
  const { dir, cwd } = scratch();
  try {
    const file = join(dir, "66666666-aaaa-4bbb-8ccc-000000000006.db");
    createChatDb(file, { id: "x", cwd, steps: [user("hello", T0)] }).close();
    const before = readdirSync(dir).sort();
    assert.equal(readConversation(file).messages.length, 1);
    assert.deepEqual(readdirSync(dir).sort(), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("monitor: title, model, tokens, state, parent and times of Antigravity chats", async () => {
  const { dir, cwd, notes } = scratch();
  try {
    const running: Chat = {
      id: "77777777-aaaa-4bbb-8ccc-000000000007", cwd,
      steps: [user("only a prompt", T0), agent("working", T0 + 1000)],
      gens: [{ model: "gemini-raw", input: 10, output: 1 }],
      summary: { status: "CASCADE_RUN_STATUS_RUNNING" },
    };
    const waiting: Chat = {
      id: "88888888-aaaa-4bbb-8ccc-000000000008", cwd,
      steps: [user("approve me", T0), tool("run_command", { CommandLine: "rm x" }, "", T0 + 1, { status: 9, pending: true })],
      summary: { title: "", status: "CASCADE_RUN_STATUS_RUNNING" },
    };
    const bare: Chat = {
      id: "99999999-aaaa-4bbb-8ccc-000000000009", cwd,
      steps: [user("no summary prompt", T0), checkpoint("From checkpoint", T0 + 1)],
    };
    const store = makeStore([sampleChat(cwd, notes), running, waiting, bare], "antigravity-cli", join(dir, "g"));
    const options = {
      roots: [{ id: "agy", label: "Antigravity CLI", source: "agy" as const, path: store.conversations }],
      dataDir: join(dir, "data"),
    };
    const monitor = new Monitor(options);
    await monitor.refresh();
    let snapshot = monitor.snapshot();
    const byId = (id: string) => snapshot.sessions.find((x) => x.id.startsWith(id))!;

    const main = byId("11111111");
    assert.equal(main.source, "agy");
    assert.equal(main.profile, "agy");
    // `cfind title` wins over the summary title, which wins over checkpoint and prompt.
    assert.equal(main.title, "Staging deploy");
    assert.equal(main.model, "gemini-raw");
    assert.deepEqual(main.tokens, { input: 300, output: 30, cached: 5, created: 2, reasoning: 0 });
    assert.equal(main.usageAvailable, true);
    assert.equal(main.state, "idle");
    assert.equal(main.parent, "parent-chat");
    assert.equal(main.cwd, cwd);
    assert.equal(main.startedAt, 1_790_000_000_000);
    assert.equal(main.lastActive, T0 + 9000);
    assert.equal(main.ask, "Apply the plan now?");
    assert.equal(byId("77777777").state, "running");
    assert.equal(byId("77777777").title, "only a prompt");
    assert.equal(byId("88888888").state, "waiting");
    assert.equal(byId("99999999").title, "From checkpoint");
    assert.equal(byId("99999999").state, "idle");
    assert.equal(byId("99999999").usageAvailable, false);
    assert.equal(snapshot.profiles[0]!.sessions, 4);

    // A summary title is used when no `cfind title` was run.
    const plain = mkdtempSync(join(dir, "p-"));
    const store2 = makeStore([{ ...running, id: "aaaaaaaa-aaaa-4bbb-8ccc-00000000000a",
      summary: { title: "Summary wins", status: "CASCADE_RUN_STATUS_IDLE" } }], "antigravity-cli", plain);
    const other = new Monitor({ roots: [{ ...options.roots[0]!, path: store2.conversations }], dataDir: join(dir, "data2") });
    await other.refresh();
    assert.equal(other.snapshot().sessions[0]!.title, "Summary wins");
    assert.equal(other.snapshot().sessions[0]!.state, "idle");

    // New requests add only their own tokens; a restart with the saved cache does not count them twice.
    const file = join(store.conversations, "77777777-aaaa-4bbb-8ccc-000000000007.db");
    const writer = new DatabaseSync(file);
    await new Promise((r) => setTimeout(r, 15));
    addSteps(writer, [agent("more", T0 + 2000)], 2, [{ model: "gemini-raw", input: 5, output: 2, cacheRead: 1 }], 1);
    writer.close();
    await monitor.refresh();
    snapshot = monitor.snapshot();
    assert.deepEqual(byId("77777777").tokens, { input: 15, output: 3, cached: 1, created: 0, reasoning: 0 });
    monitor.stop();
    const restarted = new Monitor(options);
    await restarted.refresh();
    snapshot = restarted.snapshot();
    assert.deepEqual(byId("77777777").tokens, { input: 15, output: 3, cached: 1, created: 0, reasoning: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remote rows accept source agy and still default unknown sources to claude", () => {
  const row = { path: "/p.db", cwd: "/w", branch: "-", summary: "s", mtime: 1, sid: "x" };
  const out = validateRemoteSessions([{ ...row, source: "agy" }, { ...row, source: "other" }, row], "box");
  assert.deepEqual(out.map((x) => x.source), ["agy", "claude", "claude"]);
});

test("links: Antigravity sign-in, hub and daemon files are never linked or read", () => {
  const g = (...p: string[]) => join(homedir(), ".gemini", ...p);
  for (const path of [
    g("antigravity-cli", "oauth_creds.json"), g("oauth2.json"), g("antigravity", "google_credentials.json"),
    g("antigravity-cli", "token.json"), g("antigravity", "access_token"), g("antigravity", "hub_state.json"),
    g("accounts.json"), g("accounts_v2.json"), g("installation_id"), g("antigravity", "installation_id"),
    g("antigravity", "daemon", "state.json"), g("antigravity-cli", "daemon", "sock", "x"),
  ]) assert.equal(denied(path), true, path);
  for (const path of [g("antigravity", "brain", "plan.md"), g("GEMINI.md"), g("antigravity-cli", "conversations", "x.db")])
    assert.equal(denied(path), false, path);
});

test("protobuf bytes that end early do not throw", () => {
  const { dir, cwd } = scratch();
  try {
    const file = join(dir, "bb.db");
    const db = createChatDb(file, { id: "x", cwd, steps: [] });
    const cut = Buffer.concat([v(1, 14), v(4, 3), m(19, s(2, "whole")), Buffer.from([0x2a, 0x7f, 0x01])]);
    db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (0, 14, 3, ?)").run(cut);
    db.close();
    assert.equal(readConversation(file).messages[0]!.text, "whole");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
