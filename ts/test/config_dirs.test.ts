import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { projectsRoots, setExtraConfigDirs } from "../src/store.ts";

/** A HOME holding the default ~/.claude store and a second store beside it. */
function twoStores(): { home: string; personal: string } {
  const home = mkdtempSync(join(tmpdir(), "cfind-stores-"));
  const personal = join(home, ".claude-personal");
  const write = (config: string, slug: string, cwd: string, sid: string, text: string) => {
    const dir = join(config, "projects", slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, sid + ".jsonl"),
      JSON.stringify({ type: "user", cwd, gitBranch: "main", message: { content: text } }) + "\n");
  };
  write(join(home, ".claude"), "-w-work", "/w/work", "work-sid", "work session");
  write(personal, "-w-home", "/w/home", "home-sid", "personal session");
  return { home, personal };
}

function withEnv(env: Record<string, string | undefined>, body: () => void): void {
  const saved = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    body();
  } finally {
    setExtraConfigDirs([]);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function cli(home: string, args: string[], env: Record<string, string> = {}) {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, "no-codex"), ...env,
  };
  if (!("CLAUDE_CONFIG_DIR" in env)) delete childEnv["CLAUDE_CONFIG_DIR"];
  return spawnSync(process.execPath, ["dist/cli.js", "--list-machines", ...args],
    { encoding: "utf8", env: childEnv });
}

test("extra config dirs are searched between CLAUDE_CONFIG_DIR and ~/.claude", () => {
  const { home, personal } = twoStores();
  try {
    withEnv({ HOME: home, CLAUDE_CONFIG_DIR: undefined }, () => {
      assert.deepEqual(projectsRoots(), [join(home, ".claude", "projects")]);
      setExtraConfigDirs([personal]);
      assert.deepEqual(projectsRoots(),
        [join(personal, "projects"), join(home, ".claude", "projects")]);
    });
    withEnv({ HOME: home, CLAUDE_CONFIG_DIR: personal }, () => {
      setExtraConfigDirs([personal, join(home, ".claude")]);
      assert.deepEqual(projectsRoots(),
        [join(personal, "projects"), join(home, ".claude", "projects")]);
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("--extra-dir without a projects folder warns and the command still runs", () => {
  const { home } = twoStores();
  const missing = join(home, "no-such-store");
  try {
    const out = cli(home, ["--extra-dir", missing]);
    assert.equal(out.status, 0, out.stderr);
    assert.ok(out.stderr.includes(`! --extra-dir ${missing}: no projects folder, skipped`), out.stderr);
    assert.ok(out.stdout.includes("this machine"), out.stdout);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("P6: --extra-dir is saved for later daemon starts; launchd gets the store settings", async () => {
  const { home } = twoStores();
  const other = join(home, "other-store");
  mkdirSync(join(other, "projects", "-w-other"), { recursive: true });
  writeFileSync(join(other, "projects", "-w-other", "other-sid.jsonl"),
    JSON.stringify({ type: "user", cwd: "/w/other", gitBranch: "main", message: { content: "zebra-marker session" } }) + "\n");
  const data = join(home, "data");
  const { saveExtraDirs, savedExtraDirs, launchdEnv } = await import("../src/service.ts");
  try {
    withEnv({ HOME: home, CFIND_DATA_DIR: data }, () => {
      assert.deepEqual(savedExtraDirs(), []);
      // A folder that does not exist is not saved.
      assert.deepEqual(saveExtraDirs([other, join(home, "missing")]), [other]);
      assert.deepEqual(savedExtraDirs(), [other]);
      assert.equal(statSync(join(data, "config.json")).mode & 0o777, 0o600);
    });
    const env = launchdEnv({ PATH: "/bin", CLAUDE_CONFIG_DIR: "/c", CFIND_DATA_DIR: "/d", CODEX_HOME: "/x", SECRET: "s" });
    assert.deepEqual(env, { PATH: "/bin", CODEX_HOME: "/x", CLAUDE_CONFIG_DIR: "/c", CFIND_DATA_DIR: "/d" });

    // A daemon started without --extra-dir (as launchd does) still reads the saved store.
    const port = 40000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, ["dist/cli.js", "service", "run", "--port", String(port)], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CFIND_DATA_DIR: data, CODEX_HOME: join(home, "no-codex"), CLAUDE_CONFIG_DIR: "" },
      stdio: "ignore",
    });
    try {
      let token = "";
      for (let i = 0; i < 100 && !token; i++) {
        await new Promise((r) => setTimeout(r, 100));
        try {
          token = JSON.parse(readFileSync(join(data, "service.json"), "utf8")).token;
        } catch {}
      }
      assert.ok(token, "the daemon started");
      const rows = await (await fetch(`http://127.0.0.1:${port}/api/search?q=zebra-marker&t=${token}`)).json();
      assert.deepEqual(rows.sessions.map((s: any) => s.cwd), ["/w/other"]);
    } finally {
      child.kill();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
