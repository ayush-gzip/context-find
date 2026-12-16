import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installClaudeProfile, installCodexHooks, recordSignal } from "../src/collector.ts";

test("Claude setup preserves existing settings and is idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfind-setup-"));
  try {
    const profile = join(dir, "claude");
    mkdirSync(profile);
    const original = {
      theme: "dark",
      statusLine: { type: "command", command: "printf existing", padding: 2 },
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "echo prior" }] }],
      },
    };
    writeFileSync(join(profile, "settings.json"), JSON.stringify(original));
    installClaudeProfile(profile, "personal", dir);
    installClaudeProfile(profile, "personal", dir);
    const settings = JSON.parse(
      readFileSync(join(profile, "settings.json"), "utf8"),
    );
    assert.equal(settings.theme, "dark");
    assert.equal(settings.statusLine.padding, 2);
    assert.equal(settings.hooks.Stop.length, 2);
    assert.equal(settings.hooks.Stop[0].hooks[0].command, "echo prior");
    // The todo hook is added once, and in step: its output is the new chat's context.
    const todo = settings.hooks.SessionStart.flatMap((e: any) => e.hooks).filter((h: any) => /todo --hook$/.test(h.command));
    assert.equal(todo.length, 1);
    assert.equal(todo[0].async, undefined);
    assert.equal(
      JSON.parse(
        readFileSync(join(profile, "settings.json.cfind-backup"), "utf8"),
      ).statusLine.command,
      "printf existing",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("signals contain state and identifiers without copying prompt text", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfind-signals-"));
  try {
    recordSignal(
      "personal",
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "a",
        cwd: "/project",
        prompt: "private secret",
      },
      dir,
    );
    const file = readdirSync(join(dir, "signals"))[0]!;
    const signal = JSON.parse(readFileSync(join(dir, "signals", file), "utf8"));
    assert.equal(signal.state, "running");
    assert.equal(signal.sessionId, "a");
    assert.ok(!JSON.stringify(signal).includes("private secret"));
    recordSignal("personal", { hook_event_name: "Stop", session_id: "a" }, dir);
    assert.equal(
      JSON.parse(readFileSync(join(dir, "signals", file), "utf8")).state,
      "idle",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a waiting AskUserQuestion keeps its questions until the next hook event", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfind-choices-"));
  try {
    const signal = () =>
      JSON.parse(readFileSync(join(dir, "signals", readdirSync(join(dir, "signals"))[0]!), "utf8"));
    const questions = [
      {
        question: "Which color?",
        header: "Color",
        multiSelect: false,
        options: [
          { label: "Red", description: "warm" },
          { label: "Blue", description: "cool", extra: "dropped" },
        ],
      },
    ];
    const base = { session_id: "s1", tool_name: "AskUserQuestion", tool_input: { questions } };
    recordSignal("claude", { ...base, hook_event_name: "PreToolUse", tool_use_id: "toolu_1" }, dir);
    const pre = signal();
    assert.equal(pre.state, "waiting");
    assert.deepEqual(pre.choices.questions[0].options[1], { label: "Blue", description: "cool" });
    // PermissionRequest comes next, without tool_use_id: the same card.
    recordSignal("claude", { ...base, hook_event_name: "PermissionRequest" }, dir);
    assert.equal(signal().choices.id, pre.choices.id);
    recordSignal("claude", { ...base, hook_event_name: "PostToolUse" }, dir);
    assert.equal(signal().choices, undefined);
    recordSignal("claude", { session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { questions } }, dir);
    assert.equal(signal().choices, undefined);
    assert.equal(signal().state, "running");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex setup adds the todo hook once and keeps other hooks", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfind-codex-setup-"));
  try {
    writeFileSync(join(dir, "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo prior" }] }] } }));
    installCodexHooks(dir);
    installCodexHooks(dir);
    const hooks = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8")).hooks;
    assert.equal(hooks.Stop[0].hooks[0].command, "echo prior");
    assert.equal(hooks.SessionStart.length, 1);
    assert.match(hooks.SessionStart[0].hooks[0].command, /cli\.js' todo --hook$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
