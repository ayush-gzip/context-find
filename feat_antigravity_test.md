# Antigravity (agy) support: test notes

## 2026-11-30 Antigravity phase 1: read path

Scope: read only. Live hooks, tmux control, sending and ACP agents are not built (agents.ts still treats any non-codex profile as Claude in the write path).

### What was built
- `ts/src/agy.ts` (new): protobuf wire decoder, step decoder, read-only SQLite open, store discovery, summaries and request (gen_metadata) readers.
- `src/context_find/store.py`: same rules, stdlib only (`_agy_*`, `agy_roots`, `_render_agy`, `_within_roots` accepts `<store>/conversations` only).
- `ts/src/store.ts`: source `agy`, `StoreRoots.agy`, discovery, header, search text, plain render, counts.
- `ts/src/conversation.ts`: `Parser(source)`, `agyStep`, `rewind`, agy branch of `ConversationReader` (re-reads from the first step that was not final).
- `ts/src/monitor.ts`: profiles `agy` (Antigravity CLI) and `agy-app` (Antigravity), `collectAgy`/`readAgy` (title, model, tokens per request, state, parent, ask, `cfind title`).
- `remote.ts` accepts "agy"; `terminal.ts`, `cli.ts`, `web.ts` `/api/machines`, `dashboard.js` get an agy count column and agy icon/name/colors; `paths.ts` deny list and WRITES; `todo.ts` and web todo accept agy chats; `agents.ts accounts()` does not run `claude auth` for agy.

### Environment
- `ANTIGRAVITY_GEMINI_DIR` (default `~/.gemini`), stores `antigravity-cli` and `antigravity`; `ANTIGRAVITY_APP_DATA_DIR` adds one. A store counts when it has `conversations/*.db`.
- Never writes to the store. With a `-wal` beside the db, db, -wal and -shm are copied to a temp dir and read there; else `file:<abs>?immutable=1`.

### Commands
```sh
cd ts && unset TMUX TMUX_PANE && npm run build && npm test
node --loader ./test/typescript-loader.mjs --test test/agy.test.ts test/golden.test.ts
```

### Cases (all synthetic: `ts/test/agy_fixture.ts` builds stores with the real table layout)
| Case | Expected | Actual |
| --- | --- | --- |
| Stores, env override, empty store ignored, counts | 2 stores, 3 with env | pass |
| Profiles | `agy` / `agy-app` with labels | pass |
| Search | user, agent, command lines match; output, thinking, system text do not | pass |
| TS and Python scan, header, counts | identical rows, incl. a chat with a live WAL | pass |
| TS and Python render (3 widths x showAll x ascii x 4 chats) | identical | pass |
| Reader | messages, tool rows with output, error, images (max 4), ask card, title note, links on write tools, approval note | pass |
| WAL writer open | rows only in the log are shown; no new file beside the db (TS and Python) | pass |
| Live update | a running step finishing and a new reply return only those messages | pass |
| Monitor | title order (`cfind title` > summary > checkpoint > prompt), model, tokens as per-request deltas, state, parent, no double count after restart | pass |
| Remote validate | "agy" accepted, unknown still claude | pass |
| Deny list | oauth*, *credentials*, *token*, hub_*.json, accounts*.json, installation_id, daemon/ blocked | pass |
| Remote `--render` | store chats ok, `conversation_summaries.db` and other files refused | pass |
| Truncated protobuf | does not throw | pass |

### Field map: confirmed or corrected against the descriptors
- Confirmed: Step 1/4/5/31/56/147; 19.2 user text (19.1 absent in all real chats); 20.1 agent text; 140.1 args pairs; 140.2.1 tool output; metadata 5.1 created_at, 5.4 tool call; 23 checkpoint 30.10 title; gen_metadata 1.4 usage 2/3/4/5/9, 1.19, 1.21; trajectory 2, 5, 7; ImageData 1 base64, 2 mime, 3 caption, 4 uri; images are 19.5.
- Corrected: legacy RUN_COMMAND command line is 28.23 (28.25 proposed, 28.1 command); its output is 28.21.1; VIEW_FILE path 14.1 and content 14.4; LIST_DIRECTORY path 15.1 and children 15.2; CODE_ACTION text is 10.26 description.
- The summaries db of one store also holds rows for chats of the other store (looked up by conversation_id).

