/** Runs in a worker thread: owns the search cache and does all transcript scanning. */
import { parentPort } from "node:worker_threads";
import { searchLocalTranscripts, warmSearch, type StoreRoots } from "./store.ts";

export type WorkerRequest =
  | { kind: "search"; id: number; query: string; roots: StoreRoots }
  | { kind: "warm"; roots: StoreRoots }
  | { kind: "close" };

parentPort?.on("message", (message: WorkerRequest) => {
  if (message.kind === "close") {
    parentPort!.close();
    return;
  }
  if (message.kind === "warm") {
    void warmSearch(message.roots);
    return;
  }
  try {
    const rows = searchLocalTranscripts(message.query, undefined, message.roots);
    parentPort!.postMessage({ id: message.id, rows });
  } catch (error) {
    parentPort!.postMessage({ id: message.id, error: (error as Error).message });
  }
});
