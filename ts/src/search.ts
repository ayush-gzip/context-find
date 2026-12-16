/**
 * Local results immediately, remote hosts folded in as they answer.
 *
 * A sleeping machine costs an ssh timeout. Waiting for that before drawing
 * anything makes the tool look hung, so each host resolves independently and
 * the interface is told to redraw when one lands.
 */
import { type Session } from "./store.ts";
import { localSearch, type LocalSearch } from "./searchpool.ts";
import { hostDisplayName, searchRemoteTranscripts } from "./remote.ts";
import { debug } from "./debug.ts";

type HostError = [host: string, message: string];

export type SearchScope = "local" | "remote" | "all";
export interface SearchOptions {
  scope?: SearchScope;
  /** Stops the local wait and kills the ssh children. */
  signal?: AbortSignal;
  local?: LocalSearch;
}

export class Search {
  sessions: Session[] = [];
  errors: HostError[] = [];
  pending: string[];
  private readonly done: Promise<void>;
  private listeners: (() => void)[] = [];

  constructor(query = "", allHosts: string[] = [], onUpdate: () => void = () => {}, options: SearchOptions = {}) {
    const { scope = "all", signal, local = localSearch } = options,
      hosts = scope === "local" ? [] : allHosts;
    this.pending = hosts.map(hostDisplayName);
    if (onUpdate) this.listeners.push(onUpdate);
    debug(`search started: scope ${scope}, ${hosts.length} remote hosts`);

    const localDone = scope === "remote"
      ? Promise.resolve()
      : local.search(query, signal).then((rows) => {
          this.sessions = [...this.sessions, ...rows].sort((a, b) => b.mtime - a.mtime);
          debug(`local search returned ${rows.length} results`);
          this.notify();
        });
    const remoteDone = Promise.all(
      hosts.map(async (spec) => {
        const label = hostDisplayName(spec);
        try {
          const rows = await searchRemoteTranscripts(spec, query, signal);
          this.sessions = [...this.sessions, ...rows].sort((a, b) => b.mtime - a.mtime);
          debug(`${label}: remote search returned ${rows.length} results`);
        } catch (error) {
          // one unreachable host must not fail the run
          this.errors = [...this.errors, [label, (error as Error).message]];
          debug(`${label}: remote search failed`);
        } finally {
          this.pending = this.pending.filter((name) => name !== label);
          this.notify();
        }
      }),
    ).then(() => {
      debug(`remote searches completed: ${hosts.length - this.errors.length} succeeded, ${this.errors.length} failed`);
    });
    this.done = Promise.all([localDone, remoteDone]).then(() => {});
    this.done.catch(() => {});
  }

  subscribe(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* ignore error from listener */
      }
    }
  }

  wait(): Promise<void> {
    return this.done;
  }
}
