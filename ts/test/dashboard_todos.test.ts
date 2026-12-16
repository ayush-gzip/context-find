import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebServer } from "../src/web.ts";
import { addItem, readList, setItem } from "../src/todo.ts";

declare const S: any;

// Runs the To do view in headless Chrome (its own instance). Skipped without Chrome or Playwright.
const shot = process.env["CFIND_TODO_SHOT"];

test("to do view: badge, order, tick to done, answer, no console or CSP errors", async (t) => {
  const { chromium } = await import("playwright-core");
  const home = mkdtempSync(join(tmpdir(), "cfind-todos-")),
    prior = { HOME: process.env.HOME, CFIND_DATA_DIR: process.env.CFIND_DATA_DIR, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = home;
  process.env.CFIND_DATA_DIR = join(home, "metrics");
  process.env.CODEX_HOME = join(home, "codex");
  delete process.env.CLAUDE_CONFIG_DIR;
  const root = join(home, "work", "demo-app");
  mkdirSync(root, { recursive: true });
  const other = join(home, "work", "quiet-lib");
  mkdirSync(other, { recursive: true });
  // The goal comes first by id; the view must still list questions first.
  addItem(other, "goal", "Write the changelog");
  const goal = addItem(root, "goal", "Ship the sync fix").item,
    q1 = addItem(root, "question", "Which region should the bucket use?", { source: "claude", sid: "no-such-chat" }).item,
    evil = addItem(root, "question", '<img src=x onerror="window.__xss=1"> Keep v1?').item;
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
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 900 } })).newPage();
    page.on("console", (m: any) => m.type() === "error" && problems.push(m.text()));
    page.on("pageerror", (e: any) => problems.push(String(e)));
    await page.goto(`http://127.0.0.1:${(server.address() as any).port}/?t=${token}#overview`);
    await page.waitForFunction(() => typeof S !== "undefined" && S.metrics && S.todos.projects.length === 2);

    // Badge counts open questions across projects.
    await page.waitForFunction(() => document.querySelector("#todo-count") && !(document.querySelector("#todo-count") as any).hidden);
    assert.equal(await page.textContent("#todo-count"), "2");
    // Overview card lists them. It is drawn after the badge.
    await page.waitForFunction(() => document.querySelectorAll(".todo-card-row").length === 2);

    await page.click('nav [data-page="todos"]');
    await page.waitForSelector(".todo-project");
    const names = await page.locator(".todo-head h2").allTextContents();
    assert.deepEqual(names, ["demo-app", "quiet-lib"], "project with open questions first");
    const groups = await page.locator(".todo-project").first().locator(".todo-group").allTextContents();
    assert.deepEqual(groups, ["Questions", "Goals"]);
    assert.equal(await page.locator(".todo-projects img").count(), 0, "item text is not HTML");
    assert.equal(await page.evaluate(() => (window as any).__xss), undefined);
    assert.match(await page.locator(".todo-project").first().textContent(), /<img src=x/);

    await page.waitForTimeout(300);
    if (shot) await page.screenshot({ path: shot });

    // Ticking a goal marks it done and moves it under Done.
    await page.locator(`.todo-check[data-id="${goal.id}"][data-root="${root}"]`).check();
    await page.waitForSelector("details.todo-done");
    assert.equal(readList(root).items.find((i) => i.id === goal.id)!.status, "done");
    assert.match(await page.locator("details.todo-done summary").textContent(), /Done\s*1/);

    // Untick reopens.
    await page.locator("details.todo-done summary").click();
    // Not uncheck(): that reads the box again after the click, which removes it.
    await page.locator("details.todo-done .todo-check").click();
    await page.waitForFunction(() => !document.querySelector("details.todo-done"));
    assert.equal(readList(root).items.find((i) => i.id === goal.id)!.status, "open");

    // Answering stores the answer; no chat is found, so the note shows.
    const form = page.locator(`form[data-todo-form="answer"][data-id="${q1.id}"]`);
    await form.locator("input").fill("eu-west-1");
    await form.locator("button").click();
    await page.waitForSelector(".todo-answer-text");
    const saved = readList(root).items.find((i) => i.id === q1.id)!;
    assert.equal(saved.status, "answered");
    assert.equal(saved.answer, "eu-west-1");
    assert.match(await page.locator(".todo-note").textContent(), /Saved\. The agent sees it next time it runs cfind todo\./);
    assert.equal(await page.textContent("#todo-count"), "1");

    // Add goal, then two-step remove.
    const add = page.locator('form[data-todo-form="add"]').first();
    await add.locator("input").fill("Tidy the docs");
    await add.locator("button").click();
    await page.waitForFunction(() => document.body.textContent!.includes("Tidy the docs"));
    assert.ok(readList(root).items.some((i) => i.text === "Tidy the docs"));
    const rm = page.locator(`.todo-remove[data-root="${root}"][data-id="${evil.id}"]`);
    await rm.click();
    assert.equal(await rm.textContent(), "Remove?");
    await rm.click();
    await page.waitForFunction((id) => !document.querySelector(`.todo-remove[data-id="${id}"]`), evil.id);
    assert.ok(!readList(root).items.some((i) => i.id === evil.id));

    // Phone width: the page fits without sideways scroll.
    await page.setViewportSize({ width: 390, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));

    assert.deepEqual(problems, [], "no console or CSP errors");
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