### Known gaps and notes
- `store.ts` `wrap()` and Python `textwrap.wrap` already differ on real text (22 of 25 real Claude transcripts differ at width 100, 18 of 23 agy chats). Golden fixtures avoid hyphens and odd whitespace. Not changed here.
- Token buckets use the file time as the day, since gen_metadata has no time. Old chats land on the day of their last change on first read.
- `total()` in dashboard.js counts agy cache tokens like Claude (cache fields are added); unknown whether agy input already includes cached tokens.
- chatfeed watches the db file only; a change that lands only in the -wal is caught by the 1 s poll.
- Not run: real agy, hooks, tmux, daemon restart, model calls, the Swift apps.

## 2026-11-30 Antigravity phase 2: live chats

Scope: a terminal `agy` chat in tmux gets the live features of a Claude terminal chat. Dashboard agents over ACP are phase 3: creating one on an agy profile fails with "Antigravity agents start in a terminal".

### What was built
- `ts/src/agyhook.ts` (new): the hook agy runs per event. Writes `<dataDir>/live/<pid>.json` (kind interactive, profile, sessionId, pid, procStart, tmux, status, updatedAt). pid = nearest ancestor whose command is `agy` (one `ps -A -o pid=,ppid=,lstart=,command=`). Status: SessionStart idle, PreInvocation/PreToolUse/PostToolUse/PostInvocation busy, Stop idle, or `shell` when `fullyIdle` is false (turn over, background task runs, prompt takes input, like Claude). SessionStart drops records of dead pids or reused pids, and prints the todo context as `injectSteps`. Any error prints `{}`, exit 0. Also reachable as `cfind hook agy`; hooks.json calls the script directly (about 60 ms against about 250 ms through cli.js).
- `collector.ts installAgyHooks`: merges the entry `cfind` into `<ANTIGRAVITY_GEMINI_DIR or ~/.gemini>/config/hooks.json` (SessionStart, PreToolUse with matcher `*`, PreInvocation, Stop; timeout 5). Keeps other entries and the indent, `hooks.json.cfind-backup` on the first change, idempotent, refuses a file that is not a JSON object. `service.ts install` calls it when any agy store exists; `launchdEnv` passes ANTIGRAVITY_GEMINI_DIR and ANTIGRAVITY_APP_DATA_DIR.
- `monitor.ts`: `agyProfile()` (shared with the hook); `liveRecords()` marks an agy chat `waiting` when its own file has a step waiting for approval (the hook cannot see it, so `ready()` in live.ts refuses typing); records in `<dataDir>/live` are checked against the process start time (cached 30 s), since a reused pid used to keep a chat open.
- `live.ts`: `isAgy`; `resumeCommand()` regex (claude `--resume`, agy `--conversation|--resume|-r`); stop = Escape only; exit = Ctrl+D twice (agy exits only when the box is empty, so a draft is never lost; error "Text may wait in its input box"); `send-now` and menu answering refuse for agy.
- `agents.ts`: create on agy refused; `login`, `commands` (empty list) branch on source; `resumeWords`/`resumeInTerminal` build `agy --conversation <sid> [--mode m]` (`-i` before the first message); `CFIND_AGY_BIN`; `env -u` for the per-chat variables of Claude, Codex and agy (CSRF token never read); Claude's terminal also unsets the ANTIGRAVITY_* chat variables; the line-519 bug fixed (checked the profile id, now the source). `--model` is not passed: agy records display names such as "Gemini 3.1 Pro (High)".
- `sleeper.ts`: agy chats are included; facts for a `.db` path (latest model; a `schedule` tool call in the last 24 h counts as a pending timer); wake words come from `resumeWords`.
- `todo.ts currentChat`: `ANTIGRAVITY_CONVERSATION_ID` first, so `cfind ask/title/todo` attach to the chat. The profile is not needed there (a chat is source and id).
- `web.ts`/`dashboard.js`: outbox "send now" skips the Claude key for agy; held-message notes name the tool ("Waiting until Antigravity finishes"); no "Send now" button for agy; composer hint for agy.

