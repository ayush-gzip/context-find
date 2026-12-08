import test from "node:test";
import assert from "node:assert/strict";
import "../src/dashboard/markdown.js";

const { markdown } = (globalThis as any).cfindMarkdown as {
  markdown: (text: string) => string;
};

test("Markdown keeps transcript HTML as text", () => {
  for (const attack of [
    "<img src=x onerror=alert(1)>",
    "<script>alert(1)</script>",
    "[x](javascript:alert(1))",
    "[x](JAVASCRIPT:alert(1))",
    '[x](https://a.com/" onmouseover="alert(1))',
    "`<b>` **<i>** <svg/onload=alert(1)>",
    "```\n</code></pre><script>alert(1)</script>\n```",
    "| <img src=x> | b |\n|---|---|\n| <script> | `</td>` |",
    'https://a.com/"onmouseover=alert(1)',
  ]) {
    const html = markdown(attack);
    assert.doesNotMatch(html, /<(img|script|svg|i|b)\b/i, attack);
    assert.doesNotMatch(html, /href="(?!https?:\/\/)/i, attack);
    assert.doesNotMatch(html, /\son\w+="/i, attack);
  }
});

test("Markdown renders code, lists, tables and links for chat bubbles", () => {
  const html = markdown(
    "Steps:\n1. Run:\n   ```sh\n   npm test\n   ```\n2. Read `out`\n   - nested\n\n| a | b |\n|:--|--:|\n| 1 | **2** |\n\nSee [docs](https://example.com/a?b=1&c=2).",
  );
  assert.match(html, /<ol><li>Run:<div class="md-code">/);
  assert.match(html, /<span>sh<\/span>/);
  assert.match(html, /<code>npm test<\/code>/);
  assert.match(
    html,
    /<li>Read <code>out<\/code><ul><li>nested<\/li><\/ul><\/li><\/ol>/,
  );
  assert.match(html, /<th>a<\/th>/);
  assert.match(html, /<td style="text-align:right"><strong>2<\/strong><\/td>/);
  assert.match(
    html,
    /<a href="https:\/\/example.com\/a\?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">docs<\/a>/,
  );
  const code = markdown("```py\ndef f():\n\treturn  1\n```");
  assert.match(code, /<code>def f\(\):\n\treturn  1<\/code>/);
  assert.match(
    markdown("```\nstill streaming"),
    /<code>still streaming<\/code>/,
  );
  assert.equal(
    markdown("snake_case __init__.py"),
    "<p>snake_case __init__.py</p>",
  );
});

test("file paths the daemon found become links, outside code blocks", () => {
  const links = [
    { text: "src/a.ts:12", path: "/w/p/src/a.ts", line: 12, kind: "file" },
    { text: "src/a.ts", path: "/w/p/src/a.ts", kind: "file" },
    { text: "site/index.html", path: "/w/p/site/index.html", kind: "html" },
    { text: "feat_a_b.md", path: "/w/p/feat_a_b.md", kind: "file" },
  ];
  const html = (markdown as any)(
    "See `src/a.ts:12`, src/a.ts and [the page](site/index.html). Also feat_a_b.md, lib/src/a.ts.\n```\nsrc/a.ts\n```",
    links,
  );
  const found = [...html.matchAll(/<a href="#" class="path-link" data-path="([^"]+)" data-kind="(\w+)"(?: data-line="(\d+)")?[^>]*>(.*?)<\/a>/g)].map(
    (m) => [m[1], m[2], m[3] ?? null, m[4]],
  );
  assert.deepEqual(found, [
    ["/w/p/src/a.ts", "file", "12", "<code>src/a.ts:12</code>"],
    ["/w/p/src/a.ts", "file", null, "src/a.ts"],
    ["/w/p/site/index.html", "html", null, "the page"],
    ["/w/p/feat_a_b.md", "file", null, "feat_a_b.md"],
  ]);
  assert.match(html, /<pre><code>src\/a\.ts<\/code><\/pre>/, "code blocks stay code");
  assert.doesNotMatch(html, /<em>/, "underscores in a path are not emphasis");
  assert.doesNotMatch(markdown("src/a.ts"), /path-link/, "no links without the daemon's list");
  // A path the page gets from the daemon is escaped like any text.
  assert.match(
    (markdown as any)("x/\"a<b>.md", [{ text: 'x/"a<b>.md', path: '/w/x/"a<b>.md', kind: "file" }]),
    /data-path="\/w\/x\/&quot;a&lt;b&gt;\.md"/,
  );
});
