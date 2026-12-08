import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resuming } from "../src/live.ts";

// A Claude process that resumes a chat is found by its --resume argument, so a
// wake does not start a second copy. The shell that ran it, with the words in
// quotes, is not it. Both processes here are made up and only sleep.
test("resuming finds a claude --resume process, not its shell", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cfind-resume-")),
    claude = join(dir, "claude"),
    sid = "0a1b2c3d-1111-2222-3333-444455556666";
  writeFileSync(claude, "#!/bin/sh\nsleep 30\n");
  chmodSync(claude, 0o755);
  const shell = spawn("/bin/sh", ["-c", `sleep 30; : 'claude' '--resume' '${sid}'`], { stdio: "ignore" });
  t.after(() => {
    shell.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(await resuming("p", sid), undefined, "a shell with quoted words is not Claude");
  const proc = spawn("/bin/sh", [claude, "--resume", sid], { stdio: "ignore" });
  t.after(() => proc.kill());
  await new Promise((r) => setTimeout(r, 200));
  const r = await resuming("p", sid);
  assert.equal(r?.pid, proc.pid);
  assert.equal(r?.sessionId, sid);
  assert.equal(r?.status, "starting");
  assert.equal(await resuming("p", sid.replace("0a", "ff")), undefined);
  assert.equal(await resuming("p", "x; rm -rf /"), undefined, "an odd id is refused");
});
