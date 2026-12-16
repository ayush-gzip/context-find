import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { procStart, startInTmux } from "../src/live.ts";
import { Outbox } from "../src/outbox.ts";
import { createWebServer } from "../src/web.ts";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("O1: held messages survive a restart; one cut off while typing comes back as unsure", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfind-outbox-")),
    file = join(dir, "outbox.json");
  try {
    const box = new Outbox(file),
      a = box.add("claude", "s1", "first", []),
      b = box.add("claude", "s1", "second", ["img1"]);
    box.edit("claude", "s1", a.id, "first, fixed");
    box.sending("claude", "s1", [b.id]);
    assert.throws(() => box.unsend("claude", "s1", b.id), /being typed/);
    assert.equal(statSync(file).mode & 0o777, 0o600);

    const again = new Outbox(file),
      items = again.items("claude", "s1");
    assert.deepEqual(items.map((i) => [i.text, i.state]), [["first, fixed", "held"], ["second", "unsure"]]);
    again.unsend("claude", "s1", b.id);
    again.unsend("claude", "s1", a.id);
    assert.deepEqual(again.view(), { chats: [] });
    assert.throws(() => again.edit("claude", "s1", a.id, "x"), /already sent or removed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "O2: a busy terminal chat holds messages for edit and unsend, then gets them as one message when its reply ends",
  { skip: !hasTmux && "tmux is not installed" },
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cfind-outbox-"))),
      socket = "cfind-outbox-" + process.pid,
      tmux = join(dir, "tmux"),
      prior = { HOME: process.env.HOME, CFIND_DATA_DIR: process.env.CFIND_DATA_DIR, CFIND_TMUX_BIN: process.env.CFIND_TMUX_BIN, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    // A scratch tmux server: the test never touches the default one.
    writeFileSync(tmux, `#!/bin/sh\nexec tmux -L ${socket} -f /dev/null "$@"\n`, { mode: 0o700 });
    process.env.HOME = dir;
    process.env.CFIND_DATA_DIR = join(dir, "data");
    process.env.CFIND_TMUX_BIN = tmux;
    process.env.CODEX_HOME = join(dir, "codex");
    delete process.env.CLAUDE_CONFIG_DIR;
    const web = createWebServer([]);
    await new Promise<void>((r) => web.server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(web.server.address() as any).port}`,
      agent = async (body: Record<string, unknown>) => {
        const res = await fetch(`${base}/api/agent?t=${web.token}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ profile: "claude", sid: "s1", ...body }),
        });
        return { status: res.status, body: await res.json() };
      },
      outbox = async () => (await (await fetch(`${base}/api/outbox?t=${web.token}`)).json()).chats[0]?.items ?? [];
    try {
      // The "chat" is cat in a tmux pane: whatever is typed into it shows on its screen.
      const { pane, pid } = startInTmux(dir, ["cat"]),
        record = join(dir, "data", "live", "s1.json"),
        status = (s: string) =>
          writeFileSync(record, JSON.stringify({ profile: "claude", sessionId: "s1", pid, procStart: procStart(pid), tmux: pane, status: s, updatedAt: Date.now() })),
        screen = () => spawnSync(tmux, ["capture-pane", "-p", "-t", pane], { encoding: "utf8" }).stdout;
      mkdirSync(join(dir, "data", "live"), { recursive: true });
      status("running");

      const first = await agent({ action: "live-send", prompt: "complete, don't wait" }),
        second = await agent({ action: "live-send", prompt: "scratch that" });
      assert.equal(first.status, 200);
      assert.ok(first.body.queued && second.body.queued, "a busy chat holds the messages");
      assert.equal((await agent({ action: "outbox-edit", id: first.body.queued, prompt: "don't skip anything, wait for completion" })).status, 200);
      assert.equal((await agent({ action: "outbox-unsend", id: second.body.queued })).status, 200);
      await agent({ action: "live-send", prompt: "then run the tests" });
      assert.deepEqual((await outbox()).map((i: any) => i.text), ["don't skip anything, wait for completion", "then run the tests"]);
      await wait(1500);
      assert.doesNotMatch(screen(), /wait for completion/, "nothing reaches the terminal while the chat is busy");
      assert.equal(JSON.parse(readFileSync(join(dir, "data", "outbox.json"), "utf8"))[0].items.length, 2, "kept on disk");

      // The reply ends: both go in as one message, once.
      status("idle");
      const end = Date.now() + 6000;
      while ((await outbox()).length && Date.now() < end) await wait(100);
      assert.deepEqual(await outbox(), []);
      const shown = screen();
      assert.match(shown, /don't skip anything, wait for completion\n+then run the tests/);
      assert.doesNotMatch(shown, /scratch that|complete, don't wait/);
      assert.equal(shown.split("then run the tests").length - 1, 2, "typed once (cat echoes it once more)");

      // Idle with nothing waiting: a message goes straight in, as before.
      const direct = await agent({ action: "live-send", prompt: "straight in" });
      assert.equal(direct.body.queued, undefined);
      await wait(300);
      assert.match(screen(), /straight in/);

      // Send now while busy: typed at once and taken off the queue.
      status("running");
      const urgent = await agent({ action: "live-send", prompt: "urgent one" });
      assert.equal((await agent({ action: "outbox-send-now", id: urgent.body.queued })).status, 200);
      assert.deepEqual(await outbox(), []);
      await wait(300);
      assert.match(screen(), /urgent one/);
    } finally {
      web.server.closeAllConnections();
      web.server.close();
      spawnSync("tmux", ["-L", socket, "kill-server"]);
      rmSync(join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid!()}`, socket), { force: true });
      for (const [k, v] of Object.entries(prior))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