### agy TUI facts (agy 1.5.20, public CLI reference, signed-out TUI in a scratch tmux with a fake HOME)
- Esc and Ctrl+C interrupt a reply. Ctrl+D exits only on an empty box; `/exit` (alias `/quit`) too. Shift+Tab cycles mode. Queued messages are the default (`queuedMessages: queue`); there is no send-now key.
- Menus show `> 1. label` with Up/Down and Enter; a number key does NOT select (tried on the login menu). So menu answering is off for agy; the terminal view (keys and text) is the way.
- Resume: `--conversation`, `--resume`, `-r`; first message: `-i`/`--prompt-interactive`. Startup takes about 5 s before the first paint.

### Commands
```sh
cd ts && unset TMUX TMUX_PANE && npm run build && npm test
node --loader ./test/typescript-loader.mjs --test test/agy_live.test.ts test/agy_tmux.test.ts
```

### Cases (synthetic; `agy_tmux.test.ts` uses a scratch `tmux -L` server and a made-up agy)
| Case | Expected | Actual |
| --- | --- | --- |
| pid walk with fake ps | nearest `agy` ancestor, none for `agyx` or no ancestor | pass |
| each hook event | record fields and status as above, `{}` printed | pass |
| profile | from the store holding the chat, else transcript path | pass |
| stale records | dead pid and reused pid removed, others kept | pass |
| SessionStart todo | `injectSteps` system message, none when nothing open | pass |
| errors | `{}`, exit 0, no secret printed | pass |
| installer | merge, indent, one backup, idempotent, bad file refused | pass |
| currentChat, resuming regex, launchdEnv | as designed | pass |
| agents | create/login refused, commands empty, agy words, env scrubbed, Claude words unchanged | pass |
| sleeper | facts, an idle agy chat sleeps and wakes with agy words | pass |
| monitor | live record opens the chat in tmux, approval shows waiting, reused pid not open | pass |
| real tmux with a made-up agy | hook record, type text, busy then idle, Esc, no send-now, Ctrl+D refuses with a draft, exits when empty, `resuming` finds it | pass |

### Not run
- Real agy with hooks (does SessionStart fire on resume? is `fullyIdle` always present? does hooks.json from `~/.gemini/config` apply to both CLI and app?), the real `hooks.json` install, a daemon restart, model calls, the Swift apps, the web routes over HTTP for agy.
- Whether agy's ask_question renders numbered options (menus are left to the terminal view).

## 2026-11-30 Antigravity phase 3: dashboard agents (ACP)

Scope: a dashboard agent on an agy profile works like Claude and Codex agents, over `agy acp` (stdio JSON-RPC). Linear STUB-143.

### What was built
- `ts/src/acp.ts` (new): `AcpClient`, one `agy acp --gemini-dir <parent> --app-data-dir <name>` process per profile. Scrubbed env (no CLAUDE*/ANTHROPIC*/CODEX_THREAD_ID/ANTIGRAVITY chat vars, `CFIND_ACP=1`). Request timeouts (prompt has none), process exit fails all calls, stdin backlog capped at 64 MB, unknown update kinds logged once. Advertises no fs/terminal; advertises `elicitation.form`.
- `agents.ts`: agy branch in create/next/send/cancel/sendNow/respond/setMode/openInTerminal/commands/accounts/login/sleepable/sleepAgent/dismiss/close. `applyAcpUpdate` and `acpTool` are exported. New Agent fields: `mode`, `usage`.
- `agyhook.ts`: ignores events when `CFIND_ACP=1`, so a dashboard agent never shows as an open terminal chat.
- `dashboard.js`: agy "Sign in with Antigravity" button (opens agy in tmux); login dialog text.

