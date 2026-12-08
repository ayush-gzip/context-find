import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** What a chat process must not inherit: the ids of the chat that started the daemon. */
const SCRUB = /^(CLAUDE|ANTHROPIC)/;
const CHAT_VARS = ["CODEX_THREAD_ID", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN"];

export function agyBin() {
  const name = process.env["CFIND_AGY_BIN"] ?? "agy";
  if (name.includes("/")) return name;
  const dirs = [...(process.env["PATH"] ?? "").split(":"), join(homedir(), ".local", "bin")];
  return dirs.map((d) => join(d, name)).find((p) => existsSync(p)) ?? name;
}

/** An agent request that cfind answers (a permission or a question). */
export type AcpRequestHandler = (method: string, params: any) => Promise<any>;

export class AcpError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

/** One `agy acp` process: newline-delimited JSON-RPC 2.0 on stdio. It serves
 *  many sessions. cfind advertises no fs or terminal client methods, so agy runs
 *  its own tools. */
export class AcpClient {
  private child?: ChildProcessWithoutNullStreams;
  private next = 0;
  private closed = false;
  private pending = new Map<number, {
    resolve: (v: any) => void;
    reject: (e: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }>();
  private warned = new Set<string>();
  stderr = "";
  info: any;
  authMethods: any[] = [];
  readonly ready: Promise<void>;

  /** `store` is the app data folder, such as ~/.gemini/antigravity-cli. */
  constructor(
    readonly store: string,
    private notify: (method: string, params: any) => void,
    private request: AcpRequestHandler,
    private closedBy: (message: string) => void,
  ) {
    const env: Record<string, string | undefined> = { ...process.env };
    for (const k of Object.keys(env)) if (SCRUB.test(k)) delete env[k];
    for (const k of CHAT_VARS) delete env[k];
    // Tells cfind's hook for this process that no terminal chat is open.
    env["CFIND_ACP"] = "1";
    // agy takes the store as a name under the gemini folder.
    const child = spawn(agyBin(), [
      "acp",
      "--gemini-dir", dirname(store),
      "--app-data-dir", basename(store),
    ], { env: env as NodeJS.ProcessEnv });
    this.child = child;
    createInterface({ input: child.stdout }).on("line", (line) => this.receive(line));
    child.stderr.on("data", (d) => { this.stderr = (this.stderr + d.toString()).slice(-4000); });
    child.stdin.on("error", () => {});
    child.on("error", (e) => this.fail(new Error(e.message)));
    child.on("exit", (code) => this.fail(new Error(this.stderr.trim() || `Antigravity exited (${code})`)));
    this.ready = this.call("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "context_find", title: "Context Find", version: "0.2.0" },
      // No fs or terminal: agy uses its own tools. Forms are answered by the user.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
    }, 15000).then((r) => {
      this.info = r?.agentInfo;
      this.authMethods = r?.authMethods ?? [];
      return r;
    });
    this.ready.catch(() => {});
  }
  private receive(line: string) {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m == null || typeof m !== "object") return;
    if (m.method) {
      if (m.id == null) {
        try { this.notify(m.method, m.params ?? {}); } catch {}
        return;
      }
      Promise.resolve()
        .then(() => this.request(m.method, m.params ?? {}))
        .then((result) => this.write({ jsonrpc: "2.0", id: m.id, result: result ?? {} }))
        .catch((e) => this.write({
          jsonrpc: "2.0", id: m.id,
          error: { code: e?.code ?? -32601, message: String(e?.message ?? "Method not found") },
        }));
      return;
    }
    if (m.id == null) return;
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (p.timer) clearTimeout(p.timer);
    if (m.error) p.reject(new AcpError(String(m.error.message ?? "Request failed"), m.error.code));
    else p.resolve(m.result);
  }
  private write(message: any) {
    if (this.closed || !this.child) return;
    // A stalled agent must not make the daemon buffer without bound.
    if (this.child.stdin.writableLength > 64 * 1024 * 1024) {
      this.fail(new Error("Antigravity is not reading its input"));
      this.child.kill();
      return;
    }
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }
  private fail(error: Error) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    this.closedBy(error.message);
  }
  /** Logs an unknown update kind once per kind. */
  unknown(kind: string) {
    if (this.warned.has(kind)) return;
    this.warned.add(kind);
    console.error(`[acp] ignoring update kind "${kind}"`);
  }
  /** A prompt has no timeout: a turn can run for hours. */
  call(method: string, params: any = {}, timeoutMs: number | null = 30000): Promise<any> {
    if (this.closed) return Promise.reject(new Error("Antigravity connection is closed"));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs == null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }
  notification(method: string, params: any = {}) {
    this.write({ jsonrpc: "2.0", method, params });
  }
  get alive() { return !this.closed; }
  close() {
    this.fail(new Error("Antigravity connection closed"));
    this.child?.kill();
  }
}

/** True for the error agy returns when nobody is signed in. */
export const authRequired = (e: any) => e?.code === -32000 || /authentication required/i.test(String(e?.message));

/** One text line of ACP content, whatever block it is. */
export function blockText(c: any): string {
  if (!c) return "";
  if (Array.isArray(c)) return c.map(blockText).filter(Boolean).join("\n");
  if (c.type === "content") return blockText(c.content);
  if (c.type === "diff") return `${c.path ?? ""}\n${c.newText ?? ""}`;
  if (c.type === "terminal") return "";
  if (typeof c.text === "string") return c.text;
  if (c.type === "image") return "";
  if (c.type === "resource" || c.type === "resource_link") return c.resource?.text ?? c.uri ?? c.name ?? "";
  return "";
}

/** Plan entries as markdown task lines. */
export const planText = (entries: any[]) =>
  (entries ?? []).map((e) => `- [${e?.status === "completed" ? "x" : e?.status === "in_progress" ? "~" : " "}] ${e?.content ?? ""}`).join("\n");
