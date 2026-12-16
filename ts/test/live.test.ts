import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  answerMenu,
  capturePane,
  codexHolder,
  procStart,
  queueCodex,
  sendKey,
  sendToPane,
  takeOver,
  typeText,
} from "../src/live.ts";

const dir = mkdtempSync(join(tmpdir(), "cfind-live-")),
  log = join(dir, "tmux.log"),
  tmux = join(dir, "tmux");
writeFileSync(
  tmux,
  `#!/bin/sh
echo "$@" >> "$FAKE_TMUX_LOG"
[ "$1" = paste-buffer ] && [ -n "$FAKE_TMUX_SLOW" ] && sleep "$FAKE_TMUX_SLOW"
case "$1" in
  display-message) case "$*" in *window_panes*) echo "3 1 1" ;; *) echo "$FAKE_PANE_PID" ;; esac ;;
  load-buffer) cat >> "$FAKE_TMUX_LOG"; echo >> "$FAKE_TMUX_LOG" ;;
  capture-pane) if [ -n "$FAKE_SCREEN" ]; then printf '%s\n' "$FAKE_SCREEN"; else printf ' Select model\n \\033]52;c;eA==\\007> 1. Opus\n   2. Sonnet\n\n'; fi ;;
esac
`,
);
chmodSync(tmux, 0o755);
process.env["CFIND_TMUX_BIN"] = tmux;
process.env["FAKE_TMUX_LOG"] = log;
test.after(() => rmSync(dir, { recursive: true, force: true }));

const record = (over = {}) => ({
  profile: "claude",
  sessionId: "s1",
  pid: process.pid,
  procStart: procStart(process.pid),
  tmux: "%7",
  status: "idle",
  updatedAt: 0,
  ...over,
});
const calls = () => {
  try {
    return readFileSync(log, "utf8");
  } catch {
    return "";
  }
};

test("send pastes into the pane that runs the process, then presses Enter", async () => {
  writeFileSync(log, "");
  process.env["FAKE_PANE_PID"] = String(process.ppid);
  await sendToPane(record(), "fix it\n\x1b[201~now");
  const lines = calls().split("\n");
  assert.equal(lines[0], "display-message -p -t %7 #{pane_pid}");
  assert.match(lines[1]!, /^load-buffer -b cfind-[0-9a-f]{8} -$/);
  assert.equal(lines[2], "fix it");
  assert.equal(lines[3], "[201~now");
  assert.match(calls(), /paste-buffer -d -p -r -b cfind-[0-9a-f]{8} -t %7/);
  assert.match(calls(), /send-keys -t %7 Enter\n$/);
});

test("a slow tmux does not stop the daemon: other work runs while the text is typed", async () => {
  writeFileSync(log, "");
  process.env["FAKE_PANE_PID"] = String(process.ppid);
  process.env["FAKE_TMUX_SLOW"] = "1";
  try {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 50),
      started = Date.now();
    await sendToPane(record(), "slow one");
    clearInterval(timer);
    assert.ok(Date.now() - started >= 1000, "the fake tmux waited");
    assert.ok(ticks >= 10, `timers ran during the send (${ticks})`);
    assert.match(calls(), /send-keys -t %7 Enter/);
  } finally {
    delete process.env["FAKE_TMUX_SLOW"];
  }
});

test("send works while busy, but not into a menu or a different process", async () => {
  process.env["FAKE_PANE_PID"] = String(process.ppid);
  writeFileSync(log, "");
  await sendToPane(record({ status: "busy" }), "steer");
  assert.match(calls(), /send-keys -t %7 Enter/);
  writeFileSync(log, "");
  await sendToPane(record({ status: "shell" }), "after the scans");
  assert.match(calls(), /send-keys -t %7 Enter/);
  for (const [over, error] of [
    [{ status: "waiting" }, /waiting for an answer/],
    [{ procStart: "Mon Jan 1 00:00:00 2001" }, /Could not confirm/],
    [{ tmux: "" }, /not in tmux/],
  ] as const) {
    writeFileSync(log, "");
    await assert.rejects(sendToPane(record(over), "x"), error);
    assert.equal(calls(), "");
  }
  writeFileSync(log, "");
  process.env["FAKE_PANE_PID"] = "999999";
  await assert.rejects(sendToPane(record(), "x"), /no longer runs/);
  assert.doesNotMatch(calls(), /load-buffer|send-keys/);
});

