import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebServer } from "../src/web.ts";

declare const S: any;

// Runs the real dashboard in headless Chrome. Skipped without Chrome or Playwright.
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test("workspace changes draw once per frame and only the agent cards that changed", async (t) => {
  if (!existsSync(chrome)) return t.skip("no Chrome");
  const { chromium } = await import("playwright-core");
  const home = mkdtempSync(join(tmpdir(), "cfind-render-")),
    prior = { HOME: process.env.HOME, CFIND_DATA_DIR: process.env.CFIND_DATA_DIR, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = home;
  process.env.CFIND_DATA_DIR = join(home, "metrics");
  process.env.CODEX_HOME = join(home, "codex");
  delete process.env.CLAUDE_CONFIG_DIR;
  const { server, token, workspace } = createWebServer([]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.addInitScript(() => {
      const Real = window.EventSource;
      (window as any).EventSource = class extends Real {
        constructor(...a: [string]) {
          super(...a);
          (window as any).__es = this;
        }
      };
    });
    // The page asks for its accounts at start and draws when they arrive; wait for that draw.
    const accounts = page.waitForResponse((r: any) => r.url().includes("/api/accounts"));
    await page.goto(`http://127.0.0.1:${(server.address() as any).port}/?t=${token}#workspace`);
    await page.waitForFunction(() => typeof S !== "undefined" && S.metrics && !S.metrics.collecting);
    await accounts;
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.evaluate(() => {
      const w = window as any;
      w.calls = { render: 0, renderChat: 0, markdown: 0 };
      for (const n of ["render", "renderChat"]) {
        const f = w[n];
        w[n] = (...a: unknown[]) => (w.calls[n]++, f(...a));
      }
      const md = w.cfindMarkdown.markdown;
      w.cfindMarkdown.markdown = (x: string) => (w.calls.markdown++, md(x));
      const agent = (k: number) => ({
        id: "a" + k, profile: "claude", cwd: "/w/p", title: "Agent " + k, sid: "s" + k, state: "running",
        startedAt: Date.now(), updatedAt: Date.now(), queue: [],
        messages: [{ id: "m" + k, role: "assistant", text: "start", time: Date.now() }],
        children: [{ id: "c" + k, task: "child", state: "running", updatedAt: Date.now() }],
      });
      w.send = (type: string, data: unknown) => w.__es.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
      w.token = (k: number, n: number) =>
        w.send("workspace-delta", { lists: { agents: { upsert: [{ id: "a" + k, updatedAt: n, messages: { append: [["m" + k, " t" + n]] } }] } } });
      w.send("workspace", { agents: [agent(0), agent(1)], logins: [] });
    });
    await page.waitForSelector('[data-agent="a1"]');

    // 50 changes in one task give one draw.
    await page.evaluate(() => {
      const w = window as any;
      w.calls.render = w.calls.renderChat = 0;
      for (let i = 0; i < 50; i++) w.token(0, i + 1);
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const board = await page.evaluate(() => (window as any).calls);
    assert.equal(board.render, 0, "board is patched, not rebuilt");
    assert.equal(board.renderChat, 0, "no chat is open");

    // An unfolded subagent list and the other cards keep their nodes. The first
    // change after a full draw replaces every card once, so it comes before.
    await page.evaluate(() => {
      const w = window as any;
      (document.querySelector('[data-parent="a1"]') as HTMLDetailsElement).open = true;
      w.card1 = document.querySelector('[data-agent="a1"]');
      w.send("workspace-delta", { lists: { agents: { upsert: [{ id: "a0", title: "Renamed", updatedAt: 99 }] } } });
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const kept = await page.evaluate(() => ({
      title: document.querySelector('[data-agent="a0"] h3')!.textContent,
      same: (window as any).card1 === document.querySelector('[data-agent="a1"]'),
      open: (document.querySelector('[data-parent="a1"]') as HTMLDetailsElement).open,
    }));
    assert.deepEqual(kept, { title: "Renamed", same: true, open: true });

    // The Sessions page does not draw for an agent change.
    await page.evaluate(() => {
      const w = window as any;
      w.navigate("sessions");
      w.calls.render = 0;
      for (let i = 0; i < 20; i++) w.token(1, 100 + i);
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await page.evaluate(() => (window as any).calls.render), 0);

    // An open chat draws once per frame; an unchanged message is not parsed again.
    await page.evaluate(() => {
      const w = window as any;
      w.openView({ kind: "agent", id: "a0" });
      S.chat.loading = false;
      w.renderChat();
      w.calls.renderChat = w.calls.markdown = 0;
      for (let i = 0; i < 30; i++) w.token(0, 200 + i);
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const chat = await page.evaluate(() => (window as any).calls);
    assert.equal(chat.renderChat, 1);
    assert.equal(chat.markdown, 1, "only the streaming message is parsed");
  } finally {
    await browser.close();
    workspace.close();
    server.closeAllConnections();
    server.close();
    for (const [k, v] of Object.entries(prior)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(home, { recursive: true, force: true });
  }
});
