import assert from "node:assert/strict";
import test from "node:test";
import {
  appendFileSync, chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync,
  truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSearch, MAX_QUEUED_SEARCHES, SearchBusyError } from "../src/searchpool.ts";
import { searchLocalTranscripts, storeRoots } from "../src/store.ts";
import { ChatFeeds } from "../src/chatfeed.ts";
import { createWebServer } from "../src/web.ts";
// The packaged build sits next to store.py, which the ssh call sends; src/ has none.
const built = () => import("../dist/web.js").then((m) => m.createWebServer as typeof createWebServer);

const ENV = ["HOME", "CFIND_DATA_DIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "PATH"] as const;
function sandbox() {
  const home = mkdtempSync(join(tmpdir(), "cfind-speed-")),
    prior = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.HOME = home;
  process.env.CFIND_DATA_DIR = join(home, "metrics");
  process.env.CODEX_HOME = join(home, "codex");
  delete process.env.CLAUDE_CONFIG_DIR;
  const root = join(home, ".claude", "projects", "proj");
  mkdirSync(root, { recursive: true });
  return {
    home, root,
    restore() {
      for (const k of ENV) prior[k] === undefined ? delete process.env[k] : (process.env[k] = prior[k]);
    },
  };
}
const user = (text: string, extra = {}) =>
  JSON.stringify({ type: "user", cwd: "/work/demo", gitBranch: "main", message: { content: text }, ...extra }) + "\n";
const reply = (text: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\n";
const keyOf = (rows: { path: string; summary: string; cwd: string; branch: string; sid: string }[]) =>
  rows.map((r) => [r.path, r.summary, r.cwd, r.branch, r.sid]);

test("worker results equal the direct scan, and --extra-dir / CODEX_HOME roots reach the worker", async () => {
  const sb = sandbox(), pool = new LocalSearch();
  try {
    writeFileSync(join(sb.root, "a.jsonl"), user("alpha topic one") + reply("sure, alpha it is"));
    writeFileSync(join(sb.root, "b.jsonl"), user("beta only"));
    const extra = join(sb.home, "extra");
    mkdirSync(join(extra, "projects", "x"), { recursive: true });
    writeFileSync(join(extra, "projects", "x", "c.jsonl"), user("alpha in extra store"));
    process.env.CLAUDE_CONFIG_DIR = extra;
    const codex = join(sb.home, "codex", "sessions", "2026");
    mkdirSync(codex, { recursive: true });
    writeFileSync(join(codex, "rollout-1-abc.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { cwd: "/c", id: "abc" } }) + "\n" +
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "alpha codex" }] } }) + "\n");
    for (const q of ["alpha", "ALPHA", "beta", "", "nothing-here"]) {
      const direct = searchLocalTranscripts(q, undefined, storeRoots()),
        viaWorker = await pool.search(q);
      assert.deepEqual(keyOf(viaWorker), keyOf(direct), q);
      assert.deepEqual(viaWorker.map((r) => r.mtime), direct.map((r) => r.mtime), q);
    }
    assert.equal((await pool.search("alpha")).length, 3);
  } finally {
    pool.close();
    sb.restore();
  }
});

test("a grown file is parsed from the last complete line; shrink, replace and rewrite re-read", () => {
  const sb = sandbox();
  try {
    const path = join(sb.root, "g.jsonl"),
      pad = "x".repeat(400);
    writeFileSync(path, user("first " + pad) + reply("old marker alpha"));
    const find = (q: string) => searchLocalTranscripts(q, sb.root).length;
    assert.equal(find("old marker"), 1);
    // Same size and time bytes swapped beyond the fingerprint, then appended: the cached prefix is kept.
    const before = readFileSync(path, "utf8");
    writeFileSync(path, before.replace("old marker alpha", "NEW marker alpha"));
    appendFileSync(path, reply("appended zulu"));
    assert.equal(find("appended zulu"), 1, "new bytes are read");
    assert.equal(find("old marker"), 1, "prefix came from the cache, not a re-read");
    assert.equal(find("NEW marker"), 0, "prefix was not parsed again");
    // A last line without a newline counts once it is valid, and is not counted twice after its newline.
    appendFileSync(path, reply("tail yankee").trimEnd());
    assert.equal(find("tail yankee"), 1);
    appendFileSync(path, "\n");
    appendFileSync(path, reply("after tail"));
    assert.equal(find("tail yankee"), 1);
    assert.equal(find("after tail"), 1);
    // A file that shrinks is read from the start.
    truncateSync(path, Buffer.byteLength(user("first " + pad)));
    assert.equal(find("appended zulu"), 0);
    assert.equal(find("old marker"), 0);
    assert.equal(find("first"), 1);
    // A new inode (replace) is read from the start, even when it is larger.
    const other = join(sb.root, "new.tmp");
    writeFileSync(other, user("replaced " + pad) + reply("fresh text ".repeat(80)));
    renameSync(other, path);
    assert.equal(find("first"), 0);
    assert.equal(find("fresh text"), 1);
    // Header follows when the first real prompt only shows up in the appended bytes.
    const late = join(sb.root, "late.jsonl");
    writeFileSync(late, JSON.stringify({ type: "user", cwd: "/w", message: { content: "<command-name>x" } }) + "\n");
    assert.equal(searchLocalTranscripts("", sb.root).find((r) => r.path === late)?.summary, "(no prompt text)");
    appendFileSync(late, user("real prompt later"));
    assert.equal(searchLocalTranscripts("", sb.root).find((r) => r.path === late)?.summary, "real prompt later");
  } finally {
    sb.restore();
  }
});

