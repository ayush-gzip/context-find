/**
 * Local transcript search on a worker thread, so scanning never blocks the daemon.
 *
 * One worker runs one query at a time. Equal queries that are in flight share one
 * result, a query nobody waits for any more is dropped before it starts, and
 * only a few different queries may wait; past that a search is refused.
 */
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { storeRoots, type Session } from "./store.ts";
import type { WorkerRequest } from "./searchworker.ts";

export const MAX_QUEUED_SEARCHES = 8;

export class SearchBusyError extends Error {
  constructor() {
    super("Too many searches waiting. Try again in a moment");
  }
}

interface Job {
  key: string;
  query: string;
  waiters: number;
  started: boolean;
  promise: Promise<Session[]>;
  resolve: (rows: Session[]) => void;
  reject: (error: Error) => void;
}

export class LocalSearch {
  private worker?: Worker;
  private queue: Job[] = [];
  private active?: Job & { id: number };
  private jobs = new Map<string, Job>();
  private nextId = 1;

  /** Rows for a query. Rejects with an AbortError when `signal` fires first. */
  search(query: string, signal?: AbortSignal): Promise<Session[]> {
    const roots = storeRoots(), key = JSON.stringify([query, roots]);
    let job = this.jobs.get(key);
    if (!job) {
      if (this.queue.length >= MAX_QUEUED_SEARCHES) return Promise.reject(new SearchBusyError());
      let resolve!: Job["resolve"], reject!: Job["reject"];
      const promise = new Promise<Session[]>((a, b) => ((resolve = a), (reject = b)));
      job = { key, query, waiters: 0, started: false, promise, resolve, reject };
      this.jobs.set(key, job);
      this.queue.push(job);
      this.pump();
    }
    job.waiters++;
    const mine = job;
    return new Promise<Session[]>((resolve, reject) => {
      let done = false;
      const leave = (error?: Error) => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        if (error) {
          if (--mine.waiters === 0) this.drop(mine);
          reject(error);
        }
      };
      const onAbort = () => leave(Object.assign(new Error("search cancelled"), { name: "AbortError" }));
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      mine.promise.then(
        (rows) => (done || (leave(), resolve(rows))),
        (error) => (done || (leave(), reject(error))),
      );
    });
  }

  /** Fills the worker's cache in the background. */
  warm(): void {
    this.spawn().postMessage({ kind: "warm", roots: storeRoots() } satisfies WorkerRequest);
  }

  close(): void {
    const worker = this.worker;
    this.worker = undefined;
    // terminate() while the worker is still loading can crash node, so it is asked to leave.
    worker?.removeAllListeners();
    worker?.on("error", () => {});
    // The process waits for the worker to leave: exiting while it loads can crash node.
    worker?.ref();
    worker?.postMessage({ kind: "close" } satisfies WorkerRequest);
    this.fail(new Error("search stopped"));
  }

  private drop(job: Job): void {
    if (job.started) return;
    this.queue = this.queue.filter((j) => j !== job);
    this.jobs.delete(job.key);
  }

  private pump(): void {
    if (this.active) return;
    const job = this.queue.shift();
    if (!job) return;
    job.started = true;
    const id = this.nextId++;
    this.active = Object.assign(job, { id });
    this.spawn().ref();
    this.worker!.postMessage({ kind: "search", id, query: job.query, roots: storeRoots() } satisfies WorkerRequest);
  }

  private finish(id: number, rows?: Session[], error?: Error): void {
    const job = this.active;
    if (!job || job.id !== id) return;
    this.active = undefined;
    this.jobs.delete(job.key);
    if (error) job.reject(error); else job.resolve(rows!);
    this.pump();
    if (!this.active) this.worker?.unref();
  }

  private fail(error: Error): void {
    const running = this.active;
    this.active = undefined;
    for (const job of [...(running ? [running] : []), ...this.queue]) {
      this.jobs.delete(job.key);
      job.reject(error);
    }
    this.queue = [];
  }

  private spawn(): Worker {
    if (this.worker) return this.worker;
    const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js",
      worker = new Worker(fileURLToPath(new URL(`./searchworker${ext}`, import.meta.url)));
    worker.on("message", (m: { id: number; rows?: Session[]; error?: string }) =>
      this.finish(m.id, m.rows, m.error === undefined ? undefined : new Error(m.error)));
    const lost = (error: Error) => {
      if (this.worker === worker) this.worker = undefined;
      this.fail(error);
    };
    worker.on("error", lost);
    worker.on("exit", (code) => lost(new Error(`search worker stopped (${code})`)));
    // After the listeners: adding a message listener takes a reference again.
    worker.unref();
    this.worker = worker;
    return worker;
  }
}

export const localSearch = new LocalSearch();
