import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Monitor } from "../src/monitor.ts";

// A fake helper. It reads thread statuses from state.json on every request and
// sends the lines appended to events.jsonl as notifications.
const STUB = `#!/usr/bin/env node
const fs=require('node:fs'),readline=require('node:readline'),path=require('node:path');
const dir=path.dirname(process.argv[1]);
const send=o=>console.log(JSON.stringify(o));
const state=()=>JSON.parse(fs.readFileSync(path.join(dir,'state.json'),'utf8'));
let seen=0;
setInterval(()=>{
 let lines=[];try{lines=fs.readFileSync(path.join(dir,'events.jsonl'),'utf8').split('\\n').filter(Boolean)}catch{}
 for(;seen<lines.length;seen++)send(JSON.parse(lines[seen]));
},30);
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='thread/loaded/list')send({id:m.id,result:{data:Object.keys(state()),nextCursor:null}});
 if(m.method==='thread/read'){
  const status=state()[m.params.threadId];
  if(!status)send({id:m.id,error:{message:'no thread'}});
  else send({id:m.id,result:{thread:{id:m.params.threadId,status}}});
 }
});`;

function fixture(threads: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), "cfind-loaded-")),
    root = join(home, "codex"),
    binary = join(home, "codex-stub");
  mkdirSync(root);
  writeFileSync(binary, STUB, { mode: 0o700 });
  const setState = (t: Record<string, unknown>) =>
    writeFileSync(join(home, "state.json"), JSON.stringify(t));
  setState(threads);
  for (const id of ["a", "b", "c", "d", "e"])
    writeFileSync(
      join(root, `rollout-${id}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id: `thread-${id}`, cwd: "/p" } }) + "\n",
    );
  const roots = [{ id: "codex", label: "Codex", source: "codex" as const, path: root }];
  const prior = { bin: process.env.CFIND_CODEX_BIN, sock: process.env.CFIND_CODEX_SOCKET };
  process.env.CFIND_CODEX_BIN = binary;
  delete process.env.CFIND_CODEX_SOCKET;
  const restore = () => {
    for (const [k, v] of [["CFIND_CODEX_BIN", prior.bin], ["CFIND_CODEX_SOCKET", prior.sock]] as const)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
  };
  return { home, setState, restore, options: { roots, dataDir: join(home, "data") } };
}
const until = async (check: () => boolean) => {
  const end = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const view = (m: Monitor, id: string) => {
  const s = m.snapshot().sessions.find((s) => s.id === `thread-${id}`)!;
  return { open: !!s.open, state: s.state };
};

test("loaded Codex threads are open, with the state of their status", async () => {
  const f = fixture({
    "thread-a": { type: "active", activeFlags: [] },
    "thread-b": { type: "active", activeFlags: ["waitingOnApproval"] },
    "thread-c": { type: "idle" },
    "thread-d": { type: "systemError" },
    "ghost-no-file": { type: "idle" },
  });
  const monitor = new Monitor({ ...f.options, loadedEvery: 50 });
  try {
    await monitor.refresh();
    monitor.start();
    await until(() => view(monitor, "c").open);
    assert.deepEqual(view(monitor, "a"), { open: true, state: "running" });
    assert.deepEqual(view(monitor, "b"), { open: true, state: "waiting" });
    assert.deepEqual(view(monitor, "c"), { open: true, state: "idle" });
    assert.deepEqual(view(monitor, "d"), { open: true, state: "unknown" });
    assert.equal(view(monitor, "e").open, false);
    assert.equal(monitor.snapshot().sessions.length, 5);
  } finally {
    monitor.stop();
    f.restore();
  }
});

test("a thread the helper unloads leaves the board", async () => {
  const f = fixture({ "thread-a": { type: "idle" }, "thread-b": { type: "idle" } });
  const monitor = new Monitor({ ...f.options, loadedEvery: 50 });
  try {
    await monitor.refresh();
    monitor.start();
    await until(() => view(monitor, "a").open && view(monitor, "b").open);
    f.setState({ "thread-b": { type: "idle" } });
    await until(() => !view(monitor, "a").open);
    assert.equal(view(monitor, "b").open, true);
  } finally {
    monitor.stop();
    f.restore();
  }
});

test("status and close notifications update the board without a poll", async () => {
  const f = fixture({ "thread-a": { type: "idle" } });
  // The poll is slow here, so only the notifications can explain a change.
  const monitor = new Monitor({ ...f.options, loadedEvery: 600000 });
  const event = (o: unknown) => appendFileSync(join(f.home, "events.jsonl"), JSON.stringify(o) + "\n");
  try {
    await monitor.refresh();
    let pushed = 0;
    monitor.subscribe(() => pushed++);
    monitor.start();
    await until(() => view(monitor, "a").open);
    event({ method: "thread/status/changed", params: { threadId: "thread-a", status: { type: "active", activeFlags: [] } } });
    await until(() => view(monitor, "a").state === "running");
    event({ method: "thread/status/changed", params: { threadId: "thread-a", status: { type: "active", activeFlags: ["waitingOnUserInput"] } } });
    await until(() => view(monitor, "a").state === "waiting");
    event({ method: "thread/started", params: { thread: { id: "thread-b", status: { type: "idle" } } } });
    await until(() => view(monitor, "b").open);
    event({ method: "thread/closed", params: { threadId: "thread-a" } });
    await until(() => !view(monitor, "a").open);
    event({ method: "thread/status/changed", params: { threadId: "thread-b", status: { type: "notLoaded" } } });
    await until(() => !view(monitor, "b").open);
    await until(() => pushed > 0);
  } finally {
    monitor.stop();
    f.restore();
  }
});

test("no helper running is quiet", async () => {
  const f = fixture({ "thread-a": { type: "idle" } });
  delete process.env.CFIND_CODEX_BIN;
  process.env.CFIND_CODEX_SOCKET = join(f.home, "missing.sock");
  const monitor = new Monitor({ ...f.options, loadedEvery: 30 });
  try {
    await monitor.refresh();
    monitor.start();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(view(monitor, "a").open, false);
    assert.deepEqual(monitor.snapshot().errors, []);
  } finally {
    monitor.stop();
    f.restore();
  }
});