test("equal in-flight queries share one job, extra distinct queries are refused, abandoned queued ones never start", async () => {
  const sb = sandbox(), pool = new LocalSearch();
  try {
    writeFileSync(join(sb.root, "a.jsonl"), user("alpha"));
    const [a, b] = await Promise.all([pool.search("alpha"), pool.search("alpha")]);
    assert.deepEqual(keyOf(a), keyOf(b));
    assert.equal((pool as any).nextId, 2, "one job ran for two callers");
    const running = pool.search("run-first");
    const queued = Array.from({ length: MAX_QUEUED_SEARCHES }, (_, i) => pool.search("q" + i));
    await assert.rejects(pool.search("one-too-many"), SearchBusyError);
    await Promise.all([running, ...queued]);
    // The first call starts at once, so a second distinct one waits in the queue and can be dropped.
    const first = pool.search("busy-1"),
      ac = new AbortController(),
      dropped = pool.search("busy-2", ac.signal);
    ac.abort();
    await assert.rejects(dropped, { name: "AbortError" });
    await first;
    assert.equal((pool as any).nextId, 2 + 1 + MAX_QUEUED_SEARCHES + 1, "dropped query was never sent to the worker");
    // Aborting one of two sharers keeps the job for the other.
    const ac2 = new AbortController(),
      keep = pool.search("shared"),
      leave = pool.search("shared", ac2.signal);
    ac2.abort();
    await assert.rejects(leave, { name: "AbortError" });
    assert.ok(Array.isArray(await keep));
  } finally {
    pool.close();
    sb.restore();
  }
});

test("scope=local never starts ssh; scope=remote cancels ssh when the client leaves; no scope merges", async () => {
  const sb = sandbox();
  const bin = join(sb.home, "bin");
  mkdirSync(bin);
  const log = join(sb.home, "ssh.log");
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\necho $$ >> "${log}"\nexec sleep 30\n`);
  chmodSync(join(bin, "ssh"), 0o755);
  process.env.PATH = bin + ":" + process.env.PATH;
  writeFileSync(join(sb.root, "a.jsonl"), user("alpha local row"));
  const { server, token } = (await built())(["fakehost"]);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}/api/search?t=${token}&q=alpha`;
    const local = await (await fetch(base + "&scope=local")).json();
    assert.equal(local.sessions.length, 1);
    assert.deepEqual(local.errors, []);
    assert.deepEqual(local.pending, []);
    assert.equal(existsSync(log), false, "no ssh process for scope=local");
    assert.equal((await fetch(base + "&scope=bogus")).status, 400);

    const ac = new AbortController(),
      remote = fetch(base + "&scope=remote", { signal: ac.signal }).catch(() => undefined);
    for (let i = 0; i < 100 && !existsSync(log); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(log), "ssh started for scope=remote");
    const pid = Number(readFileSync(log, "utf8").trim().split("\n")[0]);
    ac.abort();
    await remote;
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      await new Promise((r) => setTimeout(r, 50));
      try { process.kill(pid, 0); } catch { alive = false; }
    }
    assert.equal(alive, false, "ssh child killed after disconnect");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    sb.restore();
  }
});

test("scope=remote returns only remote rows and the host error; no scope waits and merges", async () => {
  const sb = sandbox(), bin = join(sb.home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\ncat >/dev/null\necho "boom" >&2\nexit 1\n`);
  chmodSync(join(bin, "ssh"), 0o755);
  process.env.PATH = bin + ":" + process.env.PATH;
  writeFileSync(join(sb.root, "a.jsonl"), user("alpha local row"));
  const { server, token } = (await built())(["fakehost"]);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}/api/search?t=${token}&q=alpha`;
    const remote = await (await fetch(base + "&scope=remote")).json();
    assert.deepEqual(remote.sessions, []);
    assert.equal(remote.errors[0].host, "fakehost");
    assert.equal("pending" in remote, false);
    const all = await (await fetch(base)).json();
    assert.equal(all.sessions.length, 1);
    assert.equal(all.errors.length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    sb.restore();
  }
});

test("first open of a big chat lets other work run between slices", async () => {
  const sb = sandbox();
  try {
    const path = join(sb.root, "big.jsonl"), line = user("hello " + "y".repeat(2000));
    writeFileSync(path, line.repeat(20000)); // about 40 MB
    const feeds = new ChatFeeds(10);
    let ticks = 0, longest = 0, last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      longest = Math.max(longest, now - last);
      last = now;
      ticks++;
    }, 1);
    await feeds.prime(path);
    clearInterval(timer);
    assert.ok(ticks > 5, `timers ran during the load (${ticks})`);
    assert.ok(longest < 500, `no long stall (${longest} ms)`);
    const view = feeds.view(path);
    assert.ok(view.messages.length > 0);
    assert.equal(view.messages.length + view.omitted, 20000);
  } finally {
    sb.restore();
  }
});
