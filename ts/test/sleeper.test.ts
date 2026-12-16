import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { draftOf, endChat, paneSpots, procStart, reopen, startOf, typeInShell } from "../src/live.ts";
import { IDLE_MS, Sleeper, transcriptFacts, type SleeperDeps } from "../src/sleeper.ts";
import type { LiveRecord, ObservedSession } from "../src/monitor.ts";

const rule = "─".repeat(30);

test("draftOf reads Claude's input box, and nothing when no box is on screen", () => {
  assert.equal(draftOf(`reply\n${rule}\n❯ \n${rule}\n  ? for shortcuts`), "");
  // Claude 2.1.321 draws a no-break space after the prompt sign.
  assert.equal(draftOf(`${rule}\n❯\u00a0\n${rule}\n  ~ · Fable 5.2`), "");
  assert.equal(draftOf(`${rule}\n❯\u00a0draft\n${rule}`), "draft");
  assert.equal(draftOf(`reply\n${rule}\n❯ half a thought\n${rule}\n  ⏵⏵ auto mode on`), "half a thought");
  assert.equal(draftOf(`${rule}\n❯ line one\n  line two\n${rule}`), "line one\n  line two");
  // Older Claude: a rounded box.
  assert.equal(draftOf(`╭${rule}╮\n│ > draft │\n╰${rule}╯`), "draft");
  // A menu instead of the box, and a quoted line in a reply, are not a box.
  assert.equal(draftOf("Do you want to proceed?\n❯ 1. Yes\n  2. No"), undefined);
  assert.equal(draftOf("> quoted text in a reply"), undefined);
  // Claude 2.1.328+ suggests the next message, dim, in an empty box. Not a draft.
  assert.equal(draftOf(`${rule}\n\x1b[39m❯\u00a0\x1b[2mlet's do #12 next\x1b[0m\n${rule}`), "");
  assert.equal(draftOf(`${rule}\n\x1b[39m❯\u00a0\x1b[2ma suggestion\n  on two lines\x1b[0m\n${rule}`), "");
  // Typed text stays a draft, also in colour or with a dim completion after it.
  assert.equal(draftOf(`\x1b[2m${rule}\x1b[0m\n\x1b[39m❯\u00a0\x1b[36m/review\x1b[0m this\n${rule}`), "/review this");
  assert.equal(draftOf(`${rule}\n❯\u00a0fix th\x1b[2me bug\x1b[0m\n${rule}`), "fix the bug");
});

