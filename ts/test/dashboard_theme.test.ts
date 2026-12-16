import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebServer } from "../src/web.ts";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test("the theme button cycles light, dark, pi; pi is dark with Commit Mono", async (t) => {
  if (!existsSync(chrome)) return t.skip("no Chrome");
  const { chromium } = await import("playwright-core");
  const home = mkdtempSync(join(tmpdir(), "cfind-theme-")),
    prior = { HOME: process.env.HOME, CFIND_DATA_DIR: process.env.CFIND_DATA_DIR, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = home;
  process.env.CFIND_DATA_DIR = join(home, "metrics");
  process.env.CODEX_HOME = join(home, "codex");
  delete process.env.CLAUDE_CONFIG_DIR;
  const { server, token } = createWebServer([]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await (await browser.newContext({ colorScheme: "light" })).newPage();
    const url = `http://127.0.0.1:${(server.address() as any).port}/?t=${token}`;
    await page.goto(url);
    await page.waitForSelector("#theme-toggle svg");
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    const css = (sel: string, prop: string) =>
      page.evaluate(([s, p]) => getComputedStyle(document.querySelector(s)!).getPropertyValue(p), [sel, prop]);

    assert.equal(await theme(), "light");
    for (const next of ["dark", "pi", "light"]) {
      await page.click("#theme-toggle");
      assert.equal(await theme(), next);
    }
    await page.click("#theme-toggle");
    await page.click("#theme-toggle");
    assert.equal(await theme(), "pi");
    await page.reload();
    await page.waitForSelector("#theme-toggle svg");
    assert.equal(await theme(), "pi", "pi survives a reload");

    assert.equal(await css("body", "background-color"), "rgb(20, 36, 51)");
    assert.equal(await css("body", "color"), "rgb(248, 248, 242)");
    // This rule is written for dark; pi must get it too.
    assert.equal(await css(".preview-pane", "background-color"), "rgb(20, 36, 51)");
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", '<div class="bubble"><code id="probe-code">x</code></div>');
    });
    assert.match(await css("body", "font-family"), /^"?CommitMono/);
    assert.match(await css("#probe-code", "font-family"), /^"?CommitMono/);

    for (const [label, want] of [["Light theme", "light"], ["Dark theme", "dark"], ["pi theme", "pi"]]) {
      await page.keyboard.press("Control+k");
      await page.keyboard.insertText(label);
      await page.keyboard.press("Enter");
      await page.waitForFunction((w) => document.documentElement.dataset.theme === w, want);
    }
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
    for (const [k, v] of Object.entries(prior))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
});