test("a menu that opens during the paste stops the Enter", async () => {
  process.env["FAKE_PANE_PID"] = String(process.ppid);
  writeFileSync(log, "");
  let reads = 0;
  await assert.rejects(
    sendToPane(record(), "x", () =>
      record({ status: ++reads > 1 ? "waiting" : "busy" }),
    ),
    /in its input box but was not sent/,
  );
  assert.match(calls(), /paste-buffer/);
  assert.doesNotMatch(calls(), /send-keys/);
});

test("the menu screen and its keys work while the session waits", async () => {
  process.env["FAKE_PANE_PID"] = String(process.ppid);
  writeFileSync(log, "");
  const waiting = record({ status: "waiting" });
  assert.deepEqual(await capturePane(waiting), {
    screen: "Select model\n ]52;c;eA==> 1. Opus\n   2. Sonnet",
    split: true,
    zoomed: true,
  });
  assert.match(calls(), /capture-pane -p -t %7\n/);
  await sendKey(waiting, "Down");
  await sendKey(waiting, "2");
  await sendKey(waiting, "s");
  assert.deepEqual(calls().match(/send-keys .*/g), [
    "send-keys -t %7 Down",
    "send-keys -t %7 2",
    "send-keys -t %7 s",
  ]);
  for (const key of ["C-c", "S", "ab", "0", "Enter Enter", "rm -rf ~"])
    await assert.rejects(sendKey(waiting, key), /Unknown key/);
  for (const [over, error] of [
    [{ procStart: "Mon Jan 1 00:00:00 2001" }, /Could not confirm/],
    [{ tmux: "" }, /not in tmux/],
  ] as const) {
    writeFileSync(log, "");
    await assert.rejects(sendKey(record(over), "Enter"), error);
    await assert.rejects(capturePane(record(over)), error);
    assert.equal(calls(), "");
  }
  process.env["FAKE_PANE_PID"] = "999999";
  writeFileSync(log, "");
  await assert.rejects(sendKey(waiting, "Enter"), /no longer runs/);
  await assert.rejects(capturePane(waiting), /no longer runs/);
  assert.doesNotMatch(calls(), /capture-pane|send-keys/);
});

test("the terminal view types any character as text and edits with named keys", async () => {
  process.env["FAKE_PANE_PID"] = String(process.ppid);
  writeFileSync(log, "");
  const r = record({ status: "waiting" });
  await typeText(r, "Hello, World! 0 a; #{pane_id} $HOME \\; é→");
  await typeText(r, "a\x1b[2J\x7fb\n");
  for (const key of ["BSpace", "DC", "Home", "End"]) await sendKey(r, key);
  const lines = calls().split("\n");
  assert.match(lines[1]!, /^load-buffer -b cfind-[0-9a-f]{8} -$/);
  assert.equal(lines[2], "Hello, World! 0 a; #{pane_id} $HOME \\; é→");
  assert.match(lines[3]!, /^paste-buffer -d -r -b cfind-[0-9a-f]{8} -t %7$/);
  assert.equal(lines[6], "a[2Jb");
  assert.deepEqual(calls().match(/send-keys .*/g), [
    "send-keys -t %7 BSpace",
    "send-keys -t %7 DC",
    "send-keys -t %7 Home",
    "send-keys -t %7 End",
  ]);
  for (const text of ["", "\x1b\n", "x".repeat(1001)])
    await assert.rejects(typeText(r, text), /up to 1000/);
  writeFileSync(log, "");
  await assert.rejects(typeText(record({ procStart: "Mon Jan 1 00:00:00 2001" }), "a"), /Could not confirm/);
  assert.equal(calls(), "");
});

