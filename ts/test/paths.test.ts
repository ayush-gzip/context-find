import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileToSend, findLinks, previewFile, previewTicket, resetLinks } from "../src/paths.ts";
import { readConversation } from "../src/conversation.ts";
import { createWebServer } from "../src/web.ts";

// A temp home with a project, a key and an .env file. All data is made up.
function home() {
  const h = realpathSync(mkdtempSync(join(tmpdir(), "cfind-paths-"))),
    p = join(h, "proj");
  mkdirSync(join(p, "src"), { recursive: true });
  mkdirSync(join(p, "site"));
  mkdirSync(join(h, ".ssh"));
  writeFileSync(join(p, "src", "a.ts"), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"));
  writeFileSync(join(p, "notes.md"), "# Notes\n");
  writeFileSync(join(p, "shot.png"), Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
  writeFileSync(join(p, "site", "index.html"), "<link rel=stylesheet href=style.css><h1>Hi</h1>");
  writeFileSync(join(p, "site", "style.css"), "h1{color:red}");
  writeFileSync(join(p, ".env"), "TOKEN=made-up");
  writeFileSync(join(h, ".ssh", "id_ed25519"), "made-up key");
  symlinkSync(join(h, ".ssh", "id_ed25519"), join(p, "key-link"));
  writeFileSync(join(p, "data.bin"), Buffer.from([1, 0, 2, 0]));
  writeFileSync(join(p, "big.log"), "x".repeat(2 * 1024 * 1024 + 1));
  return { h, p };
}

test("paths in messages become links when the file exists in an allowed place", (t) => {
  const prior = process.env.HOME,
    { h, p } = home();
  process.env.HOME = h;
  resetLinks();
  t.after(() => {
    process.env.HOME = prior;
    rmSync(h, { recursive: true, force: true });
  });
  const text = [
    "Changed `src/a.ts:12` and ~/proj/notes.md, see " + join(p, "shot.png") + ".",
    "Also [the page](site/index.html) and [a.ts](src/a.ts#L3) and the folder src/.",
    "Not paths: /api/upload, and/or, e.g. src/missing.ts, https://example.com/a.ts",
    "```",
    "cat src/a.ts",
    "```",
    "Secrets: .env, key-link, " + join(h, ".ssh", "id_ed25519") + ", /etc/hosts",
  ].join("\n");
  const links = findLinks(text, p);
  assert.deepEqual(
    links.map((l) => [l.text, l.line ?? null, l.kind]),
    [
      ["src/a.ts:12", 12, "file"],
      ["site/index.html", null, "html"],
      ["src/a.ts#L3", 3, "file"],
      ["~/proj/notes.md", null, "markdown"],
      [join(p, "shot.png"), null, "image"],
      ["src/", null, "dir"],
    ],
  );
  assert.equal(links[0]!.path, join(p, "src", "a.ts"));
  assert.deepEqual(findLinks("no paths here", p), []);
  assert.deepEqual(findLinks("src/a.ts", undefined), [], "relative paths need the chat's folder");

  // Only linked files are read back, and never secrets.
  assert.deepEqual(fileToSend(join(p, "src", "a.ts")), { real: join(p, "src", "a.ts"), type: "text/plain; charset=utf-8" });
  assert.equal((fileToSend(join(p, "shot.png")) as any).type, "image/png");
  assert.equal((fileToSend(join(p, "site", "index.html")) as any).type, "text/plain; charset=utf-8", "HTML is sent as text");
  for (const f of [join(p, ".env"), join(p, "key-link"), join(h, ".ssh", "id_ed25519")])
    assert.equal((fileToSend(f) as any).status, 403, f);
  writeFileSync(join(p, "later.txt"), "not named in a chat");
  assert.equal((fileToSend(join(p, "later.txt")) as any).status, 403, "a file no chat named");
  assert.equal((fileToSend(join(p, "gone.txt")) as any).status, 404);
  assert.equal((fileToSend("proj/notes.md") as any).status, 400);
  findLinks("data.bin big.log src", p);
  assert.equal((fileToSend(join(p, "data.bin")) as any).status, 415);
  assert.equal((fileToSend(join(p, "big.log")) as any).status, 413);
  assert.equal((fileToSend(join(p, "src")) as any).status, 415);
});

test("an HTML preview key opens only its folder, and ends when idle", (t) => {
  const prior = process.env.HOME,
    { h, p } = home();
  process.env.HOME = h;
  resetLinks();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => {
    process.env.HOME = prior;
    rmSync(h, { recursive: true, force: true });
  });
  assert.equal((previewTicket(join(p, "site", "index.html")) as any).status, 403, "not named in a chat");
  findLinks("site/index.html notes.md", p);
  assert.equal((previewTicket(join(p, "notes.md")) as any).status, 415);
  const { url } = previewTicket(join(p, "site", "index.html")) as { url: string },
    [, , key, name] = url.split("/");
  assert.equal(name, "index.html");
  assert.equal(previewFile(key!, "index.html")!.type, "text/html; charset=utf-8");
  assert.equal(previewFile(key!, "style.css")!.type, "text/css; charset=utf-8");
  assert.equal(previewFile(key!, "../notes.md"), undefined, "outside its folder");
  assert.equal(previewFile("0".repeat(32), "index.html"), undefined);
  t.mock.timers.tick(9 * 60_000);
  assert.ok(previewFile(key!, "index.html"), "use keeps it open");
  t.mock.timers.tick(11 * 60_000);
  assert.equal(previewFile(key!, "index.html"), undefined, "idle for 10 minutes");
});

test("a chat's messages carry links, from the folder in its transcript", (t) => {
  const prior = process.env.HOME,
    { h, p } = home();
  process.env.HOME = h;
  resetLinks();
  t.after(() => {
    process.env.HOME = prior;
    rmSync(h, { recursive: true, force: true });
  });
  const log = join(h, "chat.jsonl"),
    at = new Date().toISOString();
  writeFileSync(
    log,
    [
      { type: "user", uuid: "u1", cwd: p, timestamp: at, message: { role: "user", content: "Where is it?" } },
      { type: "assistant", uuid: "a1", cwd: p, timestamp: at, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "In `src/a.ts:4`." }] } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  const reply = readConversation(log).messages.find((m) => m.role === "assistant")!;
  assert.deepEqual(reply.links, [{ text: "src/a.ts:4", path: join(p, "src", "a.ts"), line: 4, kind: "file" }]);

  // Tools that write a file name it, so a preview can follow; a read does not.
  const tools = join(h, "tools.jsonl"),
    use = (id: string, name: string, input: unknown) => ({
      type: "assistant", uuid: id, cwd: p, timestamp: at,
      message: { id, role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    });
  writeFileSync(
    tools,
    [
      use("w1", "Write", { file_path: join(p, "notes.md"), content: "# Notes" }),
      use("r1", "Read", { file_path: join(p, "notes.md") }),
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  assert.deepEqual(
    readConversation(tools).messages.map((m) => [m.tool?.name, m.links?.map((l) => l.kind)]),
    [["Write", ["markdown"]], ["Read", undefined]],
  );
  const patch = join(h, "patch.jsonl");
  writeFileSync(
    patch,
    [
      { type: "session_meta", timestamp: at, payload: { id: "x", cwd: p } },
      { type: "response_item", timestamp: at, payload: { type: "custom_tool_call", call_id: "c1", name: "apply_patch", input: "*** Begin Patch\n*** Update File: " + join(p, "site", "index.html") + "\n@@\n-a\n+b\n*** End Patch" } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  assert.deepEqual(
    readConversation(patch).messages.filter((m) => m.role === "tool").map((m) => m.links?.map((l) => l.path)),
    [[join(p, "site", "index.html")]],
  );
});

test("file and preview routes: token, sandbox, no frame block on previews", async (t) => {
  const prior = { HOME: process.env.HOME, CFIND_DATA_DIR: process.env.CFIND_DATA_DIR, CODEX_HOME: process.env.CODEX_HOME },
    { h, p } = home();
  process.env.HOME = h;
  process.env.CFIND_DATA_DIR = join(h, "metrics");
  process.env.CODEX_HOME = join(h, "codex");
  resetLinks();
  const { server, token } = createWebServer([]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    for (const [k, v] of Object.entries(prior))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    rmSync(h, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as any).port}`,
    file = (path: string, auth = true) =>
      fetch(`${base}/api/file?path=${encodeURIComponent(path)}${auth ? `&t=${token}` : ""}`);
  findLinks("src/a.ts site/index.html", p);
  const ok = await file(join(p, "src", "a.ts"));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.match(ok.headers.get("content-security-policy")!, /sandbox/);
  assert.match(await ok.text(), /^line 1\nline 2/);
  assert.equal((await file(join(p, "src", "a.ts"), false)).status, 403, "needs the token");
  assert.equal((await file(join(p, "notes.md"))).status, 403, "not named in a chat");

  const made = await fetch(`${base}/api/preview?t=${token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: join(p, "site", "index.html") }),
  });
  const { url } = await made.json();
  assert.doesNotMatch(url, new RegExp(token), "the token is not in the preview URL");
  const page = await fetch(base + url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(page.headers.get("content-security-policy"), "sandbox allow-scripts allow-forms; frame-ancestors 'self'");
  assert.equal(page.headers.get("x-frame-options"), null);
  assert.equal((await fetch(base + url.replace("index.html", "style.css"))).status, 200);
  assert.equal((await fetch(base + url.replace("index.html", "..%2Fnotes.md"))).status, 404);
  assert.equal((await fetch(`${base}/preview/${"0".repeat(32)}/index.html`)).status, 404);
});

// Screenshots and Read of an image: a tool result's images show in the chat.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
test("images in tool results reach the chat: transcripts, live Claude, Codex MCP", async (t) => {
  const { applyClaudeEvent, applyCodexEvent, newAgent } = await import("../src/agents.ts");
  const prior = process.env.CFIND_DATA_DIR,
    dir = realpathSync(mkdtempSync(join(tmpdir(), "cfind-toolimg-")));
  process.env.CFIND_DATA_DIR = join(dir, "data");
  t.after(() => {
    if (prior === undefined) delete process.env.CFIND_DATA_DIR;
    else process.env.CFIND_DATA_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  const log = join(dir, "chat.jsonl"),
    at = new Date().toISOString();
  writeFileSync(
    log,
    [
      { type: "assistant", uuid: "a1", timestamp: at, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/w/shot.png" } }] } },
      { type: "user", uuid: "u1", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] }] } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  const row = readConversation(log).messages.find((m) => m.role === "tool")!;
  assert.deepEqual(row.images, [`data:image/png;base64,${PNG}`]);
  assert.equal(row.tool!.output, "[Image]");

  const a = newAgent("claude", "/w", "shots");
  applyClaudeEvent(a, { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "t2", name: "mcp__playwright__browser_take_screenshot", input: {} }] } });
  applyClaudeEvent(a, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "Took it" }, { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] }] } });
  const shot = a.messages.find((m) => m.id === "t2")!;
  assert.match(shot.images?.[0] ?? "", /^[0-9a-f]{32}\.png$/, "saved as an upload, not kept as data");
  assert.equal(shot.tool!.output, "Took it");

  const c = newAgent("codex", "/w", "shots");
  const item = { type: "mcpToolCall", id: "t3", server: "playwright", tool: "browser_take_screenshot", arguments: {}, result: { content: [{ type: "text", text: "ok" }, { type: "image", data: PNG, mimeType: "image/png" }] } };
  applyCodexEvent(c, "item/started", { item });
  applyCodexEvent(c, "item/completed", { item });
  const mcp = c.messages.find((m) => m.id === "t3")!;
  assert.match(mcp.images?.[0] ?? "", /^[0-9a-f]{32}\.png$/);
  assert.doesNotMatch(mcp.tool!.output!, /iVBOR/, "the image data is not in the output text");
});
