import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebServer } from "../src/web.ts";
import { readConversation } from "../src/conversation.ts";

declare const S: any;

// The held-message bubbles of a busy terminal chat, drawn from outbox events in
// the real dashboard page. The daemon side is tested in outbox.test.ts; here the
// POSTs to /api/agent are caught in the browser, so no tmux pane is touched.
const shot = process.env["CFIND_TODO_SHOT"];

test("held messages: bubbles per state, edit, unsend, send now, chips", async (t) => {
  const { chromium } = await import("playwright-core");
  const home = mkdtempSync(join(tmpdir(), "cfind-held-")),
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
    await page.route("**/api/agent?*", async (route: any) => {
      const body = JSON.parse(route.request().postData() || "{}");
      posts.push(body);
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
    const items = (list: any[]) => ({ chats: [{ profile: "claude", sid: "s1", items: list }] }),
      send = (data: unknown) =>
        page.evaluate((d) => (window as any).__es.dispatchEvent(new MessageEvent("outbox", { data: JSON.stringify(d) })), data),
      at = Date.now();
    const all = items([
      { id: "h1", text: "Fix the lint errors", images: [], at, state: "held" },
      { id: "h2", text: "Then run the build", images: [], at, state: "sending" },
      { id: "h3", text: "Check the logs", images: [], at, state: "unsure", error: "tmux did not answer" },
      { id: "h4", text: "Drop this one", images: [], at, state: "held" },
    ]);
    await page.evaluate(() => {
      const now = Date.now(),
        s = {
          id: "s1", source: "claude", profile: "claude", cwd: "/w/p", title: "Lint work", path: "/w/p/s1.jsonl",
          host: "", state: "running", open: true, tmux: true, updatedAt: now, mtime: now / 1000, tokens: {}, summary: "Lint work",
        };
      S.metrics.sessions.push(s);
      (window as any).openSession(s);
    });
    await send(all);
    await page.waitForSelector(".msg.queued .msg-meta");
    const bubble = (text: string) => page.locator(".msg.queued", { hasText: text });
    const meta = async (text: string) => (await bubble(text).locator(".msg-meta").textContent())!.replace(/\s+/g, " ").trim();
    assert.equal(await meta("Fix the lint"), "Waiting until Claude finishesEditUnsendSend now");
    assert.equal(await meta("Then run the build"), "Sending…");
    assert.equal(await meta("Check the logs"), "May have been sent. Check the terminalSend againUnsend");
    assert.equal(await bubble("Check the logs").locator(".held-error").textContent(), "tmux did not answer");
    assert.equal(await page.locator(".msg.queued", { hasText: "Then run the build" }).locator("button").count(), 0);

    if (shot) {
      await page.waitForTimeout(600);
      await page.screenshot({ path: shot.replace(/\.png$/, "-outbox.png") });
    }
    // Chip on the Sessions row and the Agents card.
    await page.evaluate(() => (window as any).closeDrawer());
    await page.waitForSelector("tr[data-session] .step-chip");
    assert.equal((await page.textContent("tr[data-session] .step-chip"))!.trim(), "4 waiting");
    await page.click('nav [data-page="workspace"]');
    await page.waitForSelector('[data-agent] .step-chip');
    assert.equal((await page.textContent("[data-agent] .step-chip"))!.trim(), "4 waiting");
    await page.evaluate(() => (window as any).openSession(S.metrics.sessions[0]));
    await page.waitForSelector(".msg.queued .msg-meta");

    // Edit: an outbox update during the edit keeps the typed text; Enter saves.
    await bubble("Fix the lint").locator('[data-held="edit"]').click();
    const box = page.locator("[data-held-edit]");
    await box.fill("Fix the lint errors now");
    await send(all);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await box.inputValue(), "Fix the lint errors now");
    await box.press("Shift+Enter");
    await box.pressSequentially("ok");
    assert.equal(await box.inputValue(), "Fix the lint errors now\nok");
    await box.press("Enter");
    await page.waitForFunction(() => !document.querySelector("[data-held-edit]"));
    assert.deepEqual(posts.at(-1), { action: "outbox-edit", profile: "claude", sid: "s1", id: "h1", prompt: "Fix the lint errors now\nok" });

    // Esc cancels the edit and leaves the chat open.
    await bubble("Fix the lint").locator('[data-held="edit"]').click();
    await page.locator("[data-held-edit]").press("Escape");
    await page.waitForFunction(() => !document.querySelector("[data-held-edit]"));
    assert.equal(await page.locator("#drawer").isVisible(), true);
    assert.equal(posts.length, 1);

    // Unsend removes the bubble; Send now and Send again call outbox-send-now.
    await bubble("Drop this one").locator('[data-held="unsend"]').click();
    await page.waitForFunction(() => !document.body.textContent!.includes("Drop this one"));
    assert.deepEqual(posts.at(-1), { action: "outbox-unsend", profile: "claude", sid: "s1", id: "h4" });
    const posted = async (n: number) => {
      for (let i = 0; i < 100 && posts.length < n; i++) await new Promise((r) => setTimeout(r, 20));
    };
    await bubble("Fix the lint").locator('[data-held="send-now"]').click();
    await posted(4);
    assert.deepEqual(posts.at(-1), { action: "outbox-send-now", profile: "claude", sid: "s1", id: "h1" });
    await bubble("Check the logs").locator('[data-held="send-now"]').click();
    await posted(5);
    assert.deepEqual(posts.at(-1), { action: "outbox-send-now", profile: "claude", sid: "s1", id: "h3" });

    // A long ! command sent to the terminal: its Shell row's title is cut at
    // 300 characters, so the bubble must match the row's full command.
    const cmd = "aws iam list-groups-for-user --user-name u --profile p --output text; " + "aws iam list-user-policies --user-name u --profile p --output text; ".repeat(6),
      log = join(home, "shell.jsonl");
    writeFileSync(
      log,
      [`<bash-input>${cmd}</bash-input>`, "<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>"]
        .map((content, i) => JSON.stringify({ type: "user", uuid: `u${i}`, timestamp: new Date(Date.now() + 1000).toISOString(), message: { role: "user", content } }))
        .join("\n") + "\n",
    );
    const row = readConversation(log).messages.find((m) => m.role === "tool")!;
    assert.ok(row.text.length < cmd.length, "the Shell row title is cut");
    const left = await page.evaluate(
      ([cmd, row]) => {
        S.outbox[S.chat.key] = [{ text: "!" + cmd, images: [], at: Date.now(), dashed: true, note: "Sent to its terminal, not read yet", sendNow: true }];
        S.chat.history.push(row);
        return (window as any).outbox().length;
      },
      [cmd, row] as const,
    );
    assert.equal(left, 0, "the bubble goes once the Shell row shows");

    // The chat closed: not sent, Copy and Unsend.
    await page.evaluate(() => {
      S.metrics.sessions[0].open = false;
      (window as any).renderChat();
    });
    assert.equal(await meta("Fix the lint"), "Not sent: the chat closedCopyUnsend");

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
