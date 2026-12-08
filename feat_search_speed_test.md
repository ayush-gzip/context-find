# feat_search_speed test record (audit findings P1-P4)

Date: 2026-11-06. Code: `ts/src/searchworker.ts`, `ts/src/searchpool.ts` (new), `ts/src/store.ts`,
`ts/src/search.ts`, `ts/src/remote.ts`, `ts/src/web.ts` (search and chat routes, pool close),
`ts/src/conversation.ts`, `ts/src/chatfeed.ts`, `ts/src/dashboard/dashboard.js` (search fetch only).
Tests: `ts/test/search_speed.test.ts` (made-up data only).

## Design
- Local search runs in a `node:worker_threads` worker (`searchworker.ts`). The main thread
  (`LocalSearch` in `searchpool.ts`) sends `{query, roots}`; roots come from `storeRoots()`
  (`projectsRoots()` incl. `--extra-dir` and `CLAUDE_CONFIG_DIR`, `codexRoots()` incl. `CODEX_HOME`),
  sent with every query because the worker has no main-thread module state.
- One query runs at a time. Equal in-flight queries (same query and roots) share one job. At most
  `MAX_QUEUED_SEARCHES` (8) different queries wait; the next one is refused (HTTP 429). A queued job
  whose last waiter aborted is dropped before it starts. A running scan cannot be interrupted; its
  result is discarded.
- Cache (worker only): per file, committed message text up to the last newline, byte offset, inode,
  size, mtime, first-256-byte fingerprint. Same inode + larger size + same fingerprint: only the new
  bytes are parsed. A final line without a newline counts if it is valid JSON, but is parsed again
  next time (not committed). Smaller, new inode, mtime change at the same size, or other fingerprint:
  full re-read. Header is kept on append unless it was still "(no prompt text)" or missing.
- `/api/search?scope=local|remote`, none = old merged behavior. Unknown scope = 400. Client
  disconnect aborts an AbortSignal: queued local job dropped, ssh children get SIGKILL
  (`runRemoteAgent(..., signal)`).
- Dashboard: submit fires `scope=local` and `scope=remote` together, draws local rows when they land,
  merges remote rows later; a new submit or Clear aborts the old fetches and a stale response is ignored.
- P4: `ConversationReader.load()` reads the first view in 1 MB slices with `setImmediate` between them.
  `ChatFeeds.prime(path)` runs it once per feed (shared promise); `/api/conversation` and
  `/api/chat-events` call it before `view()`/`subscribe()`. Later updates stay the sync incremental path.
- Server close calls `localSearch.close()`; the worker is asked to close its port and the process
  waits for it (terminating a worker that is still loading crashed node in tests).

## Run
```
cd ts && npm run build
node --loader ./test/typescript-loader.mjs --test test/search_speed.test.ts
node --loader ./test/typescript-loader.mjs --test test/golden.test.ts test/store.test.ts
```
The ssh-cancel and scope=remote tests import `../dist/web.js` (needs `npm run build`, because
`store.py` is sent over ssh and only sits next to `dist/`). They put a fake `ssh` script first on PATH.

