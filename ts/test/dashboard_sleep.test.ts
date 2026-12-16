import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebServer } from "../src/web.ts";

declare const S: any;

// Sleeping chats (the sleep event) in the real dashboard page: status, Agents board, Wake,
// held note, agent chip and the setting. The daemon side is tested in sleeper.test.ts; the
// POSTs to /api/agent are caught in the browser, so no tmux pane is touched.
const shot = process.env["CFIND_TODO_SHOT"];

test("sleeping chats: status, board, Wake, held note, agent chip, setting", async (t) => {
  const { chromium } = await import("playwright-core");
  const home = mkdtempSync(join(tmpdir(), "cfind-sleep-ui-")),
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
  const problems: string[] = [],
    posts: any[] = [];
  try {
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 900 } })).newPage();
    page.on("console", (m: any) => m.type() === "error" && problems.push(m.text()));
    page.on("pageerror", (e: any) => problems.push(String(e)));
    let wakeError = "",
      reopenN = 0;
    await page.route("**/api/agent?*", async (route: any) => {
      const body = JSON.parse(route.request().postData() || "{}");
      posts.push(body);
      if (body.action === "wake" && wakeError) return route.fulfill({ status: 500, json: { error: wakeError } });
      if (body.action === "reopen") return route.fulfill({ json: { ok: true, reopened: Math.min(5, reopenN) } });
      if (body.action === "create")
        return route.fulfill({ json: { terminal: true, queued: true, profile: "claude", sid: "s1", held: "h9" } });
      await route.fulfill({ json: { ok: true } });
    });
    await page.addInitScript(() => {
      const Real = window.EventSource;
      (window as any).EventSource = class extends Real {
        constructor(...a: [string]) {
          super(...a);
          if (a[0].includes("/api/events")) (window as any).__es = this;
        }
      };
    });
    await page.goto(`http://127.0.0.1:${(server.address() as any).port}/?t=${token}#sessions`);
    await page.waitForFunction(() => typeof S !== "undefined" && S.metrics);
    const emit = (name: string, data: unknown) =>
        page.evaluate(
          ([n, d]) => (window as any).__es.dispatchEvent(new MessageEvent(n as string, { data: JSON.stringify(d) })),
          [name, data],
        ),
      frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))),
      at = Date.now();
    await page.evaluate(() => {
      const now = Date.now(),
        row = (id: string, title: string, open: boolean) => ({
          id, source: "claude", profile: "claude", cwd: "/w/p", title, path: `/w/p/${id}.jsonl`,
          host: "", state: "idle", open, tmux: open, updatedAt: now, mtime: now / 1000, tokens: {}, summary: title,
        });
      S.metrics.sessions.push(row("s1", "Napping chat", false), row("s2", "Awake chat", true), row("s3", "Plain closed", false));
    });
    const sleep = (state?: string, extra: object = {}) =>
      emit("sleep", { on: true, chats: state ? [{ profile: "claude", sid: "s1", state, at, ...extra }] : [] });
    await sleep("asleep");
    await frame();

    // Sessions list: a chip on the asleep row only.
    await page.waitForSelector("tr[data-session] .step-chip");
    assert.equal((await page.textContent('tr[data-session="s1"] .step-chip'))!.trim(), "Asleep");
    assert.equal(await page.locator('tr[data-session="s3"] .step-chip').count(), 0);

    // Agents board: the asleep chat stays next to the open one, dimmed; a plain closed one is not there.
    await page.click('nav [data-page="workspace"]');
    await page.waitForSelector("[data-agent]");
    const cards = await page.locator("[data-agent]").evaluateAll((els: any[]) => els.map((e) => e.textContent + "|" + e.className));
    assert.equal(cards.length, 2);
    const nap = cards.find((c) => c.includes("Napping chat"))!;
    assert.match(nap, /Asleep/);
    assert.match(nap, /agent-card asleep/);
    assert.ok(!cards.find((c) => c.includes("Awake chat"))!.includes("Asleep"));
    assert.equal(await page.locator('[data-agent]:has-text("Plain closed")').count(), 0);
    assert.equal((await page.textContent("#agent-count"))!.trim(), "0");

    // Chat header: status and Wake. A failed wake shows the error and keeps the button.
    await page.evaluate(() => (window as any).openSession(S.metrics.sessions.find((s: any) => s.id === "s1")));
    await page.waitForSelector("[data-wake]");
    assert.match((await page.textContent("#chat-meta"))!, /Asleep/);
    wakeError = "no shell to type in";
    await page.click("[data-wake]");
    await page.waitForFunction(() => document.querySelector("#toast")?.textContent === "no shell to type in");
    assert.deepEqual(posts.at(-1), { action: "wake", profile: "claude", sid: "s1" });
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("[data-wake]")!.disabled);
    wakeError = "";
    await page.click("[data-wake]");
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>("[data-wake]")!.disabled);
    assert.deepEqual(posts.at(-1), { action: "wake", profile: "claude", sid: "s1" });

    // A row error is one short line in the header.
    await sleep("asleep", { error: "Could not start Claude" });
    await page.waitForSelector(".nap-error");
    assert.equal(await page.textContent(".nap-error"), "Could not start Claude");

    // The composer works; the reply with a held id leaves the bubble to the outbox event.
    await page.fill("#agent-prompt", "hello there");
    await page.keyboard.press("Enter");
    for (let i = 0; i < 100 && !posts.some((p) => p.action === "create"); i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(
      (({ action, profile, sid, prompt }) => ({ action, profile, sid, prompt }))(posts.find((p) => p.action === "create")),
      { action: "create", profile: "claude", sid: "s1", prompt: "hello there" },
    );
    await frame();
    assert.equal(await page.locator(".msg.user", { hasText: "hello there" }).count(), 0);

    // Held note: waiting for the start, not for a finish. Edit and Unsend stay.
    const held = (state: string) =>
      emit("outbox", { chats: [{ profile: "claude", sid: "s1", items: [{ id: "h9", text: "hello there", images: [], at, state }] }] });
    await held("held");
    await page.waitForSelector(".msg.queued .msg-meta");
    const meta = async () => (await page.locator(".msg.queued .msg-meta").textContent())!.replace(/\s+/g, " ").trim();
    assert.equal(await meta(), "Waiting until Claude startsEditUnsend");
    await sleep("waking");
    await frame();
    assert.equal(await meta(), "Waiting until Claude startsEditUnsend");
    assert.match((await page.textContent("#chat-meta"))!, /Starting/);
    assert.equal(await page.locator("[data-wake]").count(), 0);
    // While it starts, its terminal shows, so a startup question can be answered here.
    await page.waitForSelector(".term-card");
    assert.equal(await page.locator("[data-term]").first().getAttribute("aria-pressed"), "true");
    if (shot) await page.screenshot({ path: shot.replace(/\.png$/, "-sleep.png") });
    // Awake again: the usual busy note comes back.
    await sleep();
    await frame();
    await page.evaluate(() => {
      S.metrics.sessions.find((s: any) => s.id === "s1").open = true;
      S.metrics.sessions.find((s: any) => s.id === "s1").tmux = true;
      (window as any).renderChat();
    });
    assert.equal(await meta(), "Waiting until Claude finishesEditUnsendSend now");
    assert.equal(await page.locator(".term-card").count(), 0, "awake and idle: no terminal");
    await sleep("sleeping");
    await frame();
    assert.match((await page.textContent("#chat-meta"))!, /Closing/);
    await page.evaluate(() => (window as any).closeDrawer());
    await sleep("asleep");

    // Reopen banner: hidden at 0; text and label follow the count and the setting.
    await page.click('nav [data-page="workspace"]');
    await page.waitForSelector(".board");
    const lost = async (on: boolean, n: number) => {
      reopenN = n;
      await emit("sleep", { on, lost: n, chats: [] });
      await frame();
    };
    assert.equal(await page.locator(".reopen-banner").count(), 0);
    await lost(false, 8);
    await page.waitForSelector(".reopen-banner");
    assert.equal((await page.textContent(".reopen-banner span"))!, "8 chats closed when your Mac or tmux restarted.");
    assert.equal((await page.textContent("[data-reopen]"))!, "Reopen");
    await lost(true, 8);
    assert.equal((await page.textContent("[data-reopen]"))!, "Reopen 5 most recent");
    await lost(true, 1);
    assert.equal((await page.textContent(".reopen-banner span"))!, "1 chat closed when your Mac or tmux restarted.");
    assert.equal((await page.textContent("[data-reopen]"))!, "Reopen");
    await lost(true, 5);
    assert.equal((await page.textContent("[data-reopen]"))!, "Reopen");
    await lost(true, 8);
    if (shot) await page.screenshot({ path: shot.replace(/\.png$/, "-reopen.png") });
    await page.click("[data-reopen]");
    await page.waitForFunction(() => document.querySelector("#toast")?.textContent === "Reopened 5. The rest wake when you message them.");
    assert.deepEqual(posts.at(-1), { action: "reopen" });
    await lost(true, 3);
    await page.click("[data-reopen]");
    await page.waitForFunction(() => document.querySelector("#toast")?.textContent === "Reopened 3.");
    await page.click("[data-reopen-dismiss]");
    await page.waitForFunction(() => true);
    assert.deepEqual(posts.at(-1), { action: "reopen-dismiss" });
    await lost(true, 0);
    assert.equal(await page.locator(".reopen-banner").count(), 0);
    await sleep("asleep");

    // Dashboard agents: a small chip, no other change.
    await emit("workspace", {
      agents: [
        {
          id: "a1", profile: "claude", sid: "sa", cwd: "/w/p", title: "Own agent", state: "idle", messages: [], queue: [], children: [],
          startedAt: at, asleep: true,
        },
      ],
    });
    await frame();
    await page.click('nav [data-page="overview"]');
    await page.click('nav [data-page="workspace"]');
    await page.waitForSelector('[data-agent="a1"]');
    assert.match((await page.locator('[data-agent="a1"] .step-chip').textContent())!, /Asleep/);
    assert.equal(await page.locator('[data-agent="a1"]').evaluate((e: any) => e.classList.contains("asleep")), false);

    // Settings: the switch reads sleep.on and posts the change; a failed post puts it back.
    await page.click('[data-page="settings"]');
    const sw = page.locator("[data-sleep-setting]");
    await sw.waitFor();
    assert.equal(await sw.getAttribute("aria-checked"), "true");
    assert.match((await page.textContent("#main"))!, /Closes idle Claude chats beyond the 5 most recent to free memory\. A message or Wake starts them again\./);
    await sw.click();
    await page.waitForFunction(() => document.querySelector("[data-sleep-setting]")!.getAttribute("aria-checked") === "false");
    assert.deepEqual(posts.at(-1), { action: "sleep-setting", on: false });
    await emit("sleep", { on: true, chats: [] });
    await page.waitForFunction(() => document.querySelector("[data-sleep-setting]")!.getAttribute("aria-checked") === "true");
    if (shot) await page.screenshot({ path: shot.replace(/\.png$/, "-sleep-settings.png") });

    assert.deepEqual(problems.filter((p) => !/chat-events|status of (4|5)/.test(p)), []);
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
