import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { authHint } from "../src/remote.ts";

test("authHint maps host-key failures to an accept-the-key hint", () => {
  const hint = authHint("Host key verification failed.", "user@box");
  assert.match(hint ?? "", /ssh user@box/);
});

test("authHint maps permission-denied to an ssh-add hint", () => {
  const hint = authHint("git@box: Permission denied (publickey).", "user@box");
  assert.match(hint ?? "", /ssh-add/);
});

test("authHint returns undefined for non-auth failures", () => {
  assert.equal(authHint("bash: python3: command not found", "user@box"), undefined);
  assert.equal(authHint("", "user@box"), undefined);
});

test("ssh that ends before it reads the agent script is an error, not a crash", async () => {
  // The packaged build sits next to store.py, which the ssh call sends.
  const { remoteConversationCounts } = await import("../dist/remote.js"),
    dir = mkdtempSync(join(tmpdir(), "cfind-ssh-")),
    prior = process.env.PATH;
  writeFileSync(join(dir, "ssh"), "#!/bin/sh\nexec 0<&-\necho 'Connection refused' >&2\nexit 255\n", { mode: 0o755 });
  process.env.PATH = `${dir}:${prior}`;
  try {
    for (let i = 0; i < 5; i++)
      await assert.rejects(remoteConversationCounts("user@box"), /Connection refused/);
  } finally {
    process.env.PATH = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});
