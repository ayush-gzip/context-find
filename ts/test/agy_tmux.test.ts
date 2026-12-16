import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Monitor } from "../src/monitor.ts";
import { capturePane, endChat, resuming, sendKey, sendToPane, stopPane, answerMenu } from "../src/live.ts";
import { T0, agent, makeStore, user } from "./agy_fixture.ts";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const SID = "11111111-aaaa-4bbb-8ccc-000000000001";

// A made-up agy in a scratch tmux server: it runs the cfind hook as agy does (JSON on stdin,
// a child of the agy process), draws a prompt, and records what the keys do. No real agy runs.
function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cfind-agy-tmux-"))),
    socket = `cfind-agy-${process.pid}`,
    prior = process.env.CFIND_TMUX_BIN,
    tmux = (...args: string[]) =>
      execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8", env: { ...process.env, ZDOTDIR: dir } }).trim(),
    cwd = join(dir, "proj"),
    data = join(dir, "data");
  mkdirSync(cwd);
  const store = makeStore([{ id: SID, cwd, steps: [user("hi", T0), agent("ok", T0 + 1)] }], "antigravity-cli", join(dir, "gemini"));
  const loader = new URL("./typescript-loader.mjs", import.meta.url).pathname,
    hook = `${process.execPath} --loader ${loader} ${new URL("../src/agyhook.ts", import.meta.url).pathname} ${data}`;
  writeFileSync(join(dir, "tmux"), `#!/bin/sh\nexec tmux -L ${socket} -f /dev/null "$@"\n`, { mode: 0o700 });
  writeFileSync(
    join(dir, "fake.js"),
    `const fs=require('fs'),cp=require('child_process'),D=process.env.FAKE_DIR,SID=process.env.FAKE_SID;
const log=(x)=>fs.appendFileSync(D+'/log',x+'\\n');
const hook=(event,extra={})=>cp.spawnSync('sh',['-c',process.env.FAKE_HOOK],{input:JSON.stringify({conversationId:SID,hookEventName:event,cwd:D,...extra}),env:process.env});
hook('SessionStart');
let line='',downs=0;
const draw=()=>process.stdout.write('\\x1b[2J\\x1b[HAntigravity\\n> '+line+'\\n');
draw();
process.stdin.setRawMode(true);
process.stdin.on('data',d=>{for(const c of d.toString()){
  if(c==='\\r'){log('sent:'+line);line='';hook('PreInvocation');setTimeout(()=>hook('Stop',{fullyIdle:true}),400);}
  else if(c==='\\x1b'){log('escape');}
  else if(c==='\\x04'){if(!line&&!process.env.FAKE_STUBBORN){if(++downs>=2)process.exit(0);}}
  else if(c==='\\x15'){log('ctrl-u');line='';}
  else if(c>=' ')line+=c;}
  draw();});
`,
  );
  process.env.CFIND_TMUX_BIN = join(dir, "tmux");
  tmux("new-session", "-d", "-s", "Work", "-x", "100", "-y", "30", "/bin/zsh", "-f");
  const pane = tmux("display-message", "-p", "-t", "Work", "#{pane_id}"),
    wait = async (check: () => boolean | Promise<boolean>, what: string) => {
      for (const end = Date.now() + 8000; !(await check()); await new Promise((r) => setTimeout(r, 50)))
        if (Date.now() > end) throw new Error(`timed out: ${what}`);
    },
    log = () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : []),
    monitor = new Monitor({ roots: [{ id: "agy", label: "Antigravity CLI", source: "agy", path: store.conversations }], dataDir: data });
  // Started from the pane's shell, as a person does, under the name agy.
  const start = async (stubborn = false) => {
    const env = `FAKE_DIR=${dir} FAKE_SID=${SID} FAKE_HOOK='${hook}' ANTIGRAVITY_GEMINI_DIR=${store.gemini}${stubborn ? " FAKE_STUBBORN=1" : ""}`;
    tmux("send-keys", "-t", pane, "-l", `${env} bash -c 'exec -a ${dir}/agy node ${dir}/fake.js --conversation ${SID}'`);
    tmux("send-keys", "-t", pane, "Enter");
    await wait(() => monitor.live("agy", SID)?.status === "idle", "live record written by the hook");
    return monitor.live("agy", SID)!;
  };
  return {
    dir, tmux, pane, wait, log, monitor, start,
    close: () => {
      try {
        execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
      } catch {}
      if (prior === undefined) delete process.env.CFIND_TMUX_BIN;
      else process.env.CFIND_TMUX_BIN = prior;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("an agy chat in tmux: the hook records it, and text, stop, keys and exit work against its pane", { skip: !hasTmux && "tmux is not installed" }, async () => {
  delete process.env.TMUX;
  delete process.env.TMUX_PANE;
  const t = scratch();
  try {
    const r = await t.start();
    assert.equal(r.tmux, t.pane);
    assert.equal(r.profile, "agy");
    assert.equal((await resuming("x", SID))?.pid, r.pid);
    await t.monitor.refresh();
    const row = t.monitor.snapshot().sessions.find((s) => s.id === SID)!;
    assert.equal(row.open, true);
    assert.equal(row.tmux, true);
    assert.equal(row.state, "idle");

    assert.match((await capturePane(r)).screen, /Antigravity/);
    await sendToPane(r, "hello there");
    await t.wait(() => t.log().includes("sent:hello there"), "text typed and sent");
    // The hook turns the record busy and then idle again.
    await t.wait(() => t.monitor.live("agy", SID)?.status === "busy", "busy");
    await t.wait(() => t.monitor.live("agy", SID)?.status === "idle", "idle again");

    await stopPane(r);
    assert.deepEqual(t.log().filter((l) => l === "escape" || l === "ctrl-u"), ["escape"]);
    // Claude's keys are not sent to agy.
    await assert.rejects(sendKey(r, "send-now"), /no key that sends at once/);
    await assert.rejects(answerMenu({ ...r, status: "waiting" }, "q", 0, "a"), /terminal view/);
    await sendKey(r, "Down");

    // A draft in the box: Ctrl+D does not exit, so the chat stays and the error says why.
    t.tmux("send-keys", "-t", t.pane, "-l", "draft");
    await assert.rejects(endChat(r, 600), /input box/);
    assert.equal(execFileSync("ps", ["-o", "args=", "-p", String(r.pid)], { encoding: "utf8" }).includes("agy"), true);
    t.tmux("send-keys", "-t", t.pane, "C-u");
    await endChat(r, 4000);
    await t.wait(() => {
      try {
        process.kill(r.pid, 0);
        return false;
      } catch {
        return true;
      }
    }, "process gone");
  } finally {
    t.close();
  }
});