test("take over stops only a verified process outside tmux", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const exited = new Promise((r) => child.once("exit", r));
  await new Promise((r) => setTimeout(r, 200));
  const r = record({ pid: child.pid!, procStart: procStart(child.pid!) });
  try {
    await assert.rejects(takeOver(r), /in tmux/);
    await assert.rejects(
      takeOver({ ...r, tmux: "", procStart: "Mon Jan 1 00:00:00 2001" }),
      /Could not confirm/,
    );
    process.kill(child.pid!, 0);
    await takeOver({ ...r, tmux: "" });
    assert.equal(await exited, null);
  } finally {
    child.kill("SIGKILL");
  }
});

test("a Codex session goes to the helper only when the helper has its file open", async () => {
  const lsof = join(dir, "lsof"),
    codex = join(dir, "codex");
  writeFileSync(
    lsof,
    `#!/bin/sh
[ -n "$FAKE_LSOF_PIDS" ] || exit 1
echo "$FAKE_LSOF_PIDS"
`,
  );
  writeFileSync(codex, `#!/bin/sh\nprintf '%s|' "$@" >> "$FAKE_TMUX_LOG"\n`);
  chmodSync(lsof, 0o755);
  chmodSync(codex, 0o755);
  process.env["CFIND_LSOF_BIN"] = lsof;
  process.env["CFIND_CODEX_BIN"] = codex;
  const keep = ["-e", "setInterval(() => {}, 1000)"],
    helper = spawn(process.execPath, [
      ...keep,
      "app-server",
      "--listen",
      "unix://",
    ]),
    other = spawn(process.execPath, [
      ...keep,
      "app-server",
      "--listen",
      "stdio://",
    ]);
  await new Promise((r) => setTimeout(r, 200));
  try {
    process.env["FAKE_LSOF_PIDS"] = "";
    assert.equal(await codexHolder("/x.jsonl"), "none");
    process.env["FAKE_LSOF_PIDS"] = `${other.pid}`;
    assert.equal(await codexHolder("/x.jsonl"), "other");
    process.env["FAKE_LSOF_PIDS"] = `${other.pid}\n${helper.pid}`;
    assert.equal(await codexHolder("/x.jsonl"), "helper");
    process.env["CFIND_LSOF_BIN"] = join(dir, "missing");
    await assert.rejects(codexHolder("/x.jsonl"), /Could not check/);
    writeFileSync(log, "");
    await queueCodex("t1", "two\nlines\0");
    assert.equal(calls(), "queue|--thread|t1|--message|two\nlines|");
  } finally {
    helper.kill("SIGKILL");
    other.kill("SIGKILL");
  }
});

test("a question card presses the option's number, only while that menu shows", async () => {
  process.env["FAKE_PANE_PID"] = String(process.ppid);
  process.env["FAKE_SCREEN"] =
    " ☐ Color\nWhich color should the new app icon use\nfor the dark theme?\n❯ 1. Red\n     warm\n  2. Blue\n     cool\n  3. Type something.";
  try {
    const waiting = record({ status: "waiting" }),
      question = "Which color should the new app icon use for the dark theme?";
    writeFileSync(log, "");
    await answerMenu(waiting, question, 1, "Blue");
    assert.deepEqual(calls().match(/send-keys .*/g), ["send-keys -t %7 2"]);
    for (const [r, q, n, label, error] of [
      [waiting, "Which size?", 0, "Red", /no longer shows/],
      [waiting, question, 0, "Green", /no longer shows/],
      [waiting, question, 9, "x", /Unknown option/],
      [waiting, question, -1, "x", /Unknown option/],
      [record({ status: "idle" }), question, 0, "Red", /no longer waiting/],
      [record({ status: "waiting", procStart: "Mon Jan 1 00:00:00 2001" }), question, 0, "Red", /Could not confirm/],
      [record({ status: "waiting", tmux: "" }), question, 0, "Red", /not in tmux/],
    ] as const) {
      writeFileSync(log, "");
      await assert.rejects(answerMenu(r, q, n, label), error);
      assert.doesNotMatch(calls(), /send-keys/);
    }
  } finally {
    delete process.env["FAKE_SCREEN"];
  }
});
