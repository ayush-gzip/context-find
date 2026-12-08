import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createWebServer } from "../src/web.ts";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

test(
  "the dashboard wakes an asleep chat once, holds the message, and reports sleep state",
  { skip: !hasTmux && "tmux is not installed" },
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cfind-sleep-api-"))),
      socket = `cfind-sleep-api-${process.pid}`,
      sid = "00000000-0000-4000-8000-0000000000aa",
      keys = ["HOME", "CFIND_DATA_DIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "CFIND_TMUX_BIN", "CFIND_CLAUDE_BIN"],
      prior = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    writeFileSync(join(dir, "tmux"), `#!/bin/sh\nexec tmux -L ${socket} -f /dev/null "$@"\n`, { mode: 0o700 });
    writeFileSync(
      join(dir, "claude"),
      `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(join(dir, "started"))},JSON.stringify(process.argv.slice(2))+'\\n');
setInterval(()=>{},1000);`,
      { mode: 0o700 },
    );
    process.env.HOME = dir;
    process.env.CFIND_DATA_DIR = join(dir, "metrics");
    process.env.CODEX_HOME = join(dir, "codex-home");
    process.env.CFIND_TMUX_BIN = join(dir, "tmux");
    process.env.CFIND_CLAUDE_BIN = join(dir, "claude");
    delete process.env.CLAUDE_CONFIG_DIR;
    const root = join(dir, ".claude", "projects", "project");
    mkdirSync(root, { recursive: true });
    mkdirSync(join(dir, "metrics"), { recursive: true });
    writeFileSync(
      join(root, `${sid}.jsonl`),
      [
        { type: "user", timestamp: "2026-11-10T09:00:00Z", sessionId: sid, cwd: dir, permissionMode: "auto", message: { role: "user", content: "earlier" } },
        { type: "assistant", timestamp: "2026-11-10T09:00:05Z", sessionId: sid, cwd: dir, message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "done" }] } },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
    // cfind closed this chat earlier; its pane is gone.
    writeFileSync(
      join(dir, "metrics", "sessions.json"),
      JSON.stringify({
        on: true,
        rows: [
          {
            profile: "claude",
            sid,
            cwd: dir,
            pid: 1,
            procStart: "",
            mode: "auto",
            model: "claude-opus-5-5",
            lastActive: 0,
            state: "asleep",
            at: Date.now(),
          },
        ],
      }),
    );
    const { server, token } = createWebServer([]);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const base = `http://127.0.0.1:${(server.address() as any).port}`,
        post = async (body: object) => {
          const r = await fetch(`${base}/api/agent?t=${token}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          return { status: r.status, body: await r.json() };
        },
        /** The latest `sleep` event of a fresh stream. */
        sleepEvent = async () => {
          const ac = new AbortController(),
            r = await fetch(`${base}/api/events?t=${token}`, { signal: ac.signal }),
            reader = r.body!.getReader();
          let text = "";
          while (!/event: sleep\ndata: .*\n/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
          ac.abort();
          return JSON.parse(/event: sleep\ndata: (.*)\n/.exec(text)![1]!);
        };
      assert.deepEqual(await sleepEvent(), {
        on: true,
        lost: 0,
        chats: [{ profile: "claude", sid, state: "asleep", at: (await sleepEvent()).chats[0].at }],
      });

      const sent = await post({ action: "create", profile: "claude", cwd: dir, sid, prompt: "go on" });
      assert.equal(sent.status, 200);
      assert.equal(sent.body.terminal, true);
      assert.equal(sent.body.queued, true);
      assert.match(sent.body.held, /^[0-9a-f]{12}$/);
      // Started once with the chat's mode and model; the message waits in the outbox.
      for (const end = Date.now() + 5000; !existsSync(join(dir, "started")); )
        if (Date.now() > end) throw new Error("not started");
        else await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(readFileSync(join(dir, "started"), "utf8").trim().split("\n").map((l) => JSON.parse(l)), [
        ["--resume", sid, "--permission-mode", "auto", "--model", "claude-opus-5-5"],
      ]);
      const outbox = await (await fetch(`${base}/api/outbox?t=${token}`)).json();
      assert.deepEqual(
        outbox.chats.map((c: any) => [c.sid, c.items.map((i: any) => [i.text, i.state])]),
        [[sid, [["go on", "held"]]]],
      );
      assert.equal((await sleepEvent()).chats[0].state, "waking");
      // A second message or Wake while it starts does not start a second Claude.
      assert.equal((await post({ action: "create", profile: "claude", cwd: dir, sid, prompt: "and this" })).status, 200);
      assert.equal((await post({ action: "wake", profile: "claude", sid })).status, 200);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(readFileSync(join(dir, "started"), "utf8").trim().split("\n").length, 1);

      const other = await post({ action: "wake", profile: "claude", sid: "nope" });
      assert.match(other.body.error, /not asleep/);
      assert.equal((await post({ action: "sleep-setting", on: false })).status, 200);
      assert.equal((await sleepEvent()).on, false);
      assert.equal(JSON.parse(readFileSync(join(dir, "metrics", "sessions.json"), "utf8")).on, false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      spawnSync("tmux", ["-L", socket, "kill-server"]);
      rmSync(join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid!()}`, socket), { force: true });
      for (const [k, v] of Object.entries(prior))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
