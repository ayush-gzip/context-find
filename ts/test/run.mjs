import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";

// Antigravity chats are SQLite files, and Node 20 has no node:sqlite.
const needSqlite = isBuiltin("node:sqlite") ? [] : ["agy.test.ts", "agy_live.test.ts", "agy_tmux.test.ts"];
if (needSqlite.length) console.log(`Skipped, they need Node 22: ${needSqlite.join(", ")}`);
const tests = readdirSync(new URL("./", import.meta.url))
  .filter((name) => name.endsWith(".test.ts") && !needSqlite.includes(name))
  .sort()
  .map((name) => fileURLToPath(new URL(name, import.meta.url)));
const result = spawnSync(process.execPath, [
  "--loader", fileURLToPath(new URL("./typescript-loader.mjs", import.meta.url)),
  "--test", ...tests,
], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
