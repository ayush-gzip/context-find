import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

export function codexSocketPath() {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  return process.env.CFIND_CODEX_SOCKET || join(home, "app-server-control", "app-server-control.sock");
}

/** One client connection. Closing it never stops the shared Codex daemon. */
export class CodexRPC {
  private child?: ChildProcessWithoutNullStreams;
  private socket?: WebSocket;
  private next = 0;
  private closed = false;
  private transport: Promise<void>;
  private pending = new Map<number, {
    resolve: (v: any) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  readonly ready: Promise<void>;

  constructor(private event: (method: string, params: any, id?: any) => void) {
    if (process.env.CFIND_CODEX_BIN && !process.env.CFIND_CODEX_SOCKET) {
      // Protocol fixtures use a fake stdio binary, not the user's daemon.
      this.child = spawn(process.env.CFIND_CODEX_BIN, ["app-server", "--listen", "stdio://"]);
      createInterface({ input: this.child.stdout }).on("line", line => this.receive(line));
      this.child.stderr.on("data", () => {});
      this.child.on("error", error => this.fail(error));
      this.child.on("exit", () => this.fail(new Error("Codex connection closed")));
      this.transport = Promise.resolve();
    } else {
      this.socket = new WebSocket(`ws+unix://${codexSocketPath()}:/`, {
        handshakeTimeout: 5000,
        maxPayload: 16 * 1024 * 1024,
      });
      this.transport = new Promise((resolve, reject) => {
        this.socket!.once("open", resolve);
        this.socket!.once("error", reject);
      });
      this.socket.on("message", data => this.receive(String(data)));
      this.socket.on("error", () => this.fail(new Error("Cannot connect to the local Codex server. Start Codex, then reopen this chat.")));
      this.socket.on("close", () => this.fail(new Error("Codex connection closed. Reopen the chat to reconnect.")));
    }
    this.ready = this.call("initialize", {
      clientInfo: { name: "context_find", title: "Context Find", version: "0.2.0" },
      capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: true },
    }).then(() => this.send({ method: "initialized" }));
    this.ready.catch(() => {});
  }
  private receive(line: string) {
    try {
      const m = JSON.parse(line);
      if (m.id != null && !m.method) {
        const pending = this.pending.get(m.id);
        if (!pending) return;
        this.pending.delete(m.id);
        clearTimeout(pending.timer);
        if (m.error) pending.reject(new Error(m.error.message));
        else pending.resolve(m.result);
      } else if (m.method) this.event(m.method, m.params ?? {}, m.id);
    } catch {}
  }
  private send(message: any) {
    if (this.closed) throw new Error("Codex connection is closed");
    const text = JSON.stringify(message);
    if (this.socket) this.socket.send(text);
    else this.child!.stdin.write(text + "\n", error => { if (error) this.fail(error); });
  }
  private fail(error: Error) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear();
    this.event("connection/closed", { message: error.message });
  }
  async call(method: string, params: any = {}): Promise<any> {
    await this.transport;
    if (this.closed) throw new Error("Codex connection is closed");
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  respond(id: any, result: any) { this.send({ id, result }); }
  close() {
    this.fail(new Error("Codex connection closed"));
    this.socket?.close();
    this.child?.kill();
  }
}

/** Maps a Codex thread status to a board state. */
export function loadedState(status: any): string {
  if (status?.type === "active") return status.activeFlags?.length ? "waiting" : "running";
  if (status?.type === "idle") return "idle";
  return "unknown";
}

/** Read-only view of the threads the shared Codex helper holds in memory. The
 *  helper unloads a thread about a minute after its last window closes, so a
 *  loaded thread means a window is open (or just closed). It only lists and reads
 *  threads; it never resumes or subscribes, and it never starts the helper. */
export class CodexLoaded {
  private rpc?: CodexRPC;
  private threads = new Map<string, string>();
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  constructor(private changed: () => void, private every = 3000) {}
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll(), this.every);
    this.timer.unref();
    void this.poll();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.drop();
  }
  /** Thread id to board state, for the threads that are loaded now. */
  states(): ReadonlyMap<string, string> {
    return this.threads;
  }
  private drop() {
    const rpc = this.rpc;
    this.rpc = undefined;
    rpc?.close();
    if (this.threads.size) {
      this.threads = new Map();
      this.changed();
    }
  }
  private set(id: string, state: string | undefined) {
    if (this.threads.get(id) === state) return;
    if (state === undefined) this.threads.delete(id);
    else this.threads.set(id, state);
    this.changed();
  }
  private event(rpc: CodexRPC, method: string, p: any) {
    if (rpc !== this.rpc) return;
    if (method === "connection/closed") this.drop();
    else if (method === "thread/closed") this.set(String(p.threadId), undefined);
    else if (method === "thread/status/changed")
      this.set(String(p.threadId), p.status?.type === "notLoaded" ? undefined : loadedState(p.status));
    else if (method === "thread/started" && p.thread?.id && p.thread.status?.type !== "notLoaded")
      this.set(String(p.thread.id), loadedState(p.thread.status ?? { type: "idle" }));
  }
  private async poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      const stub = process.env.CFIND_CODEX_BIN && !process.env.CFIND_CODEX_SOCKET;
      if (!stub && !existsSync(codexSocketPath())) return this.drop();
      if (!this.rpc) {
        const rpc: CodexRPC = new CodexRPC((m, p) => this.event(rpc, m, p));
        this.rpc = rpc;
      }
      const rpc = this.rpc;
      await rpc.ready;
      const ids: string[] = [];
      let cursor: string | null | undefined;
      do {
        const r = await rpc.call("thread/loaded/list", cursor ? { cursor } : {});
        ids.push(...(r?.data ?? []));
        cursor = r?.nextCursor;
      } while (cursor && ids.length < 1000);
      const next = new Map<string, string>();
      await Promise.all(ids.map(async id => {
        try {
          const r = await rpc.call("thread/read", { threadId: id, includeTurns: false });
          if (r?.thread?.status?.type !== "notLoaded") next.set(id, loadedState(r?.thread?.status));
        } catch {}
      }));
      if (rpc !== this.rpc) return;
      const same = next.size === this.threads.size && [...next].every(([id, v]) => this.threads.get(id) === v);
      this.threads = next;
      if (!same) this.changed();
    } catch {
      this.drop();
    } finally {
      this.busy = false;
    }
  }
}