## Cases (expected = actual unless noted)
| Case | Result |
|---|---|
| Worker rows equal direct `searchLocalTranscripts` (path, summary, cwd, branch, sid, mtime, order) for 5 queries incl. case change, empty, no match; extra-dir, CODEX_HOME and CLAUDE_CONFIG_DIR stores reach the worker | pass |
| Appended bytes parsed only: prefix bytes changed after the fingerprint, then append, old text still found, changed text not found | pass |
| Last line without newline counts once, not twice after its newline arrives | pass |
| File truncated, replaced by rename (new inode, larger), both re-read from start | pass |
| Header refreshed when the first real prompt arrives in appended bytes | pass |
| Two equal queries = one worker job (`nextId` 2) | pass |
| 9th distinct queued query refused with `SearchBusyError` | pass |
| Aborted queued query rejected with AbortError and never sent to the worker | pass |
| One of two sharers aborts, the other still gets rows | pass |
| `scope=local`: rows only, `errors: []`, `pending: []`, no ssh process started | pass |
| Bad scope = 400 | pass |
| `scope=remote` with a hanging fake ssh: client aborts, ssh pid dead within 5 s | pass |
| `scope=remote` with failing fake ssh: no sessions, `errors[0].host`, no `pending` key; no scope: local row + 1 error | pass |
| First open of a 40 MB made-up chat: timers run during load, no stall over 500 ms, message count + omitted = 20000 | pass |
| Existing: golden, store, livestream, conversation, dashboard_api, devices, iphone_contract, security_and_fixes, config_dirs | pass (golden, store, security_and_fixes, livestream, conversation, dashboard_api, devices, iphone_contract, config_dirs, monitor, remote: 98 tests). `store.test.ts` debug test updated to the new debug lines |
| `devices.test.ts` A3 exits by itself 5 of 5 runs after the pool close fix | pass |

## Numbers (real corpus, own process, temp CFIND_DATA_DIR, no remote hosts, script not kept in repo)
Bench starts `createWebServer([])`, runs a rare query (no match) cold, fetches `/api/workspace` 20 ms
after it started, then repeats. "old" = the same scan called directly on the main thread.

| Measure | Main thread (old path) | Worker (new) |
|---|---|---|
| Cold rare query, event loop stall | 2506 ms | 2 ms |
| Cold rare query, total | about 2.5 s | 2712 ms |
| `/api/workspace` during cold scan | blocked until scan ended | 4 ms |
| Warm rare query (3 runs) | 30/25/24 ms | 30/27/29 ms |
| Warm common query `cfind` (3 runs) | 71/34/33 ms | 73/37/35 ms |
| Loop lag during warm common search | 254 ms | 2 ms |
| `/api/workspace` during warm common search | 2 ms | 2 ms |
| Process RSS after run | 447 MB | 382 MB |

The "old" column is the cached store code from this tree run on the main thread, not the commit of
the audit. Warm results come from memory, so they are equal. The gain is the stall: the daemon
keeps answering during a cold scan or a re-read.
Not measured: growth re-read of a 100-360 MB live file (covered by the appended-bytes test only),
chat first-open time on a real 300 MB file, a remote host.

## Known limits
- A running scan cannot be cancelled; a client that leaves only stops queued work.
- A file rewritten in place with a larger size and the same first 256 bytes looks like an append.
- A replaced chat file (reset) is re-read on the sync path, not in slices.
- Worker memory holds message text for all files (about 1% of transcript bytes), as before in the main thread.

## Rerun before touching this area
`search_speed.test.ts`, `store.test.ts`, `golden.test.ts`, `livestream.test.ts`, `conversation.test.ts`,
`devices.test.ts` (A3 must exit by itself), `dashboard_api.test.ts`.

Note: an unref'd worker is ref'd only while a job runs; otherwise a test process that never closes the pool hung, or exited before the answer.

## Live daemon after the restart (2026-11-06, lead)

`launchctl kickstart -k`, then on port 4319 with the user's one remote host:

| Measure | Before (same day, old code) | After |
|---|---|---|
| Rare query | 1.24 s (local + remote in one answer) | `scope=local` 0.06 s, `scope=remote` 0.81 s |
| `cfind` | 0.39 s | `scope=local` 0.07 s, `scope=remote` 0.40 s |
| `/api/workspace` during a search | 167 ms | 1 ms |
| Dashboard search in headless Chrome | not measured | 84 ms to local rows |
| Daemon RSS | 388 MB | about 725 MB during the first warm-up, 458 MB after |

Headless Chrome on the live page: no console or content policy errors on Overview,
Sessions, Agents, Usage and Settings; a chat opened with 90 messages.