### Event mapping
- agent_message_chunk to assistant message deltas (a tool call or plan ends the current message); agent_thought_chunk hidden; user_message_chunk ignored.
- tool_call / tool_call_update to tool rows: execute becomes `Bash` with the command string as input (so `cfind ask` / `cfind title` lines work), edit/delete/move `Edit`, read `Read`, search `Grep`, fetch `WebFetch`, else the title. Output from content (text, diff, image to uploads) or rawOutput.
- plan to one `note` message updated in place (`- [x]` / `- [~]` / `- [ ]` lines).
- usage_update to `agent.usage {used,size}` (cost in USD to `estimatedCostUsd`); session_info_update title to `agent.title`; current_mode_update to `agent.mode` and `permissionMode` (auto only for `auto`); available_commands_update cached per profile for the / menu.
- session/request_permission to `pending {id: uuid, method: "can_use_tool", params: {tool_name, display_name, input, permission_suggestions?}}`; allow to allow_once, always to allow_always, deny to reject_once (then reject_always, else cancelled). `permission_suggestions` is `[{type:"addRules",destination:"session"}]` only when agy offers allow_always.
- elicitation/create (form) to `AskUserQuestion` pending; answers go back as `{action:"accept", content}`, skip as `decline`.
- stopReason end_turn: idle + ask detection; cancelled: stopped (queue goes on after send-now); refusal: failed; max_tokens / max_turn_requests: idle plus a note.

### Verified against the real agy 1.5.20 (HOME in a temp dir, signed out, no prompts)
- `--app-data-dir` must be a name relative to the gemini dir ("must not be absolute"); an absolute path fails every call with -32603. So cfind passes `--gemini-dir <dirname(store)> --app-data-dir <basename(store)>`.
- initialize accepts our capabilities. session/list, session/new: -32000 "Authentication required". Unknown method: -32601. Bad authenticate method: -32602.
- changelog: modes default / accept-edits / auto / plan; `session/resume` restores without replay; unknown or foreign session on load/resume: -32002; `usage_update` exists; subagent questions and permissions are forwarded; `agy acp --login` exists (not used; login opens plain `agy` in tmux).
- Not confirmable without a model call: `session/set_model` and `session/set_mode` method names (standard ACP assumed), the elicitation schema, whether models come in the session/new result.

### Commands
```sh
cd ts && unset TMUX TMUX_PANE && npm run build && npm test
node --loader ./test/typescript-loader.mjs --test test/agy_acp.test.ts
```

### Cases (`ts/test/fake_acp.cjs` is a made-up `agy acp`, `CFIND_AGY_BIN` points at it; one test uses a scratch `tmux -L`)
| Case | Expected | Actual |
| --- | --- | --- |
| create, stream, tools, plan, usage, title, follow-up | rows and output as mapped, thought hidden, one session, two prompts, args and scrubbed env | pass |
| unknown update kind | ignored, logged once | pass |
| permission allow once / always / deny | Claude-shaped card, right optionId, tool row failed on deny | pass |
| stale requestId | refused | pass |
| question form | AskUserQuestion card, answers returned as content | pass |
| cancel, send-now | session/cancel sent, stopped, queue sent after | pass |
| mode and model (also before the session exists) | set_mode / set_model, echo updates `mode` | pass |
| resume existing, load fallback, foreign chat | no history replay, model read, -32002 gives a clear error | pass |
| commands and models | `agy models` before a session, session models and agy commands after | pass |
| accounts signed in / out, prompt while signed out | connected true / false, "Not signed in" | pass |
| process crash | turn failed, next message starts a new process and resumes | pass |
| sleep and wake | process released, session/close, resume on next message | pass |
| cfind ask line, image blocks | ask set, image block sent as base64 | pass |
| open in terminal, login | session closed, `agy --conversation <sid> --mode plan` in tmux, agent card removed, refused while running | pass |
| hook with CFIND_ACP=1 | `{}`, no record | pass |

### Not run
- A real signed-in agy turn (stream shapes, tool kinds and rawInput keys, permission options, ask_question forwarding, model and mode method names, `agy models` output format), the Swift apps, a daemon restart.
