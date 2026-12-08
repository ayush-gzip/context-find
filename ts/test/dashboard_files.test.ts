import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebServer } from "../src/web.ts";
import { findLinks, resetLinks } from "../src/paths.ts";

declare const S: any;

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
// A small valid PDF with one empty page.
const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj
trailer<</Root 1 0 R>>
%%EOF
`;

// Previews show in a panel beside the chat: one per chat, the latest render.
// All files are made up, in a temp home.
test("preview panel: per chat, follows the latest render, Markdown, CSV, PDF, live", async (t) => {
  const { chromium } = await import("playwright-core");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cfind-files-"))),
    p = join(home, "proj"),
    prior = { HOME: process.env.HOME, CFIND_DATA_DIR: process.env.CFIND_DATA_DIR, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = home;
  process.env.CFIND_DATA_DIR = join(home, "metrics");
  process.env.CODEX_HOME = join(home, "codex");
  delete process.env.CLAUDE_CONFIG_DIR;
  mkdirSync(join(p, "src"), { recursive: true });
  mkdirSync(join(p, "site"));
  writeFileSync(join(p, "src", "a.ts"), Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n"));
  writeFileSync(join(p, "shot.png"), Buffer.from(PNG, "base64"));
  writeFileSync(join(p, "site", "index.html"), "<link rel=stylesheet href=style.css><h1>Hi</h1>");
  writeFileSync(join(p, "site", "style.css"), "h1{color:red}");
  writeFileSync(join(p, "notes.md"), "# Plan\n\n- one\n- two\n\n<script>alert(1)</script>\n");
  writeFileSync(join(p, "data.csv"), 'name,note\n"Lee, A","line1\nline2"\n"say ""hi""",x\n' + Array.from({ length: 2500 }, (_, i) => `r${i},v`).join("\n"));
  writeFileSync(join(p, "report.pdf"), PDF);
  writeFileSync(join(p, "other.pdf"), PDF);
  resetLinks();
  const link = (text: string) => findLinks(text, p);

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
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const open = async (mac: boolean) => {
      const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
      page.on("console", (m: any) => m.type() === "error" && problems.push(m.text()));
      page.on("pageerror", (e: any) => problems.push(String(e)));
      if (mac)
        await page.addInitScript(() => {
          (window as any).__told = [];
          (window as any).webkit = { messageHandlers: { cfind: { postMessage: (m: string) => (window as any).__told.push(m) } } };
        });
      await page.goto(`${base}/?t=${token}#sessions`);
      await page.waitForFunction(() => typeof S !== "undefined" && S.metrics);
      return page;
    };
    // Opens a chat (a fake session row) whose history is `history`.
    const chat = (page: any, id: string, history: any[]) =>
      page.evaluate(
        ([p, id, history]: any) => {
          const now = Date.now(),
            s = {
              id, source: "claude", profile: "claude", cwd: p, title: id, path: `/w/p/${id}.jsonl`,
              host: "", state: "complete", open: false, updatedAt: now, mtime: now / 1000, tokens: {}, summary: id,
            };
          S.metrics.sessions.push(s);
          (window as any).openSession(s);
          S.chat.loading = false;
          S.chat.history.push(...history);
          (window as any).renderChat();
        },
        [p, id, history],
      );
    const say = (page: any, id: string, text: string) =>
      page.evaluate(
        ([id, text, links]: any) => {
          S.chat.history.push({ id, role: "assistant", text, links, time: Date.now() });
          (window as any).renderChat();
        },
        [id, text, link(text)],
      );
    const shown = (page: any) =>
      page.evaluate(() => {
        const pane = document.querySelector("#preview-pane") as HTMLElement;
        return pane.hidden ? null : pane.querySelector(".preview-name")!.textContent;
      });

    const page = await open(false);
    // A chat opened with a page in its history: the button is there, the panel is not.
    const old = "Built site/index.html.";
    await chat(page, "s1", [{ id: "h1", role: "assistant", text: old, links: link(old), time: Date.now() }]);
    await page.waitForSelector("[data-preview-toggle]");
    assert.equal(await shown(page), null);
    await page.click("[data-preview-toggle]");
    await page.waitForSelector("#preview-pane iframe");
    assert.equal(await shown(page), "index.html");
    const frame = await (await page.$("#preview-pane iframe"))!.contentFrame();
    await frame.waitForSelector("h1");
    assert.equal(await frame.evaluate(() => getComputedStyle(document.querySelector("h1")!).color), "rgb(255, 0, 0)");
    assert.equal(await frame.evaluate(() => origin), "null");
    // Open and Show in Finder are for the Mac app only.
    assert.equal(await page.locator('[data-preview-app="open"]').isVisible(), false);
    // The chat moves left to make room.
    assert.ok(await page.evaluate(() => document.documentElement.classList.contains("with-preview")));

    // A click on a text path replaces the preview; its line is marked.
    await say(page, "m2", "Changed `src/a.ts:12`.");
    await page.click('.path-link[data-line="12"]');
    await page.waitForSelector("#preview-pane .file-line.hit");
    assert.equal(await page.textContent("#preview-pane .file-line.hit"), "line 12\n");

    // Follow: a new reply names a Markdown file, which becomes the preview.
    await say(page, "m3", "Wrote notes.md.");
    await page.waitForSelector("#preview-pane .preview-doc .md-h1");
    assert.equal(await page.textContent("#preview-pane .preview-doc .md-h1"), "Plan");
    assert.match(await page.innerHTML("#preview-pane .preview-doc"), /&lt;script&gt;/, "script stays text");

    // Hidden by the user: a new render marks the button and does not open.
    await page.click("[data-preview-hide]");
    await say(page, "m4", "Saved data.csv.");
    await page.waitForSelector("[data-preview-toggle] .preview-dot");
    assert.equal(await shown(page), null);
    await page.click("[data-preview-toggle]");
    await page.waitForSelector("#preview-pane .preview-table td");
    assert.deepEqual(
      await page.evaluate(() => {
        const rows = [...document.querySelectorAll("#preview-pane tbody tr")].slice(0, 2);
        return [
          [...document.querySelectorAll("#preview-pane th")].map((c) => c.textContent),
          rows.map((r) => [...r.children].map((c) => c.textContent)),
          document.querySelectorAll("#preview-pane tbody tr").length,
          document.querySelector("#preview-pane .preview-more")?.textContent,
          !!document.querySelector("[data-preview-toggle] .preview-dot"),
        ];
      }),
      [["name", "note"], [["Lee, A", "line1\nline2"], ['say "hi"', "x"]], 1999, "503 more rows", false],
    );

    // Copy Path puts the shown file's full path on the clipboard.
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.click("[data-preview-copy]");
    await page.waitForSelector("[data-preview-copy]:text('Copied')");
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), join(p, "data.csv"));
    // In a browser a right-click keeps the browser's own menu.
    assert.equal(await page.evaluate(() => {
      const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      document.querySelector(".path-link")!.dispatchEvent(e);
      return e.defaultPrevented;
    }), false);

    // Live: the shown file changes on disk and the panel draws it again.
    writeFileSync(join(p, "data.csv"), "name,note\nnew,row\n");
    utimesSync(join(p, "data.csv"), new Date(), new Date(Date.now() + 5000));
    await page.waitForFunction(() => document.querySelector("#preview-pane tbody td")?.textContent === "new", null, { timeout: 8000 });

    // PDF: a key for that file only, no token in the URL.
    await say(page, "m5", "Exported report.pdf.");
    await page.waitForSelector("#preview-pane iframe[title='report.pdf']");
    const src = await page.getAttribute("#preview-pane iframe", "src");
    assert.match(src!, /^\/preview\/[0-9a-f]{32}\/report\.pdf$/);
    assert.equal(await page.getAttribute("#preview-pane iframe", "sandbox"), null);
    const pdf = await fetch(base + src);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.equal((await fetch(base + src!.replace("report.pdf", "other.pdf"))).status, 404, "a PDF key opens only its file");

    // Another chat has its own preview; going back shows the first chat's again.
    await say(page, "m6", "Saved shot.png.");
    await page.waitForFunction(() => (document.querySelector("#preview-pane .preview-body img") as HTMLImageElement)?.naturalWidth === 1);
    await chat(page, "s2", []);
    assert.equal(await shown(page), null, "a chat with no preview hides the panel");
    assert.equal(await page.locator("[data-preview-toggle]").count(), 0);
    await page.evaluate(() => (window as any).openSession(S.metrics.sessions.find((s: any) => s.id === "s1")));
    await page.evaluate(() => {
      S.chat.loading = false;
      (window as any).renderChat();
    });
    assert.equal(await shown(page), "shot.png");

    // Mac app: a text file goes to its app; Markdown shows in the panel with Open.
    const mac = await open(true);
    const both = "See `src/a.ts:12` and notes.md.";
    await chat(mac, "s3", [{ id: "h1", role: "assistant", text: both, links: link(both), time: Date.now() }]);
    await mac.click('.path-link[data-line="12"]');
    assert.deepEqual(await mac.evaluate(() => (window as any).__told.filter((m: string) => /^(open|reveal):/.test(m))), ["open:" + join(p, "src", "a.ts")]);
    await mac.click('.path-link[data-kind="markdown"]');
    await mac.waitForSelector('#preview-pane [data-preview-app="reveal"]:not([hidden])');
    await mac.click('[data-preview-app="open"]');
    assert.equal(await mac.evaluate(() => (window as any).__told.at(-1)), "open:" + join(p, "notes.md"));
    // A right-click on a path tells the app, which shows its own menu.
    await mac.click('.path-link[data-line="12"]', { button: "right" });
    assert.equal(await mac.evaluate(() => (window as any).__told.at(-1)), "menu:" + join(p, "src", "a.ts"));

    // A screenshot from a tool shows under its row; a click opens the viewer, not the row.
    await mac.evaluate((png) => {
      S.chat.history.push({ id: "t1", role: "tool", text: "browser_take_screenshot", tool: { name: "Screenshot", input: "{}", output: "ok" }, images: [png], time: Date.now() });
      (window as any).renderChat();
    }, `data:image/png;base64,${PNG}`);
    await mac.click(".tool-call summary .msg-images img");
    await mac.waitForFunction(() => (document.querySelector("#image-dialog") as HTMLDialogElement).open);
    assert.equal(await mac.evaluate(() => (document.querySelector(".tool-call") as HTMLDetailsElement).open), false);

    assert.deepEqual(problems.filter((x) => !/chat-events|conversation|status of 4/.test(x)), []);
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