test("transcriptFacts finds mode, model and pending timers", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfind-facts-")),
    file = join(dir, "t.jsonl"),
    now = Date.parse("2026-11-10T10:00:00Z"),
    tool = (name: string, input: object, at = "2026-11-10T09:00:00Z", extra = {}) =>
      JSON.stringify({
        type: "assistant",
        timestamp: at,
        ...extra,
        message: { model: "claude-opus-5-5", content: [{ type: "tool_use", name, input }] },
      }),
    write = (...lines: string[]) => writeFileSync(file, lines.join("\n") + "\n");
  try {
    write(
      JSON.stringify({ type: "user", permissionMode: "plan", message: { content: 'say "permissionMode":"auto"' } }),
      JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [] } }),
      JSON.stringify({ type: "assistant", isSidechain: true, message: { model: "claude-haiku-5-5", content: [] } }),
      JSON.stringify({ type: "assistant", message: { model: "<synthetic>", content: [] } }),
    );
    assert.deepEqual(transcriptFacts(file, now), { mode: "plan", model: "claude-sonnet-5-5", timers: false });
    // A wakeup that has not fired yet, then one that was stopped.
    write(tool("ScheduleWakeup", { delaySeconds: 3600 }));
    assert.equal(transcriptFacts(file, now).timers, true);
    write(tool("ScheduleWakeup", { delaySeconds: 3600 }), tool("ScheduleWakeup", { stop: true }));
    assert.equal(transcriptFacts(file, now).timers, false);
    // A wakeup that fired long ago and was not renewed.
    write(tool("ScheduleWakeup", { delaySeconds: 60 }, "2026-11-09T09:00:00Z"));
    assert.equal(transcriptFacts(file, now).timers, false);
    write(tool("CronCreate", { cron: "*/5 * * * *" }));
    assert.equal(transcriptFacts(file, now).timers, true);
    write(tool("CronCreate", { cron: "*/5 * * * *" }), tool("CronDelete", { id: "x" }));
    assert.equal(transcriptFacts(file, now).timers, false);
    // A helper agent's cron lives in the same process, but its lines are not the chat's.
    write(tool("CronCreate", {}, undefined, { isSidechain: true }));
    assert.equal(transcriptFacts(file, now).timers, false);
    assert.deepEqual(transcriptFacts(join(dir, "missing.jsonl"), now), {
      mode: undefined,
      model: undefined,
      timers: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A daemon view of N terminal chats, with fake process actions. */
function world(n: number) {
  const dir = mkdtempSync(join(tmpdir(), "cfind-sleep-")),
    t0 = Date.parse("2026-11-10T10:00:00Z");
  let now = t0;
  const sessions: ObservedSession[] = [],
    live: LiveRecord[] = [],
    ended: string[] = [],
    typed: string[][] = [],
    started: { cwd: string; words: string[]; session?: string }[] = [],
    held = new Map<string, number>(),
    watched = new Set<string>(),
    onScreen = new Set<string>(),
    fail = new Set<string>(),
    agents: any[] = [],
    slept: string[] = [],
    reopened: any[] = [],
    restart = { boot: t0 - 30 * 24 * 3600_000, tmux: t0 - 24 * 3600_000 as number | undefined };
  let shellReady = true;
  for (let i = 0; i < n; i++) {
    const id = `00000000-0000-4000-8000-00000000000${i}`;
    sessions.push({
      id,
      profile: "p",
      source: "claude",
      path: join(dir, `${id}.jsonl`),
      cwd: `/work/${i}`,
      title: "",
      model: "",
      parent: null,
      // Chat 0 is the oldest.
      updatedAt: t0 - (n - i) * 60 * 60_000,
      startedAt: 0,
      state: "idle",
      tokens: {} as any,
      usageAvailable: false,
    });
    live.push({
      profile: "p",
      sessionId: id,
      pid: 1000 + i,
      procStart: "start",
      tmux: `%${i}`,
      status: "idle",
      updatedAt: 0,
      kind: "interactive",
    });
  }
  const resumingSids = new Set<string>();
  const deps: SleeperDeps = {
    sessions: () => sessions,
    live: () => live,
    held: (_p, sid) => held.get(sid) ?? 0,
    watched: (path) => watched.has(path),
    spots: async () =>
      new Map(
        live
          .filter((r) => r.tmux)
          .map((r) => [
            r.tmux,
            {
              pane: r.tmux,
              panePid: 500,
              onScreen: onScreen.has(r.sessionId),
              inMode: false,
              // Chats 0-3 share a window of Work; the rest share one of Work-2.
              session: Number(r.tmux.slice(1)) < 4 ? "Work" : "Work-2",
              window: 1,
              paneIndex: Number(r.tmux.slice(1)) % 4,
              layout: Number(r.tmux.slice(1)) < 4 ? "work-layout" : "work2-layout",
            },
          ]),
      ),
    end: async (r) => {
      if (fail.has(r.sessionId)) throw new Error("Claude did not stop");
      ended.push(r.sessionId);
      live.splice(live.indexOf(r), 1);
    },
    startOf: async () => "shell-start",
    typeInShell: async (_pane, _pid, _start, words) => {
      if (!shellReady) return false;
      typed.push(words);
      return true;
    },
    start: (cwd, words, session) => void started.push({ cwd, words, session }),
    words: (_p, sid, mode, model) => ["claude", "--resume", sid, ...(mode ? [mode] : []), ...(model ? [model] : [])],
    agents: () => agents,
    sleepAgent: (id) => void slept.push(id),
    bootTime: async () => restart.boot,
    tmuxStart: async () => restart.tmux,
    reopen: async (groups) => void reopened.push(...groups),
    resuming: async (_p, sid) => resumingSids.has(sid),
    now: () => now,
  };
  const file = join(dir, "sessions.json");
  return {
    dir,
    file,
    deps,
    sessions,
    live,
    ended,
    typed,
    started,
    held,
    watched,
    onScreen,
    fail,
    agents,
    slept,
    reopened,
    restart,
    id: (i: number) => sessions[i]!.id,
    later: (ms: number) => void (now += ms),
    drop: (i: number) => void live.splice(live.findIndex((r) => r.sessionId === sessions[i]!.id), 1),
    shellReady: (v: boolean) => void (shellReady = v),
    resumingSids,
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("idle chats beyond the 5 most recent sleep; busy, waiting and shell chats do not count", async () => {
  const w = world(9);
  try {
    w.live[8]!.status = "busy";
    w.live[7]!.status = "waiting";
    w.live[6]!.status = "shell";
    const s = new Sleeper(w.deps, w.file);
    await s.tick();
    // 6 idle chats: 0-5. The 5 most recent (1-5) stay; 0 sleeps.
    assert.deepEqual(w.ended, [w.id(0)]);
    assert.equal(s.row("p", w.id(0))?.state, "asleep");
    assert.equal(s.row("p", w.id(0))?.tmuxSession, "Work");
    assert.equal(s.row("p", w.id(0))?.shellPid, 500);
    assert.deepEqual(s.view().chats.map((c) => c.sid), [w.id(0)]);
    const saved = JSON.parse(readFileSync(w.file, "utf8"));
    assert.equal(saved.rows.find((r: any) => r.sid === w.id(0)).state, "asleep");
  } finally {
    w.close();
  }
});

test("cfind's own print-mode agents are not terminal chats, though Claude records them as interactive", async () => {
  const w = world(7);
  try {
    // The oldest: without the check it would get SIGTERM and show as failed.
    Object.assign(w.live[0]!, { tmux: "", entrypoint: "sdk-cli" });
    const s = new Sleeper(w.deps, w.file);
    await s.tick();
    // 6 terminal chats: 1-6. The 5 most recent stay; 1 sleeps.
    assert.deepEqual(w.ended, [w.id(1)]);
    assert.equal(s.row("p", w.id(0)), undefined);
  } finally {
    w.close();
  }
});

test("a chat stays awake while used in the last 10 min, held, on screen, open in cfind, or helped", async () => {
  const w = world(11);
  try {
    w.sessions[0]!.updatedAt = Date.parse("2026-11-10T10:00:00Z") - IDLE_MS + 60_000;
    w.held.set(w.id(1), 1);
    w.onScreen.add(w.id(2));
    w.watched.add(w.sessions[3]!.path);
    // A helper agent of chat 4 wrote 1 min ago.
    w.sessions.push({ ...w.sessions[4]!, id: "agent-x", parent: w.id(4), updatedAt: Date.parse("2026-11-10T09:59:00Z") });
    const s = new Sleeper(w.deps, w.file);
    await s.tick();
    // Kept: 0-4 for their reasons, then 6-10 as the 5 most recent. Only 5 sleeps.
    assert.deepEqual(w.ended, [w.id(5)]);
  } finally {
    w.close();
  }
});

test("dashboard agents share the 5 most recent, and the switch stops all sleeping", async () => {
  const w = world(5);
  try {
    w.agents.push({ id: "a-new", updatedAt: Date.parse("2026-11-10T09:30:00Z") });
    w.agents.push({ id: "a-old", updatedAt: Date.parse("2026-11-01T09:00:00Z") });
    const off = new Sleeper(w.deps, w.file);
    off.setOn(false);
    await off.tick();
    assert.deepEqual([w.ended, w.slept], [[], []]);
    const s = new Sleeper(w.deps, w.file);
    assert.equal(s.on, false);
    s.setOn(true);
    await s.tick();
    // 7 chats: the agent of 09:30 and terminal chats 1-4 are the 5 most recent.
    assert.deepEqual(w.ended, [w.id(0)]);
    assert.deepEqual(w.slept, ["a-old"]);
  } finally {
    w.close();
  }
});

test("a chat with a pending wakeup, or that fails to close, stays awake and is tried later", async () => {
  const w = world(7);
  try {
    writeFileSync(
      w.sessions[0]!.path,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-10T09:55:00Z",
        message: { content: [{ type: "tool_use", name: "ScheduleWakeup", input: { delaySeconds: 1800 } }] },
      }) + "\n",
    );
    w.fail.add(w.id(1));
    const s = new Sleeper(w.deps, w.file);
    await s.tick();
    assert.deepEqual(w.ended, []);
    assert.equal(s.row("p", w.id(1))?.state, "awake");
    assert.equal(s.row("p", w.id(1))?.error, "Claude did not stop");
    assert.equal(s.row("p", w.id(1))?.failures, 1);
    // Backoff: not tried again on the next check.
    w.later(60_000);
    await s.tick();
    assert.deepEqual(w.ended, []);
    w.fail.clear();
    w.later(2 * IDLE_MS);
    await s.tick();
    assert.deepEqual(w.ended, [w.id(1)]);
  } finally {
    w.close();
  }
});

test("wake types the resume command into the old shell, or opens a window in the old tmux session", async () => {
  const w = world(7);
  try {
    writeFileSync(
      w.sessions[0]!.path,
      JSON.stringify({ type: "user", permissionMode: "auto" }) +
        "\n" +
        JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", content: [] } }) +
        "\n",
    );
    const s = new Sleeper(w.deps, w.file);
    await s.tick();
    assert.deepEqual(w.ended, [w.id(1), w.id(0)]);
    await assert.rejects(s.wake("p", w.id(5)), /not asleep/);
    await s.wake("p", w.id(0));
    assert.deepEqual(w.typed, [["claude", "--resume", w.id(0), "auto", "claude-opus-5-5"]]);
    assert.equal(s.row("p", w.id(0))?.state, "waking");
    // A second wake while it starts does nothing.
    await s.wake("p", w.id(0));
    assert.equal(w.typed.length, 1);
    // The shell is busy or gone: a new window in the same tmux session.
    w.shellReady(false);
    await s.wake("p", w.id(1));
    assert.deepEqual(w.started, [{ cwd: "/work/1", words: ["claude", "--resume", w.id(1)], session: "Work" }]);
    // Claude records the session again: awake. The other never starts: asleep with an error.
    w.live.push({ ...w.live[0]!, sessionId: w.id(0), pid: 2000, tmux: "%0" });
    w.later(31_000);
    await s.tick();
    assert.equal(s.row("p", w.id(0))?.state, "awake");
    assert.equal(s.row("p", w.id(0))?.pid, 2000);
    assert.equal(s.row("p", w.id(1))?.state, "asleep");
    assert.match(s.row("p", w.id(1))?.error ?? "", /did not start/);
  } finally {
    w.close();
  }
});

test("a chat stopped at a startup question stays waking, and Wake does not start it twice", async () => {
  const w = world(7);
  try {
    const s = new Sleeper(w.deps, w.file);
    await s.tick();
    w.shellReady(false);
    await s.wake("p", w.id(0));
    assert.equal(w.started.length, 1);
    // Claude waits at a question (for example a new MCP server) and records nothing.
    w.resumingSids.add(w.id(0));
    w.later(31_000);
    await s.tick();
    assert.equal(s.row("p", w.id(0))?.state, "waking");
    assert.equal(s.row("p", w.id(0))?.error, undefined);
    // Asleep again (an older daemon timed it out), its process still starts: no second copy.
    w.resumingSids.delete(w.id(0));
    w.later(31_000);
    await s.tick();
    assert.equal(s.row("p", w.id(0))?.state, "asleep");
    w.resumingSids.add(w.id(0));
    await s.wake("p", w.id(0));
    assert.equal(s.row("p", w.id(0))?.state, "waking");
    assert.equal(w.started.length, 1);
    assert.equal(w.typed.length, 0);
  } finally {
    w.close();
  }
});

test("a chat that ends some other way is closed, and a restart keeps the asleep ones", async () => {
  const w = world(6);
  try {
    const s = new Sleeper(w.deps, w.file);
    await s.tick();
    assert.equal(s.row("p", w.id(0))?.state, "asleep");
    // You typed /exit in chat 5.
    w.drop(5);
    await s.tick();
    assert.equal(s.row("p", w.id(5))?.state, "closed");
    assert.deepEqual(s.view().chats.map((c) => c.sid), [w.id(0)]);
    // The daemon stopped while one was closing, another was starting.
    const saved = JSON.parse(readFileSync(w.file, "utf8"));
    saved.rows.find((r: any) => r.sid === w.id(1)).state = "sleeping";
    saved.rows.find((r: any) => r.sid === w.id(0)).state = "waking";
    writeFileSync(w.file, JSON.stringify(saved));
    w.drop(1);
    const again = new Sleeper(w.deps, w.file);
    assert.equal(again.row("p", w.id(0))?.state, "asleep");
    await again.tick();
    assert.equal(again.row("p", w.id(1))?.state, "asleep");
    // Closed rows go after a week, asleep ones after 30 days.
    w.later(8 * 24 * 3600_000);
    await again.tick();
    assert.equal(again.row("p", w.id(5)), undefined);
    assert.equal(again.row("p", w.id(0))?.state, "asleep");
  } finally {
    w.close();
  }
});

test("a message that arrives while a chat closes wakes it right after", async () => {
  const w = world(6),
    end = w.deps.end;
  try {
    w.deps.end = async (r) => {
      // The message comes in while /exit runs.
      w.held.set(r.sessionId, 1);
      await end(r);
    };
    const s = new Sleeper(w.deps, w.file);
    await s.tick();
    assert.deepEqual(w.ended, [w.id(0)]);
    assert.equal(s.row("p", w.id(0))?.state, "waking");
    assert.equal(w.typed.length, 1);
  } finally {
    w.close();
  }
});

test("a Mac restart marks the open chats lost; Reopen starts the 5 most recent in their old places", async () => {
  const w = world(8);
  try {
    const s = new Sleeper(w.deps, w.file);
    s.setOn(false);
    await s.tick();
    // The Mac restarts: every process is gone, and no tmux server runs yet.
    w.live.splice(0);
    w.later(5 * 60_000);
    w.restart.boot = Date.parse("2026-11-10T10:02:00Z");
    w.restart.tmux = undefined;
    await s.tick();
    assert.equal(s.view().lost, 8);
    assert.ok([...Array(8).keys()].every((i) => s.row("p", w.id(i))?.state === "asleep"));
    assert.equal(s.row("p", w.id(0))?.shellPid, undefined);
    s.setOn(true);
    assert.equal(await s.reopenLost(), 5);
    // Chats 3-7 are the 5 most recent. 4-7 go back into one Work-2 window, 3 into Work.
    assert.deepEqual(
      w.reopened.map((g) => [g.session, g.layout, g.chats.map((c: any) => c.words[2])]),
      [
        ["Work-2", "work2-layout", [w.id(4), w.id(5), w.id(6), w.id(7)]],
        ["Work", "work-layout", [w.id(3)]],
      ],
    );
    assert.deepEqual(
      [...Array(8).keys()].map((i) => s.row("p", w.id(i))?.state),
      ["asleep", "asleep", "asleep", "waking", "waking", "waking", "waking", "waking"],
    );
    assert.equal(s.view().lost, 0);
  } finally {
    w.close();
  }
});

test("a tmux server restart loses chats too; a closed pane does not; Not now keeps them asleep", async () => {
  const w = world(3);
  try {
    const s = new Sleeper(w.deps, w.file);
    s.setOn(false);
    await s.tick();
    // You close chat 0's pane: the server still runs from before.
    w.drop(0);
    w.later(60_000);
    await s.tick();
    assert.equal(s.row("p", w.id(0))?.state, "closed");
    // The tmux server restarts: chats 1 and 2 are lost.
    w.drop(1);
    w.drop(2);
    w.later(60_000);
    w.restart.tmux = Date.parse("2026-11-10T10:01:30Z");
    await s.tick();
    assert.deepEqual([s.row("p", w.id(1))?.lost, s.row("p", w.id(2))?.lost], [true, true]);
    s.dismissLost();
    assert.equal(s.view().lost, 0);
    assert.equal(s.row("p", w.id(1))?.state, "asleep");
    assert.equal(await s.reopenLost(), 0);
  } finally {
    w.close();
  }
});

test("with sleep off, Reopen starts every chat that a restart closed", async () => {
  const w = world(7);
  try {
    const s = new Sleeper(w.deps, w.file);
    s.setOn(false);
    await s.tick();
    w.live.splice(0);
    w.later(60_000);
    w.restart.boot = Date.parse("2026-11-10T10:00:30Z");
    await s.tick();
    assert.equal(await s.reopenLost(), 7);
  } finally {
    w.close();
  }
});

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

/** A scratch tmux server whose panes run zsh -f, and a fake Claude that draws an
 *  input box, exits on /exit, and logs how it started. */
function scratchTmux() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cfind-sleep-tmux-"))),
    socket = `cfind-sleep-${process.pid}`,
    prior = process.env.CFIND_TMUX_BIN,
    fake = join(dir, "claude"),
    tmux = (...args: string[]) =>
      execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8", env: { ...process.env, ZDOTDIR: dir } }).trim();
  writeFileSync(join(dir, "tmux"), `#!/bin/sh\nexec tmux -L ${socket} -f /dev/null "$@"\n`, { mode: 0o700 });
  writeFileSync(
    fake,
    `#!/usr/bin/env node
const fs=require('fs'),dir=${JSON.stringify(dir)},ignore=process.env.FAKE_IGNORE||'',hint=process.env.FAKE_HINT?'\\x1b[2m'+process.env.FAKE_HINT+'\\x1b[0m':'';
fs.writeFileSync(dir+'/pid',String(process.pid));
fs.appendFileSync(dir+'/argv',JSON.stringify(process.argv.slice(2))+'\\n');
if(ignore==='all')process.on('SIGTERM',()=>{});
let line='';
const draw=()=>process.stdout.write('\\x1b[2J\\x1b[HClaude\\n'+'─'.repeat(30)+'\\n❯ '+(line||hint)+'\\n'+'─'.repeat(30)+'\\n  ? for shortcuts\\n');
draw();
process.stdin.setRawMode(true);
process.stdin.on('data',d=>{for(const c of d.toString()){if(c==='\\r'){if(line==='/exit'&&!ignore)process.exit(0);line='';}else if(c==='\\x15')line='';else if(c==='\\x7f')line=line.slice(0,-1);else if(c>=' ')line+=c;}draw();});
`,
    { mode: 0o700 },
  );
  process.env.CFIND_TMUX_BIN = join(dir, "tmux");
  tmux("new-session", "-d", "-s", "Work", "-x", "100", "-y", "30", "/bin/zsh", "-f");
  const pane = tmux("display-message", "-p", "-t", "Work", "#{pane_id}"),
    shellPid = Number(tmux("display-message", "-p", "-t", pane, "#{pane_pid}")),
    wait = async (check: () => boolean, what: string) => {
      for (const end = Date.now() + 5000; !check(); await new Promise((r) => setTimeout(r, 50)))
        if (Date.now() > end) throw new Error(`timed out: ${what}`);
    },
    alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
  /** Starts the fake Claude from the pane's shell and returns its live record. */
  const startClaude = async (env = "") => {
    rmSync(join(dir, "pid"), { force: true });
    tmux("send-keys", "-t", pane, "-l", `${env} ${fake} --first`.trim());
    tmux("send-keys", "-t", pane, "Enter");
    await wait(() => existsSync(join(dir, "pid")), "fake Claude started");
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    await wait(() => tmux("capture-pane", "-p", "-t", pane).includes("❯"), "input box drawn");
    return {
      profile: "p",
      sessionId: "00000000-0000-4000-8000-000000000001",
      pid,
      procStart: procStart(pid),
      tmux: pane,
      status: "idle",
      updatedAt: 0,
    } satisfies LiveRecord;
  };
  const close = () => {
    spawnSync("tmux", ["-L", socket, "kill-server"]);
    rmSync(join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid!()}`, socket), { force: true });
    if (prior === undefined) delete process.env.CFIND_TMUX_BIN;
    else process.env.CFIND_TMUX_BIN = prior;
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, fake, tmux, pane, shellPid, startClaude, wait, alive, close };
}

test(
  "on a real tmux pane: /exit closes Claude, the shell stays, and the resume command is typed into it",
  { skip: !hasTmux && "tmux is not installed" },
  async () => {
    const t = scratchTmux();
    try {
      const r = await t.startClaude(),
        spots = await paneSpots();
      assert.equal(spots.get(t.pane)?.panePid, t.shellPid);
      assert.equal(spots.get(t.pane)?.session, "Work");
      // Detached: not on screen.
      assert.equal(spots.get(t.pane)?.onScreen, false);
      // Busy and draft: refused, Claude still runs, the draft is not touched.
      await assert.rejects(endChat({ ...r, status: "busy" }), /not idle/);
      t.tmux("send-keys", "-t", t.pane, "-l", "my draft");
      await t.wait(() => t.tmux("capture-pane", "-p", "-t", t.pane).includes("❯ my draft"), "draft drawn");
      await assert.rejects(endChat(r), /Text waits/);
      assert.ok(t.alive(r.pid));
      for (let i = 0; i < 8; i++) t.tmux("send-keys", "-t", t.pane, "BSpace");
      await t.wait(() => !t.tmux("capture-pane", "-p", "-t", t.pane).includes("my draft"), "draft cleared");
      // A reused pid is never signalled.
      await assert.rejects(endChat({ ...r, procStart: "Mon Jan  1 00:00:00 2001" }), /Could not confirm/);
      await endChat(r);
      assert.equal(t.alive(r.pid), false);
      assert.equal(t.alive(t.shellPid), true);
      // The resume command goes into the waiting shell.
      const start = await startOf(t.shellPid),
        words = [t.fake, "--resume", r.sessionId, "--permission-mode", "auto", "--model", "it's"];
      rmSync(join(t.dir, "pid"), { force: true });
      assert.equal(await typeInShell(t.pane, t.shellPid, start, words), true);
      await t.wait(() => existsSync(join(t.dir, "pid")), "resumed");
      const argv = readFileSync(join(t.dir, "argv"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.deepEqual(argv.at(-1), words.slice(1));
      // Claude now runs in the shell: no second command is typed.
      assert.equal(await typeInShell(t.pane, t.shellPid, start, words), false);
      // A different shell process (pane restarted) is not typed into.
      assert.equal(await typeInShell(t.pane, t.shellPid, "Mon Jan  1 00:00:00 2001", words), false);
    } finally {
      t.close();
    }
  },
);

test(
  "on a real tmux pane: a chat that shows a suggested message closes",
  { skip: !hasTmux && "tmux is not installed" },
  async () => {
    const t = scratchTmux();
    try {
      const r = await t.startClaude("FAKE_HINT=suggestion");
      await t.wait(() => t.tmux("capture-pane", "-p", "-t", t.pane).includes("❯ suggestion"), "suggestion drawn");
      await endChat(r);
      assert.equal(t.alive(r.pid), false);
    } finally {
      t.close();
    }
  },
);

test(
  "on a real tmux pane: a chat that does not take /exit is left running with an empty box",
  { skip: !hasTmux && "tmux is not installed" },
  async () => {
    const t = scratchTmux();
    try {
      const r = await t.startClaude("FAKE_IGNORE=exit");
      await assert.rejects(endChat(r, 500), /did not close/);
      assert.ok(t.alive(r.pid));
      await t.wait(() => draftOf(t.tmux("capture-pane", "-p", "-t", t.pane)) === "", "box cleared");
      process.kill(r.pid, "SIGKILL");
    } finally {
      t.close();
    }
  },
);

test("outside tmux: SIGTERM ends Claude, and one that ignores it is left running", async () => {
  const { spawn } = await import("node:child_process"),
    run = (code: string) => {
      const child = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
      return new Promise<LiveRecord>((resolve) =>
        setTimeout(
          () =>
            resolve({
              profile: "p",
              sessionId: "s",
              pid: child.pid!,
              procStart: procStart(child.pid!),
              tmux: "",
              status: "idle",
              updatedAt: 0,
            }),
          300,
        ),
      );
    },
    alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
  const plain = await run("setInterval(()=>{},1000)");
  await endChat(plain, 3000);
  assert.equal(alive(plain.pid), false);
  const stubborn = await run("process.on('SIGTERM',()=>{});setInterval(()=>{},1000)");
  await assert.rejects(endChat(stubborn, 300), /did not stop/);
  assert.ok(alive(stubborn.pid));
  process.kill(stubborn.pid, "SIGKILL");
});

test(
  "on a real tmux server: reopen rebuilds sessions and windows, and each pane keeps a shell after Claude ends",
  { skip: !hasTmux && "tmux is not installed" },
  async () => {
    const t = scratchTmux();
    try {
      await reopen([
        { session: "Work", chats: [{ cwd: t.dir, words: [t.fake, "--resume", "a"] }, { cwd: t.dir, words: [t.fake, "--resume", "it's b"] }] },
        { session: "Gone", layout: "not a layout", chats: [{ cwd: t.dir, words: [t.fake, "--resume", "c"] }] },
      ]);
      const argv = () =>
        existsSync(join(t.dir, "argv"))
          ? readFileSync(join(t.dir, "argv"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
          : [];
      await t.wait(() => argv().length === 3, "three chats started");
      assert.deepEqual(
        argv().map((a: string[]) => a[1]).sort(),
        ["a", "c", "it's b"],
      );
      // Work existed: a new window with 2 panes. Gone was made again with 1.
      assert.deepEqual(
        t.tmux("list-windows", "-a", "-F", "#{session_name} #{window_panes}").split("\n").sort(),
        ["Gone 1", "Work 1", "Work 2"],
      );
      // Claude ends: the pane stays, with the same shell process.
      const pane = t.tmux("list-panes", "-t", "Gone", "-F", "#{pane_id} #{pane_pid}").split(" ");
      await t.wait(() => t.tmux("capture-pane", "-p", "-t", pane[0]!).includes("❯"), "box drawn");
      t.tmux("send-keys", "-t", pane[0]!, "-l", "/exit");
      t.tmux("send-keys", "-t", pane[0]!, "Enter");
      await t.wait(() => {
        const children = execFileSync("ps", ["-A", "-o", "ppid="], { encoding: "utf8" })
          .split("\n")
          .filter((l) => Number(l) === Number(pane[1]));
        return children.length === 0;
      }, "Claude ended");
      assert.equal(t.tmux("list-panes", "-t", "Gone", "-F", "#{pane_id} #{pane_pid}"), pane.join(" "));
      assert.ok(t.alive(Number(pane[1])));
    } finally {
      t.close();
    }
  },
);
