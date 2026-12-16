/** Stops idle Claude and Antigravity chats so their process and MCP helpers free memory. A
 *  message or Wake starts a chat again with the same session, in its old pane
 *  when that pane waits at its shell. Busy chats, chats in view, and the 5 most
 *  recent of the rest stay awake. Only the daemon writes sessions.json. */
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Agent } from "./agents.ts";
import type { Spot } from "./live.ts";
import { readRecent } from "./agy.ts";
import { monitorDir, type LiveRecord, type ObservedSession } from "./monitor.ts";

export const KEEP_RECENT = 5,
  IDLE_MS = 10 * 60_000;
const DAY = 24 * 3600_000;

/** awake: its process runs. sleeping: cfind is closing it. asleep: cfind closed
 *  it and can wake it. waking: its resume command was started. closed: it ended
 *  some other way, for example you typed /exit. */
export type RowState = "awake" | "sleeping" | "asleep" | "waking" | "closed";
export interface Row {
  profile: string;
  sid: string;
  cwd: string;
  pid: number;
  procStart: string;
  pane?: string;
  tmuxSession?: string;
  window?: number;
  paneIndex?: number;
  layout?: string;
  /** The shell that ran Claude in the pane, to type the resume command into. */
  shellPid?: number;
  shellStart?: string;
  mode?: string;
  model?: string;
  lastActive: number;
  state: RowState;
  /** When the state last changed. */
  at: number;
  error?: string;
  failures?: number;
  nextTry?: number;
  /** The last check that saw its process. */
  seenAt?: number;
  /** It ended with a Mac restart or a tmux server restart, so Reopen offers it. */
  lost?: boolean;
}

export interface SleeperDeps {
  sessions(): ObservedSession[];
  live(): LiveRecord[];
  held(profile: string, sid: string): number;
  /** The chat is open in a dashboard tab or on a phone. */
  watched(path: string): boolean;
  spots(): Promise<Map<string, Spot>>;
  end(r: LiveRecord): Promise<void>;
  startOf(pid: number): Promise<string>;
  typeInShell(pane: string, pid: number, start: string, words: string[]): Promise<boolean>;
  start(cwd: string, words: string[], session: string | undefined, profile: string, sid: string): void;
  words(profile: string, sid: string, mode?: string, model?: string): string[];
  /** Dashboard agents whose Claude process waits between replies. */
  agents(): Agent[];
  sleepAgent(id: string): void;
  bootTime(): Promise<number>;
  tmuxStart(): Promise<number | undefined>;
  reopen(groups: { session: string; layout?: string; chats: { cwd: string; words: string[] }[] }[]): Promise<void>;
  /** A Claude process already resumes this chat and has not recorded it yet. */
  resuming(profile: string, sid: string): Promise<boolean>;
  now?(): number;
}

const key = (profile: string, sid: string) => `${profile}|${sid}`;

/** From the end of a transcript: the permission mode and model to resume with,
 *  and whether a wakeup or cron job waits, which lives only in the process. */
export function transcriptFacts(path: string, now = Date.now()) {
  if (path.endsWith(".db")) return agyFacts(path, now);
  let text = "";
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size,
        length = Math.min(size, 4 << 20),
        buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      text = buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {}
  let mode: string | undefined,
    model: string | undefined,
    crons = 0,
    wakeAt = 0;
  for (const line of text.split("\n")) {
    const modeLine = line.includes('"permissionMode"'),
      toolLine = line.includes('"assistant"');
    if (!modeLine && !toolLine) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof e.permissionMode === "string" && /^[A-Za-z]{1,30}$/.test(e.permissionMode))
      mode = e.permissionMode;
    if (e.type !== "assistant" || e.isSidechain) continue;
    const m = e.message?.model;
    if (typeof m === "string" && /^claude-[\w.-]+$/.test(m)) model = m;
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b?.type !== "tool_use") continue;
      if (b.name === "CronCreate") crons++;
      else if (b.name === "CronDelete") crons = Math.max(0, crons - 1);
      else if (b.name === "ScheduleWakeup")
        wakeAt = b.input?.stop
          ? 0
          : Date.parse(e.timestamp) + Number(b.input?.delaySeconds ?? 0) * 1000;
    }
  }
  return { mode, model, timers: crons > 0 || wakeAt + 5 * 60_000 > now };
}

/** Antigravity keeps no permission mode in the chat, so only the model and the
 *  timers: its `schedule` tool has no cancel in sight, so a call in the last day counts. */