test("chat to do panel: this chat's items, progress, add step, chips; steps stay out of the project view", async (t) => {
  const { chromium } = await import("playwright-core");
  const home = mkdtempSync(join(tmpdir(), "cfind-steps-")),
    prior = { HOME: process.env.HOME, CFIND_DATA_DIR: process.env.CFIND_DATA_DIR, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = home;
  process.env.CFIND_DATA_DIR = join(home, "metrics");
  process.env.CODEX_HOME = join(home, "codex");
  delete process.env.CLAUDE_CONFIG_DIR;
  const root = join(home, "work", "steps-app");
  mkdirSync(root, { recursive: true });
  const mine = { source: "claude" as const, sid: "s1" },
    theirs = { source: "claude" as const, sid: "s2" };
  const steps = ["Read the config", "Patch the parser", "Run the tests", "Write notes"].map(
    (x) => addItem(root, "step", x, mine).item,
  );
  setItem(root, steps[0]!.id, { status: "done" });
  setItem(root, steps[1]!.id, { status: "done" });
  addItem(root, "step", "Other chat step", theirs);
  addItem(root, "question", "Use tabs or spaces?", mine);
  addItem(root, "goal", "Cut the release", mine);
  addItem(root, "goal", "Project level goal");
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
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 900 } })).newPage();
    page.on("console", (m: any) => m.type() === "error" && problems.push(m.text()));
    page.on("pageerror", (e: any) => problems.push(String(e)));
    await page.addInitScript(() => {
      const Real = window.EventSource;
      (window as any).EventSource = class extends Real {
        constructor(...a: [string]) {
          super(...a);
          if (a[0].includes("/api/events")) (window as any).__es = this;
        }
      };
    });
    await page.goto(`http://127.0.0.1:${(server.address() as any).port}/?t=${token}#todos`);
    await page.waitForFunction(() => typeof S !== "undefined" && S.metrics && S.todos.projects.length === 1);

    // Steps are hidden from the project view and the badge counts only open questions.
    await page.waitForSelector(".todo-project");
    const text = await page.locator(".todo-projects").textContent();
    assert.ok(!text!.includes("Read the config") && !text!.includes("Other chat step"));
    assert.ok(text!.includes("Project level goal"));
    assert.equal(await page.textContent("#todo-count"), "1");

    // A chat and a session in the snapshot.
    await page.evaluate((cwd) => {
      const w = window as any,
        now = Date.now();
      S.metrics.sessions.push({
        id: "s1", source: "claude", profile: "claude", cwd, title: "Parser work", path: cwd + "/s1.jsonl",
        host: "", state: "idle", updatedAt: now, mtime: now / 1000, tokens: {}, summary: "Parser work",
      });
      w.__es.dispatchEvent(new MessageEvent("workspace", {
        data: JSON.stringify({
          agents: [{ id: "a1", profile: "claude", cwd, title: "Parser work", sid: "s1", state: "running",
            startedAt: now, updatedAt: now, queue: [], messages: [], children: [] }],
          logins: [],
        }),
      }));
    }, root);

    // Chip on the Agents card and the Sessions row.
    await page.click('nav [data-page="workspace"]');
    await page.waitForSelector('[data-agent="a1"] .step-chip');
    assert.equal((await page.textContent('[data-agent="a1"] .step-chip'))!.trim(), "2/4");
    await page.click('nav [data-page="sessions"]');
    await page.waitForSelector("tr[data-session] .step-chip");
    assert.equal((await page.textContent("tr[data-session] .step-chip"))!.trim(), "2/4");

    // Chat panel.
    await page.click('nav [data-page="workspace"]');
    await page.click('[data-agent="a1"]');
    await page.waitForSelector("[data-todo-panel]");
    assert.equal(await page.textContent("#chat-todo-count"), "3", "2 open steps and 1 open question");
    await page.click("[data-todo-panel]");
    await page.waitForSelector("#chat-todo .todo-item");
    const panel = await page.locator("#chat-todo").textContent();
    assert.match(panel!, /2 of 4 done/);
    assert.ok(panel!.includes("Use tabs or spaces?") && panel!.includes("Cut the release") && panel!.includes("Run the tests"));
    assert.ok(!panel!.includes("Other chat step") && !panel!.includes("Project level goal"));
    assert.equal(await page.locator("#chat-todo .todo-item.done").count(), 2);
    await page.waitForTimeout(800);
    if (shot) await page.screenshot({ path: shot.replace(/\.png$/, "-chat.png") });

    // Add step posts kind step with this chat.
    await page.locator('#chat-todo form[data-todo-form="step"] input').fill("Ship it");
    await page.locator('#chat-todo form[data-todo-form="step"] button').click();
    await page.waitForFunction(() => document.querySelector("#chat-todo")!.textContent!.includes("2 of 5 done"));
    const added = readList(root).items.find((i) => i.text === "Ship it")!;
    assert.equal(added.kind, "step");
    assert.deepEqual(added.chat, mine);

    // Tick a step: progress moves.
    await page.locator(`#chat-todo .todo-check[data-id="${steps[2]!.id}"]`).check();
    await page.waitForFunction(() => document.querySelector("#chat-todo")!.textContent!.includes("3 of 5 done"));

    // A chat with nothing shows the empty state and no Add step when no project holds its folder.
    await page.evaluate(() => {
      const w = window as any;
      w.__es.dispatchEvent(new MessageEvent("workspace", {
        data: JSON.stringify({
          agents: [{ id: "a9", profile: "claude", cwd: "/nowhere/else", title: "Lonely", sid: "s9", state: "idle",
            startedAt: Date.now(), updatedAt: Date.now(), queue: [], messages: [], children: [] }],
          logins: [],
        }),
      }));
      w.openView({ kind: "agent", id: "a9" });
    });
    await page.click("[data-todo-panel]");
    await page.waitForFunction(() => document.querySelector("#chat-todo")!.textContent!.includes("No steps yet. Agents add them with cfind todo step."));
    assert.equal(await page.locator('#chat-todo form[data-todo-form="step"]').count(), 0);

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
