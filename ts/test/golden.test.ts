/**
 * The Python and TypeScript scanners must agree.
 *
 * store.py is canonical and is what runs on remote machines. store.ts runs
 * locally. If a change lands in one and not the other, a remote row and a
 * local row would disagree about the same conversation. These tests render
 * identical fixtures through both and diff the result.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { header, renderTranscript, searchLocalTranscripts } from "../src/store.ts";
import { relativeTime } from "../src/store.ts";
import { T0, addSteps, agent, createChatDb, hasSqlite, makeStore, sampleChat, system, user } from "./agy_fixture.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const AGENT = join(REPO, "src", "context_find", "store.py");

const CONVO = [
  { type: "summary" },
  { type: "user", cwd: "/w/proj", gitBranch: "main", timestamp: "2026-08-10T10:00:00Z",
    message: { content: "<command-name>/foo</command-name>" } },
  { type: "user", cwd: "/w/proj", gitBranch: "main", timestamp: "2026-08-10T10:01:00Z",
    message: { content: "fix  the\nEBS scan across every single one of the accounts we own" } },
  { type: "assistant", timestamp: "2026-08-10T10:02:00Z", message: { content: [
    { type: "text", text: "Looking now. This sentence exists to force a wrap at narrow widths." },
    { type: "tool_use", name: "Bash", input: { command: "aws ec2 describe-volumes" } }] } },
  { type: "user", cwd: "/w/proj", timestamp: "2026-08-10T10:03:00Z",
    message: { content: [{ type: "tool_result", content: "x".repeat(40) }] } },
];

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "context-find-golden-"));
  const path = join(dir, "a.jsonl");
  writeFileSync(path, CONVO.map((row) => JSON.stringify(row)).join("\n"), "utf8");
  return path;
}

function pythonRender(path: string, width: number, showAll: boolean, ascii: boolean) {
  // Call the pure renderer directly. The --render CLI now guards path
  // containment (see security_and_fixes), which these tmp fixtures would trip.
  const out = execFileSync("python3", ["-c",
    `import json,sys; sys.path.insert(0, ${JSON.stringify(dirname(AGENT))}); import store; ` +
    `print(json.dumps(store.render_transcript(${JSON.stringify(path)}, ${width}, ` +
    `${showAll ? "True" : "False"}, ${ascii ? "True" : "False"})))`,
  ], { encoding: "utf8" });
  return JSON.parse(out) as [string, string][];
}

test("render agrees with store.py across widths and flags", () => {
  const path = fixture();
  for (const width of [40, 60, 100]) {
    for (const showAll of [false, true]) {
      for (const ascii of [false, true]) {
        const expected = pythonRender(path, width, showAll, ascii);
        const actual = renderTranscript(path, width, showAll, ascii);
        assert.deepEqual(actual, expected,
          `render drift at width=${width} showAll=${showAll} ascii=${ascii}`);
      }
    }
  }
});

test("header agrees with store.py", () => {
  const path = fixture();
  const out = execFileSync("python3", ["-c",
    `import json,sys; sys.path.insert(0, ${JSON.stringify(join(REPO, "src", "context_find"))});` +
    `import store; print(json.dumps(store.header(${JSON.stringify(path)})))`,
  ], { encoding: "utf8" });
  assert.deepEqual(header(path), JSON.parse(out));
});

test("a session that starts with a ! command is titled by the command in both", () => {
  const dir = mkdtempSync(join(tmpdir(), "context-find-golden-")),
    path = join(dir, "b.jsonl"),
    user = (content: string) => ({ type: "user", cwd: "/w/proj", gitBranch: "main", message: { content } });
  writeFileSync(path, [
    user("<bash-stdout>stray</bash-stdout><bash-stderr></bash-stderr>"),
    user("<bash-input>aws ec2  delete-volume --volume-id vol-0abc && echo DELETED</bash-input>"),
    user("the real prompt"),
  ].map((row) => JSON.stringify(row)).join("\n"), "utf8");
  const out = execFileSync("python3", ["-c",
    `import json,sys; sys.path.insert(0, ${JSON.stringify(join(REPO, "src", "context_find"))});` +
    `import store; print(json.dumps(store.header(${JSON.stringify(path)})))`,
  ], { encoding: "utf8" });
  assert.deepEqual(header(path), JSON.parse(out));
  assert.equal(header(path)?.[2], "! aws ec2 delete-volume --volume-id vol-0abc && echo DELETED");
});

test("scan agrees with store.py on which files match", () => {
  const path = fixture();
  const root = dirname(path);
  for (const query of ["describe-volumes", "EBS", "no-such-text", ""]) {
    const out = execFileSync("python3", ["-c",
      `import json,sys; sys.path.insert(0, ${JSON.stringify(join(REPO, "src", "context_find"))});` +
      `import store; print(json.dumps([[s.path, s.summary] for s in store.search_local_transcripts(` +
      `${JSON.stringify(query)}, root=${JSON.stringify(root)})]))`,
    ], { encoding: "utf8" });
    assert.deepEqual(searchLocalTranscripts(query, root).map((s) => [s.path, s.summary]), JSON.parse(out),
      `scan drift for query ${JSON.stringify(query)}`);
  }
});

const CODEX_CONVO = [
  { type: "session_meta", timestamp: "2026-08-11T04:09:14Z",
    payload: { session_id: "019fef02-dead-beef", cwd: "/w/proj" } },
  { type: "response_item", timestamp: "2026-08-11T04:09:16Z",
    payload: { type: "message", role: "user",
               content: [{ type: "input_text", text: "# AGENTS.md instructions\nboilerplate" }] } },
  { type: "response_item", timestamp: "2026-08-11T04:09:17Z",
    payload: { type: "message", role: "user",
               content: [{ type: "input_text",
                 text: "kite  login and then check every single account balance we hold" }] } },
  { type: "response_item", timestamp: "2026-08-11T04:09:18Z",
    payload: { type: "message", role: "assistant",
               content: [{ type: "output_text",
                 text: "Opening it now. This line exists to force a wrap at narrow widths." }] } },
  { type: "response_item", timestamp: "2026-08-11T04:09:19Z",
    payload: { type: "function_call", name: "exec_command", arguments: '{"cmd":"pwd"}' } },
  { type: "response_item", timestamp: "2026-08-11T04:09:20Z",
    payload: { type: "reasoning", summary: [] } },
];

function codexFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "context-find-golden-codex-"));
  const path = join(dir, "rollout-x.jsonl");
  writeFileSync(path, CODEX_CONVO.map((row) => JSON.stringify(row)).join("\n"), "utf8");
  return path;
}

test("codex render agrees with store.py across widths and flags", () => {
  const path = codexFixture();
  for (const width of [40, 60, 100]) {
    for (const showAll of [false, true]) {
      for (const ascii of [false, true]) {
        assert.deepEqual(renderTranscript(path, width, showAll, ascii),
          pythonRender(path, width, showAll, ascii),
          `codex render drift at width=${width} showAll=${showAll} ascii=${ascii}`);
      }
    }
  }
});

test("codex header agrees with store.py", () => {
  const path = codexFixture();
  const out = execFileSync("python3", ["-c",
    `import json,sys; sys.path.insert(0, ${JSON.stringify(join(REPO, "src", "context_find"))});` +
    `import store; print(json.dumps(store.header(${JSON.stringify(path)})))`,
  ], { encoding: "utf8" });
  assert.deepEqual(header(path), JSON.parse(out));
});

test("relative times agree with store.py", () => {
  const now = 1_800_000_000;
  const gaps = [0, 1, 45, 120, 7200, 172800, 1209600, 7776000, 40000000];
  const out = execFileSync("python3", ["-c",
    `import json,sys; sys.path.insert(0, ${JSON.stringify(join(REPO, "src", "context_find"))});` +
    `import store; print(json.dumps([store.relative_time(0 if g==0 else ${now}-g, now=${now}) ` +
    `for g in ${JSON.stringify(gaps)}]))`,
  ], { encoding: "utf8" });
  assert.deepEqual(gaps.map((g) => relativeTime(g === 0 ? 0 : now - g, now)), JSON.parse(out));
});

// Antigravity chats: store.py and store.ts read the same protobuf rows.
const PYTHON_DIR = join(REPO, "src", "context_find");

function agyFixture() {
  const dir = mkdtempSync(join(tmpdir(), "context-find-golden-agy-")),
    cwd = join(dir, "proj");
  mkdirSync(cwd);
  const notes = join(cwd, "NOTES.md");
  writeFileSync(notes, "# notes\n");
  const store = makeStore([
    sampleChat(cwd, notes),
    { id: "22222222-aaaa-4bbb-8ccc-000000000002", cwd, steps: [user("unicode  café ☃ question", T0)] },
    { id: "33333333-aaaa-4bbb-8ccc-000000000003", cwd, steps: [system("nothing to say", T0)] },
  ], "antigravity-cli", join(dir, "g"));
  // A chat that is open in agy: its newest rows are only in the write-ahead log.
  const live = createChatDb(join(store.conversations, "44444444-aaaa-4bbb-8ccc-000000000004.db"),
    { id: "x", cwd, steps: [user("live question", T0)] });
  live.exec("PRAGMA journal_mode=WAL");
  live.exec("PRAGMA wal_autocheckpoint=0");
  addSteps(live, [agent("live answer only in the log", T0 + 1000)], 1);
  return { dir, cwd, store, live };
}

/** Runs python code against the fixture store with no other store in reach. */
function pythonAgy(dir: string, gemini: string, code: string) {
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const out = execFileSync("python3", ["-c",
    `import json,sys; sys.path.insert(0, ${JSON.stringify(PYTHON_DIR)}); import store; ${code}`,
  ], { encoding: "utf8", env: { ...process.env, HOME: home, ANTIGRAVITY_GEMINI_DIR: gemini,
    ANTIGRAVITY_APP_DATA_DIR: "", CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" } });
  return JSON.parse(out);
}

test("agy: discovery, header, search and counts agree with store.py", { skip: !hasSqlite && "needs Node 22" }, () => {
  const { dir, store, live } = agyFixture();
  try {
    const roots = { claude: [], codex: [], agy: [store.store] };
    for (const query of ["", "-out=tf.plan", "applying", "café", "only in the log", "Plan: 3 to add", "hidden"]) {
      const expected = pythonAgy(dir, store.gemini,
        `print(json.dumps([[str(s.path), s.cwd, s.branch, s.summary, s.source, s.sid] ` +
        `for s in store.search_local_transcripts(${JSON.stringify(query)})]))`);
      const actual = searchLocalTranscripts(query, undefined, roots)
        .map((s) => [s.path, s.cwd, s.branch, s.summary, s.source, s.sid]);
      assert.deepEqual(actual.sort(), expected.sort(), `agy scan drift for ${JSON.stringify(query)}`);
    }
    assert.ok(searchLocalTranscripts("only in the log", undefined, roots).length === 1);
    const paths = readdirSync(store.conversations).filter((n) => n.endsWith(".db")).map((n) => join(store.conversations, n));
    for (const path of paths) {
      const expected = pythonAgy(dir, store.gemini, `print(json.dumps(store.header(${JSON.stringify(path)})))`);
      assert.deepEqual(header(path), expected, path);
    }
    const counts = pythonAgy(dir, store.gemini, "c = store.conversation_counts(); c.pop('last'); print(json.dumps(c))");
    assert.deepEqual(counts, { claude: 0, codex: 0, agy: 4 });
    assert.equal(pythonAgy(dir, store.gemini, "print(json.dumps(sorted(set(s for _, s in store.transcripts()))))")[0], "agy");
  } finally {
    live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agy: render agrees with store.py across widths and flags, with and without a log", { skip: !hasSqlite && "needs Node 22" }, () => {
  const { dir, store, live } = agyFixture();
  try {
    for (const name of ["11111111-aaaa-4bbb-8ccc-000000000001", "22222222-aaaa-4bbb-8ccc-000000000002",
        "33333333-aaaa-4bbb-8ccc-000000000003", "44444444-aaaa-4bbb-8ccc-000000000004"]) {
      const path = join(store.conversations, name + ".db");
      for (const width of [30, 40, 100]) {
        for (const showAll of [false, true]) {
          for (const ascii of [false, true]) {
            const expected = pythonAgy(dir, store.gemini,
              `print(json.dumps(store.render_transcript(${JSON.stringify(path)}, ${width}, ` +
              `${showAll ? "True" : "False"}, ${ascii ? "True" : "False"})))`);
            assert.deepEqual(renderTranscript(path, width, showAll, ascii), expected,
              `agy render drift ${name} width=${width} showAll=${showAll} ascii=${ascii}`);
          }
        }
      }
    }
    assert.ok(renderTranscript(join(store.conversations, "44444444-aaaa-4bbb-8ccc-000000000004.db"), 80)
      .some(([, text]) => text.includes("live answer only in the log")));
  } finally {
    live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agy: remote --render takes chats from the store and nothing else in it", { skip: !hasSqlite && "needs Node 22" }, () => {
  const { dir, store, live } = agyFixture();
  try {
    const run = (path: string) => spawnSync("python3", [AGENT, "--render", path, "80", "0", "0"], {
      encoding: "utf8", env: { ...process.env, HOME: join(dir, "home"), ANTIGRAVITY_GEMINI_DIR: store.gemini,
        ANTIGRAVITY_APP_DATA_DIR: "", CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" } });
    const before = readdirSync(store.conversations).sort();
    const ok = run(join(store.conversations, "11111111-aaaa-4bbb-8ccc-000000000001.db"));
    assert.equal(ok.status, 0, ok.stderr);
    const log = run(join(store.conversations, "44444444-aaaa-4bbb-8ccc-000000000004.db"));
    assert.equal(log.status, 0, log.stderr);
    assert.ok(log.stdout.includes("live answer only in the log"));
    // Neither the plain file nor the one with a log gets a new file beside it.
    assert.deepEqual(readdirSync(store.conversations).sort(), before);
    assert.ok(JSON.parse(ok.stdout).some(([, text]: string[]) => text.includes("Antigravity")));
    for (const path of [join(store.store, "conversation_summaries.db"), join(store.gemini, "oauth_creds.json")]) {
      const refused = run(path);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /path outside transcript stores/);
    }
  } finally {
    live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