function agyFacts(path: string, now: number) {
  let model: string | undefined, timers = false;
  try {
    const recent = readRecent(path);
    model = recent.model || undefined;
    timers = recent.steps.some((s) => s.tool?.name === "schedule" && now - s.time < DAY);
  } catch {}
  return { mode: undefined as string | undefined, model, timers };
}

export class Sleeper {
  on = true;
  private rows = new Map<string, Row>();
  private jobs = new Set<string>();
  private ticking = false;
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setInterval>;
  private now: () => number;

  constructor(
    private deps: SleeperDeps,
    private file = join(monitorDir(), "sessions.json"),
  ) {
    this.now = deps.now ?? Date.now;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      this.on = saved.on !== false;
      for (const r of saved.rows ?? []) {
        // The daemon stopped while it started this one; the next check finds it if it runs.
        if (r.state === "waking") r.state = "asleep";
        this.rows.set(key(r.profile, r.sid), r);
      }
    } catch {}
  }

  start(everyMs = 60_000) {
    this.timer = setInterval(() => void this.tick(), everyMs);
    this.timer.unref();
  }
  stop() {
    clearInterval(this.timer);
  }
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  view() {
    return {
      on: this.on,
      /** Chats that a restart closed; Reopen starts them again. */
      lost: [...this.rows.values()].filter((r) => r.lost).length,
      chats: [...this.rows.values()]
        .filter((r) => r.state === "asleep" || r.state === "waking" || r.state === "sleeping")
        .map((r) => ({ profile: r.profile, sid: r.sid, state: r.state, at: r.at, error: r.error })),
    };
  }
  row(profile: string, sid: string): Readonly<Row> | undefined {
    return this.rows.get(key(profile, sid));
  }
  setOn(on: boolean) {
    this.on = on;
    this.save();
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now(),
        sessions = this.deps.sessions(),
        byKey = new Map(sessions.map((s) => [key(s.profile, s.id), s])),
        live = this.terminalLive(byKey),
        spots = await this.deps.spots(),
        restart = { boot: await this.deps.bootTime(), tmux: await this.deps.tmuxStart() },
        starting = new Set<string>();
      for (const [k, r] of this.rows)
        if (r.state === "waking" && now - r.at > 30_000 && (await this.deps.resuming(r.profile, r.sid))) starting.add(k);
      this.reconcile(live, byKey, spots, restart, now, starting);
      if (!this.on) return;
      // Helper agents of a chat write their own transcripts.
      const helping = new Set(
        sessions.filter((s) => s.parent && now - s.updatedAt < IDLE_MS).map((s) => key(s.profile, s.parent!)),
      );
      const chats: { lastActive: number; keep: boolean; nextTry?: number; go: () => Promise<void> }[] = [];
      for (const r of live) {
        const k = key(r.profile, r.sessionId),
          s = byKey.get(k)!,
          row = this.rows.get(k)!,
          spot = r.tmux ? spots.get(r.tmux) : undefined;
        if (row.state !== "awake") continue;
        chats.push({
          lastActive: row.lastActive,
          nextTry: row.nextTry,
          keep:
            r.status !== "idle" ||
            now - row.lastActive < IDLE_MS ||
            this.deps.held(r.profile, r.sessionId) > 0 ||
            !!spot?.onScreen ||
            !!spot?.inMode ||
            helping.has(k) ||
            this.deps.watched(s.path),
          go: () => this.put(r.profile, r.sessionId),
        });
      }
      for (const a of this.deps.agents())
        chats.push({
          lastActive: a.updatedAt,
          keep: now - a.updatedAt < IDLE_MS,
          go: async () => this.deps.sleepAgent(a.id),
        });
      const rest = chats
        .filter((c) => !c.keep)
        .sort((a, b) => b.lastActive - a.lastActive)
        .slice(KEEP_RECENT);
      // One at a time: each waits for its process to end.
      for (const c of rest) if (!(c.nextTry! > now)) await c.go().catch(() => {});
    } finally {
      this.ticking = false;
    }
  }

  /** Starts an asleep chat again. Returns once its resume command runs; the
   *  next check marks it awake when Claude records the session. */
  async wake(profile: string, sid: string) {
    const k = key(profile, sid),
      row = this.rows.get(k);
    if (row?.state === "waking") return;
    if (row?.state === "sleeping") throw new Error("This chat is closing. Try again in a few seconds");
    if (row?.state !== "asleep") throw new Error("This chat is not asleep");
    this.jobs.add(k);
    this.set(row, "waking");
    delete row.error;
    this.save();
    try {
      // One that already starts, for example at a startup question, is not started twice.
      if (await this.deps.resuming(profile, sid)) return;
      const words = this.deps.words(profile, sid, row.mode, row.model),
        here =
          !!row.pane &&
          !!row.shellPid &&
          !!row.shellStart &&
          (await this.deps.typeInShell(row.pane, row.shellPid, row.shellStart, words));
      if (!here) this.deps.start(row.cwd, words, row.tmuxSession, profile, sid);
      row.lastActive = this.now();
    } catch (e) {
      this.set(row, "asleep");
      row.error = (e as Error).message;
      throw e;
    } finally {
      this.jobs.delete(k);
      this.save();
    }
  }

  /** Claude and Antigravity terminal chats with a live process; Codex and print-mode runs are left out. */
  private terminalLive(byKey: Map<string, ObservedSession>) {
    return this.deps
      .live()
      .filter(
        (r) =>
          ["claude", "agy"].includes(byKey.get(key(r.profile, r.sessionId))?.source ?? "") &&
          (!r.kind || r.kind === "interactive") &&
          r.entrypoint !== "sdk-cli",
      );
  }

  private set(row: Row, state: RowState) {
    row.state = state;
    row.at = this.now();
  }

  private reconcile(
    live: LiveRecord[],
    byKey: Map<string, ObservedSession>,
    spots: Map<string, Spot>,
    restart: { boot: number; tmux?: number },
    now: number,
    starting = new Set<string>(),
  ) {
    let changed = false;
    const seen = new Set<string>();
    for (const r of live) {
      const k = key(r.profile, r.sessionId),
        s = byKey.get(k)!,
        row = this.rows.get(k),
        // Messages, not other file writes, count as use.
        lastActive = Math.max(s.lastActive ?? s.updatedAt, r.updatedAt);
      seen.add(k);
      if (!row) {
        this.rows.set(k, {
          profile: r.profile,
          sid: r.sessionId,
          cwd: s.cwd,
          pid: r.pid,
          procStart: r.procStart,
          pane: r.tmux || undefined,
          lastActive,
          state: "awake",
          at: now,
        });
        this.place(this.rows.get(k)!, spots.get(r.tmux), now);
        changed = true;
        continue;
      }
      if (this.jobs.has(k)) continue;
      if (row.state !== "awake" || row.pid !== r.pid || row.pane !== (r.tmux || undefined)) {
        if (row.pid !== r.pid) {
          delete row.failures;
          delete row.nextTry;
        }
        if (row.state !== "awake") {
          this.set(row, "awake");
          delete row.error;
        }
        row.pid = r.pid;
        row.procStart = r.procStart;
        row.pane = r.tmux || undefined;
        changed = true;
      }
      row.cwd = s.cwd;
      row.lastActive = Math.max(row.lastActive, lastActive);
      this.place(row, spots.get(r.tmux), now);
    }
    for (const [k, row] of this.rows) {
      if (seen.has(k) || this.jobs.has(k)) continue;
      if (row.state === "awake" && this.lostToRestart(row, restart)) {
        this.set(row, "asleep");
        row.lost = true;
        delete row.shellPid;
        delete row.shellStart;
      } else if (row.state === "awake") this.set(row, "closed");
      // The daemon stopped while it closed this one.
      else if (row.state === "sleeping") this.set(row, "asleep");
      // Still starting, for example at a question in its terminal: it stays waking.
      else if (row.state === "waking" && now - row.at > 30_000 && !starting.has(k)) {
        this.set(row, "asleep");
        row.error = "Claude did not start. Open its terminal to see why";
      } else if (
        (row.state === "closed" && now - row.at > 7 * DAY) ||
        (row.state === "asleep" && now - row.at > 30 * DAY)
      )
        this.rows.delete(k);
      else continue;
      changed = true;
    }
    // seenAt alone changes each check: saved, but no event for the apps.
    this.save(changed);
  }

  /** Where it runs now, kept after Claude ends so it can come back there. */
  private place(row: Row, spot: Spot | undefined, now: number) {
    row.seenAt = now;
    if (!spot) return;
    row.tmuxSession = spot.session;
    row.window = spot.window;
    row.paneIndex = spot.paneIndex;
    row.layout = spot.layout;
  }

  /** The Mac or the tmux server started again after the chat was last seen. */
  private lostToRestart(row: Row, restart: { boot: number; tmux?: number }) {
    if (!row.seenAt) return false;
    if (restart.boot > row.seenAt) return true;
    return !!row.pane && (!restart.tmux || restart.tmux > row.seenAt);
  }

  /** Starts again the chats that a restart closed: all of them, or the 5 most
   *  recent while sleep is on. The rest stay asleep. Each goes back to its
   *  tmux session and window. */
  async reopenLost() {
    const lost = [...this.rows.values()].filter((r) => r.lost && r.state === "asleep");
    for (const r of lost) delete r.lost;
    const pick = lost
        .sort((a, b) => b.lastActive - a.lastActive)
        .slice(0, this.on ? KEEP_RECENT : undefined),
      groups = new Map<string, { session: string; layout?: string; rows: Row[] }>();
    for (const r of pick) {
      const session = r.tmuxSession ?? "cfind",
        g = groups.get(`${session}\n${r.window}`) ?? { session, layout: r.layout, rows: [] };
      g.rows.push(r);
      groups.set(`${session}\n${r.window}`, g);
    }
    for (const g of groups.values()) g.rows.sort((a, b) => (a.paneIndex ?? 0) - (b.paneIndex ?? 0));
    for (const r of pick) {
      this.jobs.add(key(r.profile, r.sid));
      this.set(r, "waking");
      delete r.error;
    }
    this.save();
    try {
      await this.deps.reopen(
        [...groups.values()].map((g) => ({
          session: g.session,
          layout: g.layout,
          chats: g.rows.map((r) => ({ cwd: r.cwd, words: this.deps.words(r.profile, r.sid, r.mode, r.model) })),
        })),
      );
    } catch (e) {
      // Chats that did not start show the error and can still be woken one by one.
      for (const r of pick) r.error = (e as Error).message;
      throw e;
    } finally {
      for (const r of pick) this.jobs.delete(key(r.profile, r.sid));
      this.save();
    }
    return pick.length;
  }

  /** Not now: the chats stay asleep and can be woken one by one. */
  dismissLost() {
    for (const r of this.rows.values()) delete r.lost;
    this.save();
  }

  /** Closes one chat after checking again that nothing needs it. */
  private async put(profile: string, sid: string) {
    const k = key(profile, sid),
      row = this.rows.get(k)!,
      s = this.deps.sessions().find((x) => x.profile === profile && x.id === sid),
      r = this.deps.live().find((x) => x.profile === profile && x.sessionId === sid),
      now = this.now();
    if (!s || !r || r.pid !== row.pid || r.status !== "idle" || this.deps.held(profile, sid)) return;
    const facts = transcriptFacts(s.path, now);
    if (facts.timers) {
      row.nextTry = now + IDLE_MS;
      return;
    }
    const spot = r.tmux ? (await this.deps.spots()).get(r.tmux) : undefined;
    if (spot?.onScreen || spot?.inMode || this.deps.watched(s.path)) return;
    row.mode = facts.mode;
    row.model = facts.model;
    row.tmuxSession = spot?.session;
    // Claude started from a shell leaves that shell at its prompt.
    const shell = spot && spot.panePid !== r.pid ? spot.panePid : undefined;
    row.shellPid = shell;
    row.shellStart = shell ? await this.deps.startOf(shell) : undefined;
    this.jobs.add(k);
    this.set(row, "sleeping");
    this.save();
    try {
      await this.deps.end(r);
      this.set(row, "asleep");
      delete row.failures;
      delete row.nextTry;
      delete row.error;
    } catch (e) {
      this.set(row, "awake");
      row.failures = (row.failures ?? 0) + 1;
      row.nextTry = this.now() + IDLE_MS * 2 ** Math.min(row.failures, 4);
      row.error = (e as Error).message;
    } finally {
      this.jobs.delete(k);
      this.save();
    }
    // A message came while it closed: start it again so the message is read.
    if (row.state === "asleep" && this.deps.held(profile, sid)) await this.wake(profile, sid).catch(() => {});
  }

  private save(emit = true) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + ".tmp";
    writeFileSync(temp, JSON.stringify({ on: this.on, rows: [...this.rows.values()] }, null, 2) + "\n", {
      mode: 0o600,
    });
    renameSync(temp, this.file);
    if (emit) for (const fn of this.listeners) fn();
  }
}
