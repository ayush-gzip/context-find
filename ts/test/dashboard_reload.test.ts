import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebServer } from "../src/web.ts";

declare const S: any;
declare let lastInput: number;

// A new dashboard build reloads an open page once nothing would be lost, and the
// page comes back on the same chat with its draft. The new build is a `version`
// event sent into the page, so the served files are not touched.
test("new dashboard code: reload when quiet, keep the chat and the draft", async (t) => {
  const { chromium } = await import("playwright-core");
  const home = mkdtempSync(join(tmpdir(), "cfind-reload-")),
    prior = { HOME: process.env.HOME, CFIND_DATA_DIR: process.env.CFIND_DATA_DIR, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = home;
  process.env.CFIND_DATA_DIR = join(home, "metrics");
  process.env.CODEX_HOME = join(home, "codex");
  delete process.env.CLAUDE_CONFIG_DIR;
  const { server, token } = createWebServer([]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  let browser: any;
  try {
    browser = await chromium.launch({ channel: "chrome", headless: true });
  } catch {
    server.closeAllConnections();
    server.close();
    return t.skip("no Chrome");
  }
  const problems: string[] = [];
  try {
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const html = await (await fetch(`${base}/?t=${token}`)).text();
    assert.match(html, /window\.CFIND_VERSION = "\d[\d.]*";/, "the page names its build");

    const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
    page.on("console", (m: any) => m.type() === "error" && problems.push(m.text()));
    page.on("pageerror", (e: any) => problems.push(String(e)));
    await page.addInitScript(() => {
      const Real = window.EventSource;
      (window as any).__versions = [];
      (window as any).EventSource = class extends Real {
        constructor(...a: [string]) {
          super(...a);
          if (!a[0].includes("/api/events")) return;
          (window as any).__es = this;
          this.addEventListener("version", (e: any) => (window as any).__versions.push(JSON.parse(e.data)));
        }
      };
    });
    await page.goto(`${base}/?t=${token}#sessions`);
    await page.waitForFunction(() => (window as any).__versions.length && typeof S !== "undefined" && S.metrics);
    assert.deepEqual(
      await page.evaluate(() => [(window as any).__versions[0] === (window as any).CFIND_VERSION, !!S.stale]),
      [true, false],
      "the same build does not reload",
    );

    // A chat is open with a half-typed message.
    await page.evaluate(() => {
      const now = Date.now();
      S.metrics.sessions.push({
        id: "s1", source: "claude", profile: "claude", cwd: "/w/p", title: "Lint work", path: "/w/p/s1.jsonl",
        host: "", state: "complete", open: false, updatedAt: now, mtime: now / 1000, tokens: {}, summary: "Lint work",
      });
      (window as any).openSession(S.metrics.sessions.at(-1));
    });
    await page.fill("#agent-prompt", "half typed");
    const newBuild = () =>
      page.evaluate(() => (window as any).__es.dispatchEvent(new MessageEvent("version", { data: '"new"' })));
    const stays = async () => {
      await page.waitForTimeout(2500);
      return page.evaluate(() => (window as any).__mark === 1);
    };
    await page.evaluate(() => ((window as any).__mark = 1));
    await newBuild();

    // Recent input keeps the page.
    assert.equal(await stays(), true, "no reload while in use");
    // An attached image, or text in another field, keeps it too.
    await page.evaluate(() => {
      lastInput = 0;
      S.images[S.chat.key] = [{ name: "a.png" }];
    });
    assert.equal(await stays(), true, "no reload with an image attached");
    await page.evaluate(() => {
      S.images[S.chat.key] = [];
      const field = Object.assign(document.createElement("input"), { id: "probe-field", value: "a search" });
      document.body.append(field);
    });
    assert.equal(await stays(), true, "no reload with text in another field");

    // Nothing to lose: it reloads, and the chat and its draft come back.
    await page.evaluate(() => document.getElementById("probe-field")!.remove());
    await page.waitForFunction(() => (window as any).__mark !== 1 && typeof S !== "undefined" && S.view, null, { timeout: 10000 });
    await page.waitForFunction(() => (document.querySelector("#agent-prompt") as HTMLTextAreaElement).value === "half typed");
    assert.deepEqual(
      await page.evaluate(() => [S.view.kind, S.view.s.path, sessionStorage.getItem("cfind-reload"), !!S.stale]),
      ["session", "/w/p/s1.jsonl", null, false],
    );

    // A second new build within a minute waits, in case files keep changing.
    await page.evaluate(() => {
      (window as any).__mark = 1;
      lastInput = 0;
    });
    await page.waitForFunction(() => (window as any).__es);
    await newBuild();
    assert.equal(await stays(), true, "at most one reload a minute");

    assert.deepEqual(problems.filter((p) => !/chat-events|status of 4/.test(p)), []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
    for (const [k, v] of Object.entries(prior))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
  }
});
