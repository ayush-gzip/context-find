# Live dashboard and session chat: test record

## 2026-11-06: security audit fixes

Source: the Codex audit `~/Documents/cfind-security-latency-audit-2026-11-05.md`
(S1-S5 and the Codex review threads). Tests: `ts/test/devices.test.ts` (A1-A3) and
`ts/test/monitor.test.ts` (review threads). `npm test`: 138/138 pass.

| # | Case | Expect | Result |
|---|---|---|---|
| A1 | Page `/` and `?t=` Mac token | only for a request from the Mac: local Host and no `X-Forwarded-For`, `X-Forwarded-Host` or `Forwarded` | Pass. Tailnet Host, or a local Host with any forwarding header: page 403 without the token; `?t=` gets 403 on `/api/devices` and `/api/workspace`. A phone token through the proxy still gets 200 |
| A1b | Tailscale Serve headers | the proxy marks every request | Checked in Tailscale source (`ipn/ipnlocal/serve.go`): it keeps the incoming Host and always sets `X-Forwarded-Host` (and `X-Forwarded-For`). So a spoofed local Host through the proxy still fails |
| A2 | Request target that is not a URL (`GET http://a:b/`) | 400, daemon keeps running | Pass. Any other error in a request gives 500 (or closes a started stream); it no longer stops the process |
| A3 | Remove a phone with open streams | its event and chat streams end at once; other phones keep theirs | Pass. Streams keep their device id; removal from the Mac or by the phone ends them. Each 15 s heartbeat also ends streams of devices that left `devices.json` some other way |
| A4 | Sign-in output to phones | no `logins` in phone snapshots, deltas or `/api/workspace` | Pass. The Mac stream gets a test sign-in marker; the phone stream gets the next change without it |
| A5 | Framing | `X-Frame-Options: DENY`, CSP `frame-ancestors 'none'` on every response | Pass. No script CSP yet: the page has an inline token and styles |
| A6 | Codex review ("guardian") threads | nested under their chat, not a top-level row | Pass. Codex 0.166 writes `parent_thread_id` at the top of `session_meta`; the monitor now reads it as well as `source.subagent.thread_spawn.parent_thread_id` |
| A7 | Live daemon after `launchctl kickstart -k` | same results on port 4319 | Pass: page local 200, tailnet Host 403, forwarded 403, Mac token with tailnet Host 403, bad target 400 and the daemon still answers |
| A8 | Page script policy (S5, second pass) | `/` sends `script-src 'self' 'nonce-<per response>'`, the inline token script has that nonce; other responses keep `frame-ancestors 'none'` | Pass (`devices.test.ts` A1). Styles allow `'unsafe-inline'`: the markup has style attributes |
| A9 | Saved `--extra-dir` (P6) | a daemon started without arguments, as launchd does, still reads the store | Pass (`config_dirs.test.ts` P6): `<dataDir>/config.json` (0600) keeps only folders that exist; given folders replace the saved ones; launchd gets `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `CFIND_DATA_DIR` and nothing else from the environment |
| A10 | Upload limits | 200 MB of kept images, 30 a minute; README said 30 days, code keeps 7 | Pass (`uploads.test.ts`). README now says 7 days and the limits |
| A11 | Device file and dashboard files | no read per request | Devices: read again only when the file's mtime, size or inode changes (a stat per check); a removal still applies at once (A3). Dashboard files: kept in memory, a stat notices a new build |
| A12 | Terminal view polling | no blocking process calls | `capturePane` (and `answerMenu`) run `ps`/`tmux` without blocking; one `ps -A` replaces up to 20 `ps` calls; no tmux call before the process is confirmed. `live.test.ts`, `zoom.test.ts` pass. Other terminal actions (send, keys) still use the blocking calls; they run once per user action |
| A13 | Metrics save | measure first | 13.4 MB: stringify 21 ms + write 11 ms, at most once a minute. Left as is |
| A14 | Installer | exact dependency versions | `install.sh` runs `npm ci`. It still installs the latest `main`; a pinned release needs a tag process |

The Mac token was rotated after the fix (old `~/.context-find/dashboard/token`
removed, the daemon made a new one). The Mac app reads `service.json` again on
reconnect. An open browser tab needs a new link from `cfind`.

Not done: the request through the real Tailscale proxy (this shell cannot reach the
tailnet name) and S7 (Hardened Runtime and notarization need `project.pbxproj`
changes and an Apple Developer ID). S6 is in `cfind-apple/feat_mac_app_test.md`,
P1-P4 in `feat_search_speed_test.md`, Codex open chats in
`feat_codex_live_record_test.md`.

## 2026-11-06: render batching (audit P5)

Change: `ts/src/dashboard/dashboard.js`. A workspace event only sets a flag; one
`requestAnimationFrame` draws. The draw updates the agent cards that changed (board
lanes and the overview "Active agents" grid) through `patch()`, redraws the whole
page only when the overview cost changed, and skips Sessions and Connections. A
chat redraws only when the viewed agent's object changed. `md()` caches HTML by
message text (400 entries). The cards got `data-key` on their wrapper div.

Test: `ts/test/dashboard_render.test.ts` (headless Chrome through the `playwright-core`
dev dependency in `ts/`, skipped without Chrome): 50 deltas in one task give 0 full renders on the board;
other cards and an unfolded subagent `<details>` keep their nodes; 20 agent deltas on
Sessions give 0 renders; 30 deltas with a chat open give 1 `renderChat` and 1 Markdown
parse.

Benchmark (not in the suite): made-up agents (messages with code, lists, a table)
pushed through the real `EventSource` of a throwaway demo daemon
(`demo/video/harness.mjs`, removed with the demo video on 2026-11-07; it is in git
history at 83882d9), headless Chrome, a token every 16 ms for 5 s. Numbers are
main-thread CDP `TaskDuration` / `ScriptDuration` / `LayoutDuration` in ms over the 5 s,
before (old script) -> after:

| Case | Task | Script | Layout | Full renders | renderChat |
|---|---|---|---|---|---|
| Sessions page, 40 agents, 1 streams | 919 -> 366 | 194 -> 96 | 280 -> 55 | 313 -> 1 | 312 -> 0 |
| Agents board, 80 cards, 1 streams | 2112 -> 588 | 547 -> 191 | 475 -> 60 | 313 -> 1 | 312 -> 0 |
| Overview, 40 agents, 1 streams | 1843 -> 517 | 441 -> 126 | 463 -> 58 | 313 -> 1 | 312 -> 0 |
| Chat open (150 messages), 1 streams | 1631 -> 931 | 348 -> 205 | 362 -> 130 | 312 -> 0 | 312 -> 298 |
| Board, 80 cards, 4 agents stream | 4981 -> 741 | 1701 -> 223 | 1599 -> 73 | 1137 -> 0 | 1136 -> 0 |
| Chat open, 4 agents stream | 3132 -> 1025 | 781 -> 229 | 878 -> 143 | 1248 -> 1 | 1248 -> 299 |

Frame times stayed at 16.5-18 ms p50/p95 and there were no long tasks (over 50 ms)
before or after on this fast machine, so the gain shows in CPU time (battery, slow
machines), not in dropped frames. The "full renders" 1 is the navigation itself. The
4-agent rows send 4 deltas per 16 ms; before, each ran a full draw.

Known: the first change after a full draw replaces every card once (cards from
`render()` have no cached markup); later changes touch only the changed cards.
`agentCard()` markup is still built for every card on each frame (string work, about
80 per frame on the 80-card board); only the DOM is patched.

Rerun: start a throwaway daemon on a temp `CFIND_DATA_DIR` (the old harness is in git
history: `git show 83882d9:demo/video/harness.mjs`),
drive Chrome with Playwright, wrap `EventSource` in an init script to dispatch
`workspace` and `workspace-delta` events, and read `Performance.getMetrics` around a
5 s stream. Check by hand: click, Enter and Tab on a card and a subagent row; unfold a
subagent list, wait for a delta, it stays open; scroll the board sideways while an agent
streams; select text in an old chat message while a reply streams (it stays); find in
chat (Cmd+F in the chat) during a stream.

## 2026-10-28: auto mode, model labels, portrait scrolling and profile filters

- New Claude agents persist `permissionMode: auto`. Saved agents without that field
  and sessions taken over through resume retain manual permissions. Codex approval
  settings are unchanged. Questions and approval cards remain available.
- Synthetic Claude error records do not replace the real model or create usage
  buckets. Their transcript text is retained. Metrics cache version 3 forces a
  fresh read of older caches; source transcripts are unchanged.
- The Agents board keeps the same scroll container and horizontal offset across
  live redraws. Sessions now exposes the existing profile filter. Keyboard help
  shows Option-Command-F for the Mac window.

Validation:

- Regression tests failed before the implementation: a new Claude process received
  manual rather than auto, and a synthetic record replaced opus as the model.
- `cd ts && npm test`: 102 passed, 0 failed. Local API tests require socket access;
  the initial sandbox run failed with listen EPERM and was repeated outside it.
- `cd ts && npm run typecheck`: passed. Dashboard JavaScript syntax check passed.
- Portrait Chromium window, 900 x 1500, sidebar open: after 50 redraws, the board
  was the same DOM node and scrollLeft remained 250. Browser check script:
  `/private/tmp/cfind-browser-probe.cjs`.
- Sessions: personal, claude and codex each showed only the selected profile.
  Full-text search used a controlled API response with one result per profile;
  each filter returned exactly its own row. Shortcut help showed Option-Command-F.
- Isolated native WKWebView, 900 x 1500, 100 fixture messages, insertion into the
  composer at zoom 1.0 and 1.1, sidebar shown and hidden: the composer bottom stayed
  at 1500, window scrollY stayed 0, and multiline height increased as expected.
  The reported typing movement was not reproduced. This check used DOM editing;
  it does not prove physical-key behavior in the user's installed app.
  Harness: `/private/tmp/cfind-wkprobe.swift` and `/private/tmp/cfind-wkprobe.js`.

Applied to the running service after confirming no running, queued or waiting
dashboard agents. The rebuilt live cache has version 3, zero synthetic session
labels and zero synthetic usage buckets. No transcripts or uploaded images were
deleted. Item 6 remains undefined; the supplied image did not identify the data
to clear. No cleanup change was made.

Rerun the portrait scroll test during updates and both session-filter paths before
changing render(). For typing, obtain the exact window size, zoom, open chat and
physical-key reproduction before selecting a further fix. Mac build and installed
shortcut status are recorded in cfind-apple/feat_mac_app_test.md.

Updated 2026-10-27. Machine: macOS, Node 24.18.1, Claude Code 2.1.311, Codex CLI 0.163.0 (0.164.0 for E21 to E23).
A copy lives in the private Notion test plan, sections G to M.

## Scope

- Collector, daemon, dashboard APIs, and the Apple-style browser UI.
- Session chat: IM-style transcript (agent left, user right; swapped 2026-10-27), Markdown and code,
  copy controls, tool details, message box, queue edits, approval and question cards,
  image attach (button, paste, drop) and images in bubbles.
- Claude stream-json and Codex app-server adapters.

## Build and run

```sh
cd ts
npm run typecheck
npm test                                   # builds first; needs loopback bind permission
node --check src/dashboard/dashboard.js
node --check src/dashboard/markdown.js
cd .. && git diff --check
```

Reload the daemon after a backend change. This keeps launchd supervision:

```sh
cd ts && npm run build
launchctl kickstart -k gui/$(id -u)/com.context-find.dashboard
node dist/cli.js daemon status
```

`daemon stop` also boots the job out of launchd. After it, `daemon start` runs
without supervision. Run `node dist/cli.js daemon install` to restore launchd. The
install is idempotent: both Claude `settings.json` files were byte-identical after a
second install on 2026-10-27.

Environment for tests: `CFIND_CLAUDE_BIN` and `CFIND_CODEX_BIN` select fake agent
binaries. `CFIND_DATA_DIR`, `HOME` and `CODEX_HOME` isolate data. Do not print the
token in `~/.context-find/dashboard/service.json`.

## Automated tests (99/99 pass, 2026-10-28)

| file | covers |
| --- | --- |
| `test/monitor.test.ts` | Codex cumulative deltas, Claude message-ID dedup, partial appends, profiles; a Claude session with a live PID in `sessions/*.json` is `open` even when idle, a dead PID is not; a record with a tmux pane sets `tmux`; a record in `<dataDir>/live` is read; status line limits and cost go to the profile that holds the transcript, not the hook's profile tag; a message ID copied into another file counts once per profile (owner = earliest session), deleting the owner moves the credit, a version 1 cache is ignored; titles lose paste tags, also a tag cut by the 220-character limit; Claude status `shell` (turn over, background shell tasks still running) is `running` |
| `test/collector.test.ts` | hook receiver, status-line wrapper, install idempotence |
| `test/dashboard_api.test.ts` | token, foreign Origin, POST JSON, SSE reconnect snapshot; `/api/conversation` token, outside path 403, symlink escape 403, missing 404; `/markdown.js` served. `/api/chat-events`: wrong token, outside path and symlink 403; first event `chat` with the messages, an appended line arrives as `chat-delta`. `/api/events?delta=1` starts with full `metrics` then `workspace`. `/api/upload`: a PNG is saved as `<32 hex>.png`; SVG text sent as `image/png` 415, `text/plain` 415, over 10 MB 413; GET without token 403; served back with its content type and `nosniff`; `../` and encoded ids 400, unknown id 404 |
| `test/conversation.test.ts` | Claude: preambles, `isMeta`, sidechains, reminders and OSC 52 removed, tool_use paired with tool_result, code whitespace kept. Codex: AGENTS.md wrapper and developer messages hidden, calls paired by `call_id`, old JSON shell output, code-mode `cmd` extraction. A message typed while Claude works (`attachment` / `queued_command`, origin human) shows as a user message. Images: Claude `image` base64 blocks and Codex `input_image` data URLs come back as data URLs; other types and bad base64 are dropped; a message with only an image is kept; newest images fill an 8 MB budget, older ones become "[N image(s) not shown]". A user turn with `origin.kind = task-notification` becomes a note with its `<summary>` (none: hidden); `<pasted_content id=…>` tags are removed, the pasted text stays. Caps: newest 400 messages, `omitted` count, 8000-character tool text |
| `test/markdown.test.ts` | script, img onerror, svg onload, `javascript:` links, attribute breakout, fence breakout, table cells: all stay text. Fenced code keeps tabs and spaces; open fence while streaming; nested lists with code; tables; links; `__init__.py` unchanged |
| `test/live.test.ts` | fake tmux binary (`CFIND_TMUX_BIN`): send runs `display-message`, `load-buffer`, `paste-buffer -d -p -r`, `send-keys Enter`; control characters removed; refused when busy, waiting, PID start time differs, no pane, or the pane process is not the PID or its ancestor. Take over: refused in tmux or on a start-time mismatch; SIGTERM stops a verified child. Busy sends are allowed, also with status `shell`; a menu that opens between paste and Enter stops the Enter. Codex: fake `lsof` (`CFIND_LSOF_BIN`) and fake `codex`: no holder is `none`, `--listen stdio://` is `other`, `--listen unix://` is `helper`, missing lsof throws; `codex queue --thread --message` keeps newlines and drops NUL. Terminal view: `capture-pane -p` (no `-e`) with control characters removed, last 40 lines; `send-keys` only for Up, Down, Left, Right, Enter, Escape, Tab, BTab, Space, 1 to 9 and a to z; both work while the session waits and are refused on a start-time mismatch, no pane, or a pane that does not run the process |
| `test/agents.test.ts` | Codex queue order, decline, child agents. Claude fake binary: refuses to prompt unless `--permission-prompt-tool stdio` is set; AskUserQuestion answer keyed by question text; allow for session forwards only `session` suggestions; tool_result fills tool output; queue removal; answer shown as a user message. Codex fake: `requestUserInput` answers by question id, `acceptForSession`, command output and exit code, file change diff. Attached images: Claude gets `image` base64 blocks plus the text, Codex gets `localImage` items with the saved path; the user message keeps the upload ids |
| `test/livestream.test.ts` | Incremental reading: a Claude and a Codex fixture (images, tools, local commands, notes, queued message, compaction) cut at every byte, read in two parts, equal a whole read, and the second part's delta merged by id equals it too. 2500 messages: 400 shown, 2100 omitted, a late tool result still pairs, memory kept to 1000-2000 messages. A file cut short or replaced → `reset`. Chat feed: a new line reaches the subscriber through the file watch (about 2 ms, under 250 ms asserted, the 1 s poll is only a safety net); 50 quick appends arrive in fewer frames with nothing lost; nothing after unsubscribe. Snapshot deltas: 3000 random steps (sessions added, removed, reordered, a field removed; agents added, removed, reordered, token appends, tool output, a field set to undefined) merged with `dashboard/delta.js` equal the full snapshot each step. One token on a 5-agent, 500-message workspace is a 70-byte frame |
| `test/devices.test.ts`, `test/iphone_contract.test.ts` | iPhone pairing and the fields the app decodes. See `feat_iphone_app_test.md` |

## Real end-to-end runs (2026-10-27)

Driven through the real UI with headless Chrome (playwright-core from the npx cache,
isolated profile). Working folder: the session scratchpad `probe-cwd`.

| id | case | result |
| --- | --- | --- |
| E1 | Claude default profile, Write tool | card "Allow Write?" with Decline, Allow edits this session, Allow once. Allow once created the file; tool row shows output. Pass |
| E2 | Claude AskUserQuestion | card with Tea and Coffee. One click on Coffee sent the answer; reply `ANSWER=Coffee`. Pass |
| E3 | Claude decline with instructions | typed reply while the Write card waited; file not created; reply `SKIPPED`. Pass |
| E4 | continue an inactive Claude session from its chat view | earlier messages kept, divider "Continued in the dashboard", new reply `CONTINUED`. Pass |
| E5 | active external session (this Claude Code session) | live chat view, message box read-only with the reason, no send button. Pass |
| E6 | Codex command approval (network outside sandbox) | card "Allow this command?" with the command; Allow once ran it; reply `HTTP/2 200`. Pass |
| E8 | Claude session idle in a terminal (`dbe658b7`, live PID) | `open: true`, state idle; `create` with its id returns "Resume requires an inactive local session"; message box read-only. Before the fix the box unlocked and would start a second process on the same session. Pass |
| E9 | send into a live tmux Claude session (probe TUI in its own detached tmux session `cfind-probe`, pane `%14`) | API: a two-line message arrived as one prompt, reply `PANE-OK 2`. UI: box "Message Claude · Default in its terminal…", hint switched to "Replying in its terminal…" while busy, reply `UI-OK-2` shown in the chat view and in the pane. No record exists while the trust dialog shows, so nothing can be sent then. Pass |
| E10 | Take over outside tmux (same probe resumed in tmux with `TMUX` and `TMUX_PANE` unset, record has no pane) | read-only with "Take over"; first click shows "Stop it in the terminal?"; second click: process exited 143 (SIGTERM); box unlocked; continue replied `TAKEOVER-OK` with earlier messages kept; transcript 84 lines, all valid JSON. Pass |
| E11 | Codex probe thread open in a helper-backed window, idle | box "Continue this conversation…"; send: toast "Sent to Codex"; `DASH-QUEUE` in the chat view and the window. Pass |
| E12 | same, window running `sleep 12` | box "Queue a message for Codex…"; toast "Queued after the current reply"; ran after `SLEEP2-DONE`. Pass |
| E13 | Codex thread open in a `--no-daemon` window | refused with "Open in a Codex window that does not use the background helper"; draft kept; message not in the rollout. Pass |
| E14 | same thread, window closed | no holder; dashboard continued it as its own agent; reply `DASH-CONTINUE`. Pass |
| E15 | Personal session started in the home folder (this one) | status line arrived tagged `claude` (home `~/.claude/settings.json` loads as project settings). Before: Personal card "Not available". After: Personal 42% / 20%, Default 3% / 34%. Pass |
| E16 | send while Claude works (probe TUI running `sleep 20`) | box "Message Claude · Default while it works…"; Claude absorbed it mid-turn and replied `SLEEP3-DONE MID-OK`; the message shows as a user bubble. Pass |
| E17 | cross-file dedup on real data | Default output 19,411,991, equal to an independent per-ID dedup of `~/.claude/projects` (1.73% removed); Personal 0.36% removed. Pass |
| E18 | `daemon stop`, then `daemon start` | job back in launchd (`state = running`); after `kill` of the PID launchd restarted it (`runs = 2`). Pass |
| E19 | dropdowns | page-styled list in light and dark, in the toolbar and inside the modal new-agent dialog; arrows, Enter, Escape, type-ahead, click; value and change event update. Pass |
| E20 | layout after the swap | dark 1512x1100: user bubbles 28 px from the right, agent bubbles and tool rows 28 px from the left. Pass |
| E21 | Claude dashboard agent (Default profile), red 64x64 PNG attached with the button | thumbnail in the tray, sent with "What colour is this image?"; reply `Red`; the image shows above my bubble (loaded from `/api/upload`); tray cleared. Pass |
| E22 | Codex thread open in a helper-backed TUI (0.164.0, own tmux session), same PNG | toast "Sent to Codex"; the TUI showed the text plus `Image: ~/.context-find/dashboard/uploads/<id>.png`, "Viewed image", reply `Red`. Pass |
| E23 | composer, light and dark | two images from the file picker and one pasted; a dropped `.txt` gives "Only PNG, JPEG, GIF and WebP images are supported"; × removes one; click on a chat image opens a centered viewer; Escape closes only the viewer, the chat and tray stay. Pass |
| E24 | real work session with task notices and a pasted prompt | title "refer to <client> AWS profiles…" (no tags), 0 titles with tags across all sessions; notices show as notes, e.g. `Background command "Deploy <stack> with CDK" completed (exit code 0)`. Pass |
| E25 | Agents board with 4 Claude sessions open in tmux (1 busy, 1 `shell`, 2 idle) | before: only this session showed; the work session (status `shell`, 7 background scans) showed "Unknown" and its box refused sends. After: Running = 2 (incl. the work session), Idle = 2; finished subagents of an idle session are hidden. Pass |
| E26 | open tab, then `launchctl kickstart -k` | before: the new run had a new URL token, the tab's stream got 403 and stayed "Reconnecting". After: the daemon keeps its token in `~/.context-find/dashboard/token` (0600); badge went Reconnecting, then Live, with no reload. Pass |
| E27 | ⌘B (Ctrl+B) in Chrome and in the Mac app | sidebar hides, content takes the width (`.shell` margin 0); again shows it; choice kept in `localStorage` `cfind-sidebar`. Pass |
| E28 | Agents board, an agent with 3 subagents | folded under "› 3 subagents"; click unfolds; stays open across board redraws (`S.openKids`). Long prompts wrap inside the card and clamp to 3 lines. Pass |
| E29 | page with a stub `window.webkit.messageHandlers.cfind` | opening a chat posts `session:<path>`; Escape posts an empty string (the Mac app uses this to skip banners for the chat on screen). Pass |
| E31 | Linear/Cursor style restyle (`dashboard.css`) | 13px base, 1px hairlines, 8px cards, mono for paths, models and numbers; dark and light at 1512 and 700 wide; no sideways overflow on any page. Pass |
| E32 | chat after the restyle (user: "improve spacing and contrast") | dark muted text #84848d, secondary #ababb4, lines 8% white, agent bubble #222226; messages 8px apart, bubbles 9x13 padding at 13.5px. Pass |
| E33 | message box alignment | one line: text box and buttons both 26px tall, same top; two lines: buttons sit on the last line (textarea 46px, attach top = textarea top + 20). Pass |
| E34 | ⌘K command menu and single-key shortcuts | ⌘K lists commands; typing "cfind" lists matching sessions (12 items); ↓ + Return runs one; `g s` goes to Sessions; `?` opens the shortcut list; no page errors (Chrome); the same in WKWebView. Pass |
| E30 | small glass sidebar, light, dark, and 700 px wide | floating pane 10 px from the edges, blur, 210 px wide; icons only under 760 px. Screenshots checked. Pass |
| E35 | message box at Mac zoom 0.9, 1, 1.1, 1.2 (WKWebView, `pageZoom`) | no sideways scrollbar; visible height 26 to 27 px (it was 12 px at 1.1, which cut the placeholder). Pass |
| E36 | full-screen chat header | header lines up with the chat column; home folder shows as `~`; the state dot sits level with the text. Screenshot checked. Pass |
| E37 | sidebar beside a full-screen chat | chat starts at the sidebar edge (218 px), sidebar stays visible; with ⌘B the chat uses the full width; sidebar 12 px from the window edge. Pass |
| E38 | ⌘1 to ⌘6 | ⌘3 → #sessions, ⌘4 → #usage, ⌘1 → #overview (Chrome, WKWebView native keys, Mac UI test). A full-screen chat closes when you change section. Pass |
| E39 | Esc on a full-screen chat | first Esc → side panel, second Esc → closed; the saved size stays full, so the next chat opens full screen. Pass |
| E40 | `/` menu in the message box (Chrome, live tmux chat, sending stubbed out) | `/` shows "Loading commands…", then 103 commands (about 4 s, once per profile and folder); `/comp` → compact first; ↑↓ moves; Tab and click fill `/name `; Esc closes only the menu; Enter on a full name sends; Enter on a part fills. Pass |
| E41 | terminal-only commands | `doctor`, `color`, `focus`, `reload-plugins` (Claude's `terminal_slash_commands`) show in a tmux chat and are hidden for dashboard agents and resumed chats. Pass (tmux side checked) |
| E42 | `GET /api/commands` | folder this profile never ran in → 403 "Unknown folder"; known folders → 200. Claude runs `-p /cost` with hooks and MCP off; no model call. Pass |
| E43 | unit tests (`test/commands.test.ts`) | descriptions from SKILL.md (folded), project commands, plugin commands; built-in text; `__` names hidden; one probe per folder; failed probe not cached; frontmatter edge cases. 101/101. Pass |
| E44 | chat stays still while typing (WKWebView, zoom 1 and 1.1, 3-line draft in a live chat, sending stubbed out) | before: the chat slid 20 to 40 px off the bottom on every key and live updates snapped it back. After: distance from the bottom stays 0 on every key; box 26/46/66 px. Pass |
| E45 | sidebar as a flap over the full-screen chat (replaces E37; Chrome 1512 and 1100 wide) | chat spans the whole window (drawer 0 to full width); the glass sidebar sits on top (hit test at x=100 finds the sidebar); the chat column stays clear of it (composer starts at 336 / 234 px). ⌘B slides it out (visibility hidden after 0.2 s, the column re-centres) and back. No page errors. Mac UI test not re-run: launching it quits the running cfind app. Pass |
| E46 | `cfind` is the service only (`ts/src/cli.ts`; ui.tsx, rows.ts, ink, react removed) | `cfind` → "Already running on port 4319" (exit 0); `cfind daemon status` → running + URL; `cfind ebs` → exit 1 "cfind no longer searches in the terminal…dashboard"; `cfind --json` → exit 1 unknown option; `--help` lists only the service, machines and onboarding options; `--list-machines` prints the table. Pass |
| E47 | the LaunchAgent still starts with the new CLI | `launchctl kickstart -k` → service runs (`cli.js service run --local` from the old plist; `--local` accepted and ignored); dashboard 200. New plists drop `--local`. Pass |
| E48 | the service reads `~/.context-find/hosts` (before: only `cfind web` did; the service ran local-only) | code path: `serveWeb(readHosts(), …)`. Remote search in the dashboard not run: the only host (macmini) does not resolve today. Not tested |
| E49 | (replaced by E60) ⌘⇧F toggles the open chat between full screen and side panel (Chrome) | full → panel → full, also while typing in the message box; listed in the ? shortcuts. In the Mac app not run (the UI test would quit the app in use); no standard macOS menu item uses ⇧⌘F. Pass in Chrome |
| E50 | a command typed in Claude Code's terminal (`/model`, a bare `/`) | before: Claude's output "Commands are in the form `/command [args]`" showed as your blue bubble. Now records that share a `<local-command-caveat>` promptId, plus `<command-name>` and `<local-command-stdout>` records, show as one grey line: "/model opus: Set model to Opus 5.5"; empty output adds nothing; real prompts after it stay bubbles. Unit test. Pass |
| E51 | terminal card, API (scratch Claude TUI in its own tmux session `cfind-probe`, never the user's panes) | `/model` sent with live-send → state `waiting`; `GET /api/live-screen` returned Claude's picker as plain text (no control characters); key `Down` changed the screen; `Escape` closed it → `idle`. Key `C-c` → "Unknown key"; unknown sid → 404; no token → 403. Pass |
| E52 | terminal card, UI (Chrome, same probe) | `/mo` lists `model`; `/model ` shows no model list in a tmux chat (Claude's own picker opens instead); Enter → card opens by itself, header button pressed, hint "Answer in the terminal view above…"; click the screen, ArrowDown changes it, the ↑ button restores it; Esc goes to the terminal and does not close the chat; card closes itself when the session is idle; header button opens it by hand, × hides it. No page errors. Pass |
| E53 | `/model <name>` for a dashboard Claude agent (fake binary) | sends `control_request` `set_model` (no model for `default`); success → note "Model set to claude-sonnet" and the header model changes; error → "Could not change the model: …"; nothing is queued. The real CLI answered `set_model` the same way with a scratch `CLAUDE_CONFIG_DIR` (no settings file written). Picked model is passed as `--model` if Claude starts again. Pass |
| E54 | (recents part reverted in E59) glass sidebar (Chrome, 1400 px, light and dark) | flush to the window's top, left and bottom edges, frosted over a soft tint; rows: sidebar button + cfind, New agent ⌘N, Search ⌘K, 5 sections, recent conversations by project (10 projects, 40 rows, foldable, fold kept after reload, the open chat is highlighted), status and Connections at the bottom; no sideways scroll. Pass |
| E55 | full chat beside the sidebar | full chat starts at the sidebar's right edge (240 px) instead of under it; ⌘B or the sidebar button slides the sidebar away and the chat takes the whole window; the button stays in place; top rows make room for it. Side panel unchanged (880 px from the right). Pass |
| E56 | Mac app contract, simulated in Chrome (`mac-app` class, `--mac-lights: 84px`, `--mac-bar: 52px`, fake `webkit.messageHandlers`) | brand hidden, sidebar button at 84 px after the window buttons, top rows 52 px; click on empty top bar, sidebar top or chat header → `window:drag`; double click → `window:zoom`; buttons send nothing; `theme:light`/`theme:dark` on load and on each switch. Pass (native side: see cfind-apple) |
| E57 | narrow window (700 px) | 80 px icon sidebar, recents and shortcut hints hidden, sidebar button centered over the icons, top bar 48 px like the sidebar row. Pass |
| E58 | Usage & analytics page removed; its input, output and cache figures moved to Overview's usage panel (Total, Input, Output, Cache "read · written", Sessions on one row at 1140 px). The Models panel, tokens-by-project table and API value are gone with it (they were only on that page). `#usage` opens Overview; ⌘1-⌘4 and G O/A/S/M follow the 4 sections. Pass |
| E59 | sidebar back to the sections only: no recent-session list (E54 reverted) and no app name in the top row, as in the Claude app; New agent and Search stay. Pass |
| E60 | ⌘⇧F: the page no longer toggles the chat; the Mac app menu View → Full Screen (⇧⌘F) makes the window full screen. In Chrome ⌘⇧F does nothing in the page; the shortcuts list shows the row only in the Mac app. Mac app not run yet (needs install). Pass in Chrome |
| E61 | Mac app (cfind-apple 158bbbb, team-signed Release) installed 2026-10-28 | window capture: no title bar and no "cfind" title; the window buttons, the sidebar button and the page title share one 52 px row; glass behind the sidebar. ⇧⌘F, drag and double-click not tried (the user's screen was in use). Pass for the layout |
| E62 | attached images: kept 7 days (was 30) and removed at daemon start, once a day and on each upload; Settings → Attached images shows the count and size, and Clear now removes all except images of messages still queued. API test: an 8-day-old file goes on the next upload; stats give count and `keepDays`; clear removes all; an unknown action is 400. Pass |
| E63 | back and forward (browser buttons; the Mac app's side mouse buttons, 3 and 4): each section and each chat opened or closed is a history step. Chrome on a scratch daemon, 18 checks: back closes a chat and forward opens it again; back from chat B returns to A; × and Esc are steps; a side-panel chat stays open across sections and comes back with them; a full-screen chat closes on a section change and back opens it again; no page errors. Mac app builds; side buttons not tried on a real mouse yet. Pass in Chrome |
| E64 | send shows at once: the bubble is drawn when Enter is pressed, before the server answers. Solid for an idle agent; dashed "Queued" for a busy agent; dashed "Sending…" then "Sent to its terminal, not read yet" for a tmux chat ("Sent to Codex, not read yet" for the Codex helper) until the transcript has it, then solid. It goes when the agent's messages or queue, or the transcript, have the text (a `!` command matches its Shell row or `<bash-input>`); after 30 minutes at most. Chrome on a scratch daemon with every /api/agent reply held 400 ms (send-probe.mjs, 10 checks): idle, busy and terminal cases, no double bubble, no page errors. Pass in Chrome |
| E65 | Open in terminal (Claude dashboard agents, between replies): stops the print-mode process (SIGTERM, SIGKILL after 3 s, waits for exit), starts `env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN [CLAUDE_CONFIG_DIR=… or -u it] <claude> --resume <sid> --permission-mode <mode> [--model]` in a new window of tmux session `cfind` on the default server (tmux runs the arguments without a shell; checked on tmux 3.7c: `A=x y; touch f` stayed one argument), removes the card, and moves the chat to the session. Probe (scratch `tmux -L cfind-probe`, throwaway session): Claude 2.1.312 keeps the same session id on `--resume`; in an untrusted folder it asks the trust question and writes no `sessions/<pid>.json` until answered; after the answer the record (`tmux: "cfind:@0.%0"`, status idle, pane pid = Claude pid) came in 0.7 s; `capturePane` worked through `CFIND_TMUX_BIN`, and the default server refused that pane ("no longer runs this session"). The server keeps its own record of the started pane until Claude's appears, so the terminal view can show and answer the trust question; the composer says "Starting in a terminal…"; a headless resume of that session is refused. Unit test (open_terminal.test.ts, scratch socket): Codex and no-session errors, args/cwd/config dir, print-mode process gone, second agent gets a second window, busy agent refused. Chrome on a scratch daemon + scratch socket + fake Claude with a trust question (9 checks): button, card gone, waiting composer, pane with the question, Enter makes it live, pane stays, headless resume refused, no page errors. Not run against the user's default tmux server or a real `claude` in the dashboard. Pass |
| E66 | message box redesign: one rounded box (18 px), text on top, a tool row inside (attach +, mode pill, send/stop on the right), round monochrome send that dims when nothing is typed, quiet focus ring, hint centred below. Bug found and fixed: the `!` state used class `shell` and the empty state `empty`, both already page classes, so `!` stretched the form to the full window (820 px) and an empty box was 4 px taller. Now `bang-mode` and `no-text`. Height probe: empty, typed and `!` equal, two lines taller. Screenshots light/dark, panel/full screen, slash menu. Pass in Chrome |
| E67 | working status: from the moment an agent starts (or a terminal session goes to running) until it stops, a dots bubble with "Working · 12s" counted from the last message you sent; updated each second without re-rendering the chat. Chrome: counts 1-9 s, goes when the reply ends, light and dark. Pass in Chrome |
| E68 | Codex /model and /effort: Codex 0.164 has no `thread/settings/update`; the pick is kept and sent once as `model`/`effort` on the next `turn/start`, then not again. Fake-server test (codex_controls). Real Codex not tried (sign-in down). Pass (unit) |
| E69 | Send now and Stop. Dashboard agent: a queued bubble shows "Send now" while the agent works; Claude gets a stream-json `interrupt` control request (the turn ends as success with empty text, then the queue runs), Codex gets `turn/interrupt` (turn/completed then runs the queue). Terminal Claude chat: the dashed "Sent to its terminal" bubble shows "Send now", which types Ctrl+X Ctrl+S (stops the reply or `!` command and sends what waits); the link then goes away and the bubble stays dashed until the transcript has it. Stop on a running terminal chat types Esc, waits 300 ms, then Ctrl+U and Backspace (Esc puts a stopped `! cmd` back in the box in shell mode). Not offered for Codex terminal chats (no such key). Tests: send_now.test.ts (fake Claude, fake Codex, scratch tmux socket logs bytes `18 13 1b 15 7f`); headless Chrome probe 12/12. TUI keys from probes on a scratch tmux server, Claude 2.1.312. Pass |
| E70 | one button in the message box, as on the phone: while it works, an empty box shows only stop; typing (or an attached image) shows only send. CSS only (`:has`). Headless Chrome: typed → send, emptied → stop, typed again → send. Pass |
| E71 | a `/command` typed into a terminal chat (e.g. `/effort`) stayed dashed "not read yet": Claude logs it as `<command-name>` + `<local-command-stdout>`, which the chat shows as a note ("/effort: Set effort level to …"), and the matcher only looked at user and tool messages. Now a pending `/…` bubble also matches a note. Headless Chrome: dashed until the note is logged, then gone. Pass |
| E72 | scrollbars with a mouse connected (classic scrollbars): the page's own scrollbar showed to the right of an open chat ("double bar"), and scrolling carried the page heading under the window buttons and the ⌘B toggle. Now the top bar is sticky; with a chat open the page scrollbar is hidden (`scrollbar-width: none` + `::-webkit-scrollbar`), and a full-screen chat also locks page scroll. Headless Chrome with `--hide-scrollbars` removed, 10/10: bar shown when closed, pinned top bar at 0 when scrolled, no bar beside a panel or full chat, page behind a panel still scrolls, bar back after close. Mac app (WebKit) not checked by script. Pass |
| E73 | Esc closes an open chat (full screen or panel); it no longer shrinks a full-screen chat first. Help says "Close the chat". ⌥⌘F in the Mac app: the page matches `e.code === "KeyF"` (Option makes the key "ƒ") and posts `window:fullscreen`; the app toggles its own window (cfind-apple). WebKit probe (WKWebView, `-AppleShowScrollBars Always`, zoom 1.3): page posts `window:fullscreen`; page bar 13 px with no chat, 0 beside a panel and a full chat; Esc closes the full chat. Pass |
| E74 | Needs your answer: a chat whose turn ended with a question for you. Main signal: the agent runs `cfind ask "<question>"` as its last command (the CLI only prints a line and exits 0; instructions in `~/.claude/CLAUDE.md`, `~/.claude-personal/CLAUDE.md`, `~/.codex/AGENTS.md`). Found in a Claude Bash `tool_use` command, a Codex `exec` script (`tools.exec_command({cmd:"cfind ask …"})`) or `function_call` command, also inside `zsh -lc '…'`; a command that only mentions it (`grep "cfind ask"`, `echo && cfind ask`) does not count. Backup: the last paragraph of the final reply (code blocks removed) ends with `?` or says "needs your go", "should I", "want me to", "your call", "which option", "let me know which" and similar; a `?` in an earlier paragraph does not count, and neither do words in double quotes or backticks (a reply that quoted the label "Needs your answer" was taken as a question). Shown only once the turn has ended: idle, or Claude's `shell` status (turn over, a background shell still runs) when there is a question, which then shows as idle; `shell` without a question stays running, because Claude may go on when the shell ends. Cleared by your next message or a new turn. Sessions and dashboard agents get `ask`; the page shows state "asking" ("Needs your answer", orange dot, Needs input lane, composer open); closed sessions with a question stay on the board for 24 h. Tests: asks.test.ts (matchers, 6 asking and 4 plain replies, monitor fixtures for Claude and Codex incl. answered/busy/plain, fake Claude agent asks then clears, `dist/cli.js ask` exit 0). Headless Chrome on a scratch daemon, 6/6: agent ask from `cfind ask`, session ask from the reply, both in Needs input with the label, chat header label and open box, a new turn sets it fresh, no page errors. iPhone and Mac notification in cfind-apple. Pass |
| E75 | Markdown tables in chat bubbles keep readable columns. The bubble uses `overflow-wrap: anywhere`, which let table cells shrink to one letter per line ("funky table"). `.md-table th, td` now use `overflow-wrap: normal`, top and left aligned (column `:` alignment still wins). Headless Chrome, 7-column table with one long text column and one 80-character word: at 1100 px wide the short columns are 50-76 px and wrap by word, the long column takes the rest; at 520 px the table is 839 px inside a 425 px box and scrolls sideways, no one-letter columns. npm test 114/114. | Pass |
| E76 | Esc that closes a chat calls `preventDefault`, so the Mac app (WKWebView) does not pass it on to AppKit, where `cancelOperation:` takes the window out of full screen. Esc with no chat open is not stopped (full screen still ends, as in other Mac apps); dialogs still close on Esc. Headless Chrome on the live daemon (sending stubbed): Esc with no chat → not prevented; chat opened → Esc prevented and the chat closed; no page errors. The full-screen effect itself needs the installed Mac app (reload the page with ⌘R). | Pass |
| E77 | Claude usage limits from headless sessions. Print mode (`claude -p`, used by dashboard agents) runs no statusline, so the card went stale ("Not available") when only headless sessions ran. The stream-json `rate_limit_event` (`rate_limit_info.unifiedWindows.five_hour/seven_day`: `utilization` 0-1, `resetsAt` seconds) is saved with `recordSignal` as a statusline signal (`used_percentage` rounded 0-100, `resets_at` unchanged); an event without numbers writes nothing. Unit: fake Claude binary emits a good and an empty event, one signal file, Monitor shows session 13 / week 78. Live (personal profile, one-word prompt in a scratch folder, card dismissed after): signal for the new session, `/api/metrics` personal limits observed after start, session 16 / week 78. npm test 116/116. Not covered: `claude -p` runs that cfind did not start. | Pass |
| E78 | Full screen in the Mac app is ⌃⌘F (the usual macOS key), not ⌥⌘F: the page handler matches `metaKey && ctrlKey && code KeyF` and posts `window:fullscreen`; help dialog says ⌃⌘F. Esc never leaves full screen: the page closes the chat (E76) and the Mac app ignores the cancel that Esc sends to AppKit (cfind-apple, see its feat_mac_app_test.md). In-app probe: ⌃⌘F enters, Esc twice keeps full screen, ⌃⌘F leaves. npm test 116/116. | Pass |
| E79 | A message typed into a terminal while `/compact` runs no longer stays as a ghost ("Sent to its terminal, not read yet"). Claude Code logged it with the command's `promptId`, so the parser folded it into the "/compact: Compacted" note, and the outbox only matches notes for `/` messages. A row with `origin.kind: "human"` is now always the user's message. Real transcript (56 plain user rows: 53 with origin human; the other 3 are summaries and a bare `/compact`). Unit: same promptId as /compact plus origin human gives a user message after the note; fails before the fix. Live: `/api/conversation` shows the note, then the user message. npm test 116/116. | Pass |
| E80 | Daemon memory. Live JS data after GC is ~27 MB, but the daemon allocated 0.8-1.4 GB/min (inspector `HeapProfiler.startSampling`, 60 s, via SIGUSR1, inspector closed after), so RSS sat at 300-340 MB. Fixes in `monitor.ts`: sessions indexed by id in `snapshot()` (the activity loop built `"agent-" + id` for every signal × session pair); parsed signal files kept until replaced (ino, mtime, size); recursive `fs.watch` on each transcript root, ticks read only reported files, full walk every 60 s or when a root has no watcher; `metrics.json` written at most once a minute and on `stop()`; listeners called only on a change, an own-folder event, or every 10 s; `duplicates()` with per-profile sets and `for...in`. `conversation.ts`: an open chat checked every second allocated a zeroed 4 MB buffer each time (outside the JS heap, so the sampler missed it; with fewer GCs these piled up to a 2.1 GB footprint peak); now it reads only when the file grew, with a buffer sized to the new bytes. Results: allocation 236 MB/min (before the chat fix); `footprint` over 15 min 100-224 MB, peak 244 MB. Old and new monitor on the same data (fresh data dirs): same 679 sessions and 296 usage rows. Watcher test fails with the watcher disabled; stable 5/5. npm test 117/117. | Pass |
| E81 | A Claude session whose turn ended while a background command still runs (live record `status: "shell"`) no longer shows as Working. Monitor: state `idle`, `shell: true` (asks still found, as before). Web: chat note "Done · a background command is still running", no typing dots, terminal composer ("Types into its tmux pane"); card label "Idle · background command running"; the open chat drops the flag when the live list does. Real case: a CloudTrail lookup ran ~3 h after the reply; the chat said "Working · 46m". Checks: monitor and asks tests updated; npm test 117/117; headless Chrome on the live daemon (sending stubbed) with the flag set in the page: note shown, no typing, terminal hint; card labels for shell, plain and asking. The real session had ended its command by deploy time, so the live shell case was not seen end to end. | Pass |
| E82 | Terminal view of a short tmux pane ("fix can't see": a 3-row pane in a window of 9 panes cut the /usage menu; the pane really has 3 rows, not a CSS bug). `capturePane` now returns `{screen, split, zoomed}`; new `zoomPane(r, on)` (action `live-zoom`) zooms the pane like prefix z and, on Unzoom, gives the keyboard back to the pane that had it (and zooms it again if it was zoomed). Only undoes a zoom when the window is still zoomed on this pane. `test/zoom.test.ts` on a scratch tmux server: zoom on, second zoom no-op, off restores rows 3 and focus, hand-zoomed other pane restored, hand zoom undone without a focus move, wrong process or pane refused; red without the focus restore. Web (own headless Chrome, live daemon, `live-screen` and `agent` stubbed): Zoom hidden for a one-pane window, Zoom/Unzoom from server flags, one `live-zoom off` after × or switching chat, none after a manual Unzoom. Live daemon after restart reports `split: true` for the 3-row pane; the real pane was not zoomed by the test. | Pass |
| E83 | Agents board sorted by last interaction ("ALSO PLEASE FIX THE AGENT TAB TO BE SORTED BY LAST INTERACTION/REPLY TIME"). Cause: the sort used `updatedAt`, which moves on any transcript write (tool rows, file-history snapshots), hook signal or live-record update; one idle session showed 11:32 PM while its last message was 12:01 PM the day before. Monitor now keeps `lastActive` = newest real user text (not meta, sidechain, tool result, injected `<…>` / `# AGENTS.md`) or agent text reply (Claude text block, Codex `output_text`); cache version 4 → 5 so every transcript is read again once. Web `allAgents()` sorts by `lastActive` (dashboard agents: newest user/assistant message time; fallback `updatedAt`). Test `lastActive is the last message…` (red before, green after). Live check after restart (own headless Chrome, `/api/agent` aborted): board order sorted, 12/12 terminal sessions match last-message times computed from their transcripts. | Pass |
| E84 | "This is still not fixed" (screenshot: a cut-off `Bash cfind ask "…"` row, then "Waiting on your answer before porting the scripts."). Agents put the whole question in the `cfind ask` argument and end with a short line; the question was only readable by expanding the tool row. The daemon now makes a `cfind ask` call the agent's own message with the full question (`question: true`) and drops its output row: Claude Bash in transcripts, Codex `function_call` exec / single-call exec scripts, dashboard agents (`pushTool`; `setAsk` reads `question` messages, clipped to 240 for the ask). A chain such as `cd … && cfind ask` stays a tool row, as for the ask rule. Tests: asks (full vs clipped), conversation (long question whole, grep row kept, Codex call), dashboard agent (question message, ask set and cleared). npm test 120/120. Live: the reported session's 7 questions render as full agent bubbles (own headless Chrome, `/api/agent` aborted). No app update needed. | Pass |
| E85 | Screenshot: the terminal showed an agent line ("Confirmed: the data is still there, just renamed") that the dashboard chat did not. Claude Code 2.1.31x writes `thinkingDisplay: "updates"` on assistant entries; most thinking blocks are empty, but a few carry short user-facing text that the terminal prints like a reply. The parser dropped all thinking. Now a thinking block with text shows as the agent's message only when its entry has `thinkingDisplay: "updates"`; empty blocks and older raw thinking (no flag) stay hidden. Headless (`sdk-cli`) entries had only empty update blocks, so `agents.ts` is unchanged. Test: conversation "a thinking update shows as the agent's message" (update shown, empty and unflagged hidden). npm test 121/121. Live: `/api/conversation` for the reported session now has user, WebFetch, the update (312 chars), the question, the reply, in terminal order. Re-run: compare a session with updates side by side with its tmux pane. | Pass |
| E86 | Screenshot: `/usage` sent to a tmux session stayed a dashed bubble, "Sent to its terminal, not read yet". In a terminal, Claude Code's `/usage` is an immediate panel (`local-jsx`, `immediate: true` in 2.1.316) and is never written to the transcript (0 logged `/usage` across 20 days of transcripts), so the bubble never matched. Now a message starting with `/` sent to a terminal session drops its bubble once sent and opens the terminal card, so the panel shows and Esc closes it there. Logged commands (/effort, /model) still add their note to history; plain text keeps the dashed bubble. iPhone unchanged: it shows a toast, no bubble. Live check (own headless Chrome, `/api/agent` answered in the browser so nothing reached the pane, idle tmux session): `/usage` gives no bubble and the card open; "hello from the probe" gives the dashed bubble. npm test 121/121. | Pass |
| E87 | "cfind title": agents name what a chat is doing, like `cfind ask`. The CLI only prints a line (empty title: usage, exit 1); the daemon reads the call from the transcript. Title order: newest `cfind title` call or Claude `/rename` (`custom-title`), then Claude Code's `ai-title` (written once per session, so it never tracks later work), then the first message. Sidechain calls and commands that only mention it do not count; `ai-title` rows after a call do not replace it (`named` flag; monitor cache version 6). Chat: the call is a grey note "Title: …", no Bash row (Claude Bash, Codex function_call and single-call exec scripts); dashboard agents take it as `a.title`. Instructions added to `~/.claude/CLAUDE.md`, `~/.claude-personal/CLAUDE.md`, `~/.codex/AGENTS.md`; allow rules `Bash(cfind title:*)` in both Claude settings and Codex `prefix_rule(["cfind","title"])`. Tests: parser, CLI, dashboard agent, chat note (Claude + Codex), board title order (plain, ai, named with mention and sidechain, renamed). npm test 126/126. Live: ran `cfind title "Build cfind title"` in this session; `/api/metrics` title and `named`, one board card, chat header and the note in own headless Chrome; other open sessions now show their `ai-title`. | Pass |
| E88 | Closed sessions resume in tmux: a message to a closed local session (`create` with `sid`) runs `claude --resume <sid> <msg>` (profile `CLAUDE_CONFIG_DIR`, same `env -u` list as Open in terminal) or `codex resume <sid> <msg>` in a new tmux window, not a headless agent. Windows go to tmux sessions `cfind`, `cfind-2`, … at most 5 each, counted from `tmux list-windows -a` (no database; tmux is the state); an empty batch name is made again first. The message goes through a 0600 temp file read by `sh` (tmux refuses commands over ~16 KB, tested: 15000 ok, 20000 "command too long"), deleted at start. Server keeps a `started` record (status busy) at once, so a second send gets "open in a terminal"; after 1.5 s a dead process returns "The terminal closed right away". Reply `{terminal, queued, profile, sid}`: `queued` keeps older phone apps working. Web: hint "Starts it in tmux in <folder>", dashed bubble "Sent to its terminal, not read yet", Claude shows "Starting in a terminal…" until live; `/` commands drop the bubble and show the pane. Phone: toast "Opened in tmux", hints updated (simulator build ok). Tests (`test/tmux_resume.test.ts`, scratch tmux `-L`, fake claude/codex): 50 KB message with quotes, `$()`, backticks, newline reaches argv unchanged, no command run, no temp file left; Codex argv; 7 starts → cfind 5, cfind-2 2; killed `cfind` is made again; API: create → tmux, second send refused, dying program reported. npm test 128/128. Live: daemon restarted; headless Chrome with `/api/agent` answered locally checked hint, bubble, opening state. | Pass |
| E89 | Apple-style pass (emilkowalski apple-design skill), web + Mac app: `--spring` = critically damped spring (response 0.32 s) as CSS `linear()`, 0.48 s; buttons, icon/round/mode buttons scale 0.96 on press (0.1 s ease-out) and spring back; agent and child cards 0.985 unless a button inside is pressed; rows highlight on press. Select menu grows from its select (class `up` when placed above), `/` menu from the composer, dialogs and ⌘K drop from the top and fade out on close (`@starting-style`, `display`/`overlay` allow-discrete), toast rises 8 px, side-panel chat slides in from the right and back out (content emptied 300 ms after close unless reopened), full screen fades. Top bar is glass (76% bg, blur 20 px); its line, the chat header line and a new line above the composer show only while content is under them (scroll-driven animations; no line when nothing scrolls). Reduced motion: no scale/translate, sidebar fades in place, spinner pulses; reduced transparency and more contrast: solid sidebar/top bar, stronger lines and muted text. Letter spacing from size tokens (`--track-caption` 0.005em to `--track-hero` -0.025em). Toast for Open in terminal now says "Opened in tmux" (batches). npm test 128/128. Headless Chrome (default, reduced motion, more contrast): top line transparent at top / line when scrolled, blur, press scale 0.96 then none, palette opacity 0.29 at 40 ms then 1, typing works at once, palette stays displayed while fading out, header/composer lines by scroll position, drawer content kept during exit then emptied; before/after screenshots light and dark. Not run: Safari/WebKit (no WebKit build here); features without support fall back to the old static look. | Pass |
| E90 | Visible Apple redesign (approved from a prototype injected in headless Chrome): page #f5f5f7 / black, cards without outlines (radius 14, `--card-shadow`; hover and active as rings), large page title 28px bold with the bar title fading in from 30 to 70 px of scroll, section titles 17px, panel titles 15px, big numbers in `ui-rounded`, sidebar selection tinted blue, Messages-style bubbles (blue with white text for you, grey for the agent, radius 18 with a 6px corner; links, inline code and code blocks stay readable), composer radius 22 with a blue send button, buttons and fields radius 8. Dark: surface #1c1c1e, fields #2c2c2e. npm test 129/129. Screenshots light/dark: overview at top and scrolled, board, chat, palette; earlier checks (press, palette, scroll edges, drawer exit) still pass. | Pass |
| E91 | Terminal view typing: Backspace (BSpace), Delete (DC), Home, End are named keys; any other single character (A, 0, #, ;, unicode) goes as text through a tmux paste buffer without -p (send-keys -l drops a trailing `;`: real tmux test sent `a;` as `a`; paste buffer kept `a;`, `;`, `b\;`, `-n x`, `#{pane_id} $HOME`). Control characters stripped, 1-1000 characters, same process check. Web: one request at a time, adjacent text merged (typed `Ab0#;` with a slow stubbed server: `A`, then `b0#;`, then BSpace, DC, `x` in order); ⌘/Ctrl/Option combos stay with the page. Unit test with fake tmux in `test/live.test.ts`. Not covered: Option-typed symbols (ignored like before). | Pass |
| E92 | Search speed: the daemon keeps each transcript's searchable text and header in memory, keyed by path with size and mtime, and reads a file again only when it changes (store.test "search reads a transcript again only when it changes"). Cache keys for removed files are dropped on each full search. `warmSearch` fills the cache one file per event-loop turn when the daemon starts. Transcripts are read line by line in 1 MB pieces (`eachEntry`), never whole: lines crossing pieces, 3-byte characters split across pieces, a 3 MB line, empty, bad and non-object lines, with and without a final newline (store.test "transcript lines are read the same when they cross 1 MB pieces"). Real data: old and new readers give identical entries on all 252 local transcripts (largest 342 MB). Measured with the live daemon (`searchtime.cjs`): search 5.3-7.4 s before, 0.39-0.51 s after (the rest is the remote Mac Mini, about 0.47 s). Daemon RSS: 300-340 MB before, 721-731 MB with the cache and whole-file reads, 390-450 MB with line reads. Re-run: `cd ts && npm test`, restart the daemon, time a query twice, watch `ps -o rss= -p <pid>` for 3 minutes | Pass |
| E93 | Answer cards for terminal chats (2026-11-05, Linear STUB-131). A Claude chat in tmux that asks one single-choice question (AskUserQuestion) shows the same "Claude is asking" card as a dashboard agent; a pick presses the option's number in its pane. Probe first (Claude 2.1.318, personal profile, scratch `tmux -L cfind-probe`, scratch folder, `--settings` hooks): PreToolUse has `tool_name`, `tool_input.questions`, `tool_use_id`; PermissionRequest fires next with the same `tool_input` but no `tool_use_id`, so the card id is a hash of the kept questions; live record `status: "waiting"`, `tmux: "probe:@0.%0"`; the menu is `❯ 1. Red / 2. Blue / 3. Type something. / 4. Chat about this`, and the number key alone picks and sends (reply `ANSWER=Blue`). New in a fresh folder: the trust question starts on "No, exit", so Enter alone quits. Code: `recordSignal` keeps `choices` (header, question, multiSelect, option labels and descriptions, cut to fixed sizes) and sets state waiting; the next hook event replaces it. Monitor sets `choices` only on an open tmux session in state waiting. Action `live-answer {profile, sid, option}` takes the question and label from the monitor (not the page) and `answerMenu` presses the number only when the status is waiting, the process and pane check pass, and the flattened pane screen shows the question and `N. label`. Skip presses Esc. No typed answer in the card ("To type one, open the terminal view"); multi-select, several questions or more than 9 options keep the terminal view. The header terminal button swaps card and pane. Tests: collector (Pre and PermissionRequest give one id, PostToolUse and other tools clear), monitor (choices only for waiting + tmux), live (wrapped question still matches, wrong question or label, option out of range, idle, start-time mismatch, no pane: no keys). `npm test` 134/134, typecheck clean. Live end to end on a scratch server (own data dir, `CFIND_TMUX_BIN` = probe wrapper, Codex home scratch) with own headless Chrome: card "Which size?" with Small and Large, no typed-answer box, hint shown, terminal button shows the pane and back; click Large → one `live-answer` call with option 1 → pane `ANSWER=Large`, card gone; Skip → menu closed, reply SKIPPED; multi-select → no card, terminal view; no page errors. Default tmux server unchanged (`tmux ls` hash before and after). Not done: iPhone app, chats outside tmux, the user's own daemon (needs `npm run build` and a restart) | Pass |
| E7 | before the fix: Claude print mode without `--permission-prompt-tool stdio` | Write denied with no prompt. This was the old browser adapter behavior |

Personal Claude profile inference was not tested; it reported "out of usage credits"
in an earlier run and again on 2026-10-27 (E21 ran on Default).

## Browser layout checks (2026-10-27)

- Desktop 1512x1100 light and dark: user bubbles 28 px from the left edge, agent
  bubbles 28 px from the right edge, no horizontal page overflow.
- Mobile 390x844 light and dark: chat uses the full width, no element wider than the
  viewport outside scrollable code and tables.
- No page errors or console errors in any run.

## Performance

| transcript | `/api/conversation` |
| --- | --- |
| 147 MB Claude | 456 ms, 589 KB response, 400 shown, 1162 omitted |
| 77 MB Claude | 347 ms |
| 67 MB Claude | 225 ms |

Before 2026-10-28 a followed live session reloaded its whole transcript at most once
every 3 seconds, and the stream sent the full snapshot (about 530 KB) every 1.5 s.

### Live chat latency (2026-10-28)

| measure | before | after |
| --- | --- | --- |
| new transcript line → shown in an open chat (Chrome, 400-message chat, scratch daemon, 40 samples) | 1.5 to 4.5 s by design (1.5 s scan + up to 3 s reload throttle + full parse) | p50 19 ms, p95 23 ms, max 23 ms |
| render of a 400-message chat after one change | 10 ms | 0.25 ms (HTML kept per message object) |
| live stream bytes per update (real daemon, 675 sessions) | about 530 KB full snapshot | 13 bytes (only `updatedAt`) to 6 KB |
| stream bytes in 10 s after the first snapshot | 5.3 MB | under 10 KB |
| one streamed token of a dashboard agent | whole workspace (about 34 KB) | about 70 bytes (`append`) |
| `readConversation` on 64 real transcripts | 2345 ms | 851 ms, same output (SHA-1 of each result matched on the 63 files that did not change in between) |

How: the daemon watches each open chat's transcript (`fs.watch`, kqueue on macOS),
reads only the new bytes, and pushes the new or changed messages on
`/api/chat-events`. A second read after the watch starts catches a write made before
it; a 1 s stat poll is the safety net. The main stream sends `metrics-delta` and
`workspace-delta` (keyed upserts, removals, order, text appends) to clients that ask
with `?delta=1`; older clients still get full snapshots. Workspace frames are
coalesced to one per 16 ms. The monitor also refreshes within 30-200 ms when a file
changes in the hook `signals`, `live` and Claude `sessions` folders.

Check after 20 s of deltas on the real daemon: the page's merged snapshot equalled a
fresh `/api/metrics` (675 sessions, 307 usage rows, 90 days), apart from timing
fields; no console errors.

Scripts (session scratchpad): `latency-probe.mjs` (scratch HOME and daemon, headless
Chrome, appends lines and times when the chat shows them), `bytes.mjs`, `deltas.mjs`,
`live-check.mjs`, `golden.ts`.

## Known limits

- Input to a live terminal session works only through tmux (Claude records the pane in
  `sessions/<pid>.json`). Outside tmux the only option is Take over. `claude attach`
  covers background sessions only.
- tmux send appends to any draft typed in the terminal input box. A message sent mid-turn shows in the chat only after Claude absorbs it. Status "idle" can
  still have an overlay open (for example a slash-command picker); Enter would act on it.
- A bare pty (no terminal emulator) gets no session record; Claude waits for terminal
  replies. Real terminals and tmux are fine.
- Codex hooks run in the shared helper, so they cannot name the window or PID (see
  `feat_codex_live_record_test.md`). Codex input uses `codex queue` instead, chosen by
  `lsof` on the session file (works, but the helper's open-file behavior is not
  documented).
- A Codex session the dashboard continued itself (E14) runs in the dashboard's own
  app-server. Opening it in a Codex window at the same time gives two writers.
- Codex sessions open in a terminal are not detected while idle. Codex 0.164 runs
  threads in a shared `codex app-server daemon`; joining it is not tested or used.
- Images reach Codex queue and tmux sends as a path line in the text. The agent opens
  the file itself; the chat shows that line, not a picture.
- Uploads stay in `~/.context-find/dashboard/uploads` (mode 0600) and are removed after
  30 days, on the next upload. A queued or sent message whose file was removed shows no
  image.
- Claude transcripts store images inline, so the chat shows them; the 8 MB image budget
  per response can hide older ones.
- The chat view shows the newest 400 transcript messages. There is no "load earlier".
- Each live reload reads the whole transcript file (see Performance).
- Remote sessions use the plain line view and are read-only.
- Workspace agent memory keeps the newest 250 messages per agent.
- Codex `item/tool/requestUserInput` and MCP elicitation were tested only with the
  fake binary. Real Codex asks such questions rarely (mostly in plan mode).
- Claude "allow for this session" forwards only session-scoped suggestions. Rules that
  write to settings files stay in the terminal.
- After a daemon restart, workspace agents show "Stopped". The next message resumes
  the session.
- The daemon's URL token no longer changes on restart. Delete
  `~/.context-find/dashboard/token` and restart to get a new one (open tabs then need
  `cfind web` again).
- Claude's `shell` status is not documented. Its meaning (turn over, background shell
  tasks still running) comes from Claude Code 2.1.311's status list and one real session.

## Test leftovers

- Workspace cards from the runs above (ui-probe Claude agent, Codex curl agent,
  continued probe session, and older "dashboard connection test" cards). Remove them
  with "Remove card". Their transcripts stay in the tool stores.
- `probe-cwd/ui-probe.txt` and `probe-b.txt` in the session scratchpad.

## Rerun before you change this area

1. `npm test` in `ts`.
1. After a parser change: run `golden.ts` before and after on real transcripts, and
   `latency-probe.mjs` (p50 should stay under 50 ms).
2. Reload the daemon with `launchctl kickstart -k`, then `daemon status`.
3. In the browser, open one Claude and one Codex session: check left/right alignment,
   code copy, tool expand, and find.
4. Run E1 to E3 with the default Claude profile and E6 with Codex. Each costs one short turn.
5. Check desktop and mobile widths in light and dark.

## 2026-11-07: usage card for an account with only a weekly limit

Bug: the Default profile card said "Not available, Waiting for session telemetry" while
its status line was reporting every few minutes. Cause: since 2026-11-01 Claude Code's
status line input for that account has `rate_limits.seven_day` but no `five_hour`
(signals: 14 of 22 Default status lines have no `five_hour`, and every one since
11-01; the Personal account still sends both). The card waited for a 5-hour window
that never comes.

Fix (`dashboard.js` `quotaCards`, and the iPhone Usage tab): when telemetry exists, has no `session`, and has a
valid `week`, the headline is the weekly remaining with "Weekly remaining" (no 5-hour
row; the iPhone hides its Session row) and the weekly reset time. It is decided on each new status line, so an account that reports both again shows both again.

Live check (own headless Chrome, read only): Default card "72% | Weekly remaining · no
5-hour limit reported | 5d 2h to reset"; Personal card unchanged (session 77%, weekly
97%); Codex card unchanged ("Waiting for session telemetry", data 19 h old, so its
5-hour window has ended). No console errors.

Check the signals again with:
`jq -r 'select(.kind=="statusline") | [.updatedAt, .profile, .sessionId[0:8], (.rate_limits.five_hour|tostring)] | @tsv' ~/.context-find/dashboard/signals/*.json | sort -rn | head`

## 2026-11-07: outbox for busy terminal chats (STUB-137), server

Rule: a message for a Claude tmux chat that is not idle is held in `<dataDir>/outbox.json`
(0600, only the daemon writes it). It can be edited or unsent until the reply ends. When the
chat has been idle for 1 s, all held messages go in as one message (joined by a blank line).
A failed try waits 10 s. `outbox-send-now` types it at once and presses Ctrl+X Ctrl+S.
On restart, an item cut off while being typed comes back as `unsure` and is not resent
by itself.

Tests (`ts/test/outbox.test.ts`; O2 uses a scratch `tmux -L` server and a fake
`<data>/live/s1.json` record, with `cat` in the pane standing in for Claude):
| Case | Expected | Actual |
| --- | --- | --- |
| O1 restart with a held item and an item being sent | held stays held; sending becomes unsure | pass |
| O1 unsend while sending | refused | pass |
| O2 two sends while busy | both queued, nothing typed for 1.5 s | pass |
| O2 edit one, unsend the other, add a third | queue = edited + third, on disk | pass |
| O2 status becomes idle | one paste with both, typed once, queue empty | pass |
| O2 idle with empty queue | typed at once, no queue | pass |
| O2 Send now while busy | typed at once, removed from the queue | pass |

Re-run: `cd ts && npm run build && node --loader ./test/typescript-loader.mjs --test test/outbox.test.ts`

## Held messages in the chat view (STUB-137): ts/test/dashboard_outbox.test.ts

Real dashboard page in its own headless Chrome (playwright-core), temp CFIND_DATA_DIR. Outbox events are injected into the page's event stream and POSTs to /api/agent are caught in the browser, so no tmux pane or real daemon is touched (the daemon side is in outbox.test.ts).
- bubbles and notes for held, sending, unsure (with error line) and a closed chat (Copy and Unsend)
- Edit is inline; an outbox update during the edit keeps the text; Shift+Enter adds a line; Enter posts outbox-edit; Esc cancels and keeps the chat open
- Unsend posts outbox-unsend and removes the bubble; Send now and Send again post outbox-send-now
- "4 waiting" chip on the Sessions row and the Agents card
- no console or CSP errors

Re-run: `cd ts && npm run build && node --loader ./test/typescript-loader.mjs --test test/dashboard_outbox.test.ts` (CFIND_TODO_SHOT=/path/x.png saves a screenshot).
Not covered: the live-send `queued` branch against a real daemon (the composer drops its local bubble when `queued` is returned).

## 2026-11-07: outbox end to end (STUB-137), page + scratch daemon + scratch tmux

What: the real dashboard page in headless Chrome against a scratch daemon and a scratch tmux chat. This covers the `live-send` -> `queued` path that `dashboard_outbox.test.ts` only fakes.

Setup:
- Scratch daemon and chat: `cfind-apple/tools/phone-harness.mjs` (own HOME, data dir, port and `tmux -L cfind-phone-<pid>` socket). Start it from `ts/` with `node --loader ./test/typescript-loader.mjs <harness> $PWD`, with TMUX and TMUX_PANE unset. It prints `{base, token, sid}` and reads `state running|idle`, `screen` on stdin.
- Put the fake chat at its prompt first: `tmux -L cfind-phone-<pid> send-keys -t harness Escape` (it starts in a menu that drops typed text).
- Browser: `playwright-core` with `channel: "chrome"`, open `<base>/?t=<token>#sessions`, then `openSession(...)` for the sid. `S` is a global binding, not `window.S`.

| Case | Expected | Actual |
| --- | --- | --- |
| Busy chat, type 2 messages in the composer | 2 dashed bubbles, "Waiting until Claude finishes" | Pass |
| Edit one (Enter saves), Unsend the other | Text changes; other bubble goes | Pass |
| Wait 1.5 s while busy | Nothing on the pane | Pass |
| `state idle` | Bubble goes; pane shows `Got: final text` once; unsent and old text never | Pass |
| Busy again, type one, click Send now | Pane shows `Got: urgent one` and `Sent now` (Ctrl+X Ctrl+S) | Pass |

After the run: no `cfind-phone-*` socket left in `/tmp/tmux-<uid>/`. The user's daemon was restarted with `launchctl kickstart -k` after `npm run build`; `npm test` 164/164.

## 2026-11-09: ! commands as Shell rows, titles, and non-blocking tmux

What changed:
- `conversation.ts`: a `! command` in a Claude transcript (`<bash-input>` turn, then `<bash-stdout>/<bash-stderr>` turn, or one turn from the dashboard with `&lt; &gt; &amp;` escaped) is one "Shell" tool row: text `! <command>`, output under it, Failed when only stderr. Output with no open row gets its own row. Web and iPhone draw it like a dashboard agent's ! row.
- `store.ts` + `store.py` (parity): a session that starts with a ! command is titled `! <command>`; a leading `<bash-stdout>` turn is skipped.
- `live.ts`: every tmux, ps and lsof call that acts on a live pane is async (`execFile`, 3 s timeout; `queueCodex` 15 s). `sendToPane`, `sendKey`, `typeText`, `zoomPane`, `answerMenu`, `stopPane`, `codexHolder`, `queueCodex` return promises; `web.ts` awaits them. Only `startInTmux` and `procStart` stay sync. `ancestors` reads one `ps -A` table, not one `ps` per parent.

| Test | Expected | Actual |
| --- | --- | --- |
| `conversation.test.ts` "a ! command shows as one Shell row" | 4 Shell rows (2-turn, stderr only = error, escaped 1-turn, orphan output); no `<bash-` text | Pass |
| `golden.test.ts` "starts with a ! command" | TS and Python headers equal; title `! aws ec2 delete-volume …` | Pass |
| `live.test.ts` "a slow tmux does not stop the daemon" | fake tmux sleeps 1 s on paste-buffer; a 50 ms timer ticks ≥10 times during `sendToPane` | Pass |
| live, send-now, zoom, outbox tests after the async change | unchanged behavior | Pass |
| Real transcript from the user's screenshot (`readConversation`) | `! aws ec2 delete-volume …` row with output `DELETED`, 0 raw tags | Pass |
| Look: scratch daemon + headless Chrome, light and dark | Shell rows with Done / Failed | Pass |

`npm test`: 167/167. Daemon restarted after `npm run build`.

Rerun before you change this area: `node --loader ./test/typescript-loader.mjs --test test/conversation.test.ts test/golden.test.ts test/live.test.ts test/send_now.test.ts test/zoom.test.ts test/outbox.test.ts`.

## 2026-11-10: the page reloads itself after a dashboard build (Linear STUB-139)

**Why:** an open page kept its old code until a reload by hand. A fix was built at 15:25, and the bug showed again at 15:29.

**How it works:**

* **Build name:** the daemon names the build with the newest file time in the served `dashboard/` folder.
  * `index.html` gets it as `window.CFIND_VERSION`.
  * Each Mac `/api/events` stream gets it as a `version` event when it connects.
* **New build:** a 2 s check sends a new name to the Mac streams when it holds for 2 checks, so a half-copied build is not used. Phone streams never get the event.
* **Reload:** the page reloads only when nothing can be lost:
  * The window is hidden, or there was no key, click or scroll for 20 s.
  * No text in a visible field other than the message box, no message edit open, and no image attached.
  * At most one reload a minute.
* **Restore:** before the reload, the page saves the open chat and all drafts in `sessionStorage`. After the next full `workspace` event, it opens the chat again through `reopenChat` (shared with back and forward) and puts the drafts back.

| # | Case | Expect | Result |
|---|---|---|---|
| V1 | `/` | `CFIND_VERSION` is the build name, and the first stream event matches it, so the page does not reload | pass (`test/dashboard_reload.test.ts`) |
| V2 | New build while in use, or with an image attached, or with text in another field | no reload | pass |
| V3 | New build, idle, a chat open with a draft | reloads, the same chat opens, and the draft is back | pass |
| V4 | A second new build within a minute | waits | pass |
| V5 | Phone stream | no `version` event, and the Mac stream has one | pass (`test/devices.test.ts` A3/A4) |
| V6 | Real daemon after restart, then `npm run build` | page name = stream name, and a newer name arrives 4.0 s after the build starts | pass (`scratchpad/version-check.mjs`; the token is read from `service.json` and never printed) |

**Not covered:**

* The real Mac app window. A page opened before this change has no listener, so it needs one reload by hand.
* The page tests send the `version` event into the page and do not change the served files. A change to the served files would also reach dashboard tests that run at the same time.

**Re-run:** `test/dashboard_reload.test.ts`, `test/devices.test.ts`, and `scratchpad/version-check.mjs` against the live daemon.

## 2026-11-11: cfind Claude chats get Claude in Chrome

Problem: a chat started from cfind runs `claude -p --input-format stream-json`. Print mode ignores the profile's `claudeInChromeDefaultEnabled`, so the `mcp__claude-in-chrome__*` tools never loaded. `/chrome` does not exist in print mode.

Fix: `ts/src/agents.ts` gives `--chrome` when the profile's `.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`, or `~/.claude.json` for the default profile) has `claudeInChromeDefaultEnabled: true`. Only that key is read.

| # | Case | Result |
|---|------|--------|
| C1 | Real CLI 2.1.322, personal profile, `claude -p --input-format stream-json ... --no-session-persistence --model haiku`, no flag | init: 0 chrome tools |
| C2 | Same with `--chrome` | init: 20 `mcp__claude-in-chrome__*` tools, server `claude-in-chrome` connected |
| C3 | `agents.test.ts` fake claude: no `.claude.json`, setting false, setting true | `--chrome` only for true |
| C4 | Full suite | 187 pass |

Note: a chat already running keeps its old process. It gets the tools when cfind starts it again (daemon restart, sleep, or resume).

## 2026-11-19: `cfind ask --help` bubble, and the "Open: #N" line

- Bug: `cfind ask --help 2>&1 | head -15` showed a bubble `--help 2>` in the chat. `asks.ts` read the words after `cfind ask` as the question.
- Fix: `asks.ts` skips options (`--extra-dir X`, `--port X`, flags), treats `-h`/`--help` as no ask, stops an unquoted question at a redirect (`2>&1`), and accepts `cd <dir> && cfind ask ...` as the call. `cli.ts`: `cfind ask --help` and `cfind title --help` print the usage, not "waiting for your answer".
- Tests (`asks.test.ts`): help, `-h`, options before and after the question, redirect, `cd` prefix, quoted `cd` folder, `zsh -lc` with `cd`, Codex script with `--help`; CLI `ask --help` prints usage and adds no item. Real transcript that showed the bubble: 0 stray bubbles after the fix.
- "Open: #N in cfind todo" at the end of every reply came from the user's own CLAUDE.md / AGENTS.md rule, not from cfind. The rule now says not to list open items (they show in the dashboard and on the phone). Changed in `~/.claude/CLAUDE.md`, `~/.claude-personal/CLAUDE.md`, `~/.codex/AGENTS.md`.

## 2026-11-19: clickable file paths, previews, tool images (Linear STUB-140)

What: the daemon finds file paths in Claude and Codex messages (`ts/src/paths.ts`) and adds `links` to each message. The page and the iPhone app make them clickable. `/api/file` reads a linked file (image or text, never HTML as HTML). `/api/preview` gives a 10-minute key for an HTML page and its folder, served at `/preview/<key>/...` in a sandbox (opaque origin, no token in the URL). Images in tool results (Read of a PNG, Playwright/Chrome screenshots, Codex MCP images) show under the tool row.

Run: `cd ts && npm test` (194 pass). Focused: `node --loader ./test/typescript-loader.mjs --test test/paths.test.ts test/markdown.test.ts test/dashboard_files.test.ts`.

| # | Case | Expect | Result |
|---|------|--------|--------|
| P1 | `` `src/a.ts:12` ``, `~/proj/notes.md`, absolute PNG path, `src/` | links, line 12, kinds file/image/dir | pass |
| P2 | `[the page](site/index.html)`, `[a.ts](src/a.ts#L3)` | href links, line 3 | pass |
| P3 | `/api/upload`, `and/or`, `e.g.`, missing file, `https://.../a.ts` | no link | pass |
| P4 | path inside a fenced block | no link | pass |
| P5 | relative path, chat folder unknown | no link | pass |
| G1 | `/api/file` for a file no chat named | 403 | pass |
| G2 | `.env`, `~/.ssh/id_ed25519`, symlink to the key, `/etc/hosts` | not a link, 403 | pass |
| G3 | binary, over 2 MB text, folder | 415, 413, 415 | pass |
| G4 | HTML via `/api/file` | text/plain | pass |
| G5 | preview key: own folder ok, `../` 404, unknown key 404, idle 10 min 404, use keeps it | as expected | pass (mocked clock) |
| G6 | preview page: CSP `sandbox allow-scripts allow-forms; frame-ancestors 'self'`, no x-frame-options, `origin` is `null`, token not in URL | as expected | pass (Chrome) |
| G7 | `/api/file` without the token | 403 | pass |
| D1 | page: click `a.ts:12` | panel, line 12 marked | pass (Chrome) |
| D2 | page: image link, HTML link | image loads; page in iframe with its CSS | pass (Chrome) |
| D3 | page as Mac app (fake bridge): text file click | posts `open:<path>`, no panel | pass |
| D4 | page as Mac app: image, Show in Finder | panel, posts `reveal:<path>` | pass |
| I1 | transcript tool result with an image | `images` data URL on the tool row | pass |
| I2 | live Claude tool result with an image | saved as an upload id, text kept | pass |
| I3 | live Codex `mcpToolCall` with an image | upload id; no base64 in the output text | pass |
| I4 | page: screenshot under a tool row | click opens the viewer, row stays closed | pass (Chrome) |

Limits: the path must be under home, `/private/tmp` or `/private/var/folders`; `Library`, `.git`, keys, `.env*`, credentials and cfind's own files are never links. Agent tool images have their own 30/minute limit, share the 200 MB upload budget, max 4 per result.

Swift side (cfind-apple) is recorded in `feat_iphone_app_test.md` and `feat_mac_app_test.md`. The Mac "Open" also shows the file in Finder when its default app runs files (Terminal, iTerm, kitty, Ghostty, Python Launcher, Script Editor, Automator, Installer, Shortcuts).

Not tested: the Mac app and the iPhone app against the real daemon (they need a rebuild); remote-host chats (paths are on the other machine, so they do not resolve here).

## 2026-11-19: STUB-141 preview side panel, Markdown, CSV, PDF

The overlay file viewer is gone. A path a chat names opens in a panel to the right of the chat (`#preview-pane`), Claude-like: one preview per chat, its latest render.

Build and run:

```sh
cd ts && npm run build
unset TMUX TMUX_PANE
node --loader ./test/typescript-loader.mjs --test test/dashboard_files.test.ts test/paths.test.ts
npm test   # 194 pass, 0 fail
```

Needs Google Chrome (playwright-core `channel: "chrome"`, headless, its own browser). All files are synthetic, in a temp HOME.

Daemon (`paths.ts`, `web.ts`):
- New link kinds: `markdown` (.md, .markdown), `csv` (.csv, .tsv), `pdf`.
- `GET /api/file?path=&stat=1` returns `{mtime, size}`, with the same auth and refusals as the file route.
- `/api/file`: a PDF goes as `application/pdf` (max 20 MB); Markdown and CSV max 5 MB; other text max 2 MB.
- `POST /api/preview` accepts a PDF too. A PDF key opens only that one file, and its CSP is `frame-ancestors 'self'` with no sandbox, because a PDF viewer does not run sandboxed. HTML keys stay sandboxed and open the page's folder.
- Tool rows of tools that write files (Claude Write, Edit, MultiEdit, NotebookEdit; Codex `Edit files`, `apply_patch`) carry `links`, so the preview can follow them. For `apply_patch`, the paths come from the `*** Add/Update File:` lines. Read rows get no links.

Dashboard:
- A Preview button in the chat header shows when the chat has a preview. A dot means a new render came while the panel was hidden.
- Follow: the newest previewable link (html, markdown, image, pdf, csv) in the chat's messages becomes its preview. When a chat opens, its preview is set silently, and the panel does not open. After that, a new render opens the panel, unless the user hid it; then the button gets the dot.
- Live: while the panel is open, the file's mtime is checked every 2 s, and the panel draws it again when it changes.
- Renderers: text with line numbers and a marked line; Markdown through `cfindMarkdown.markdown` (safe, no raw HTML); CSV and TSV as a table with a sticky header, 2,000 rows and then "N more rows"; PDF and HTML in an iframe with a preview key; image with zoom.
- The panel is resizable (drag its left edge, kept in `localStorage` `cfind-preview-w`). Under 900 px wide it covers the chat.
- Per-chat previews and open/hidden state survive the self-reload (in the `cfind-reload` payload).
- Mac app: a click on a text file or a folder still goes to its own app (`open:`). Markdown, CSV, PDF, HTML and images go to the panel, which has Open and Show in Finder.

| Case | Expected | Actual |
|---|---|---|
| S1 chat opened with an HTML link in history | button shows, panel stays hidden | pass |
| S2 button click | panel opens; page CSS loads; frame origin `null` | pass |
| S3 click on `src/a.ts:12` | text, line 12 marked | pass |
| S4 follow: new reply names `notes.md` | panel shows it as Markdown; `<script>` stays text | pass |
| S5 hidden, then a new render | panel stays hidden, button gets a dot; click opens it, dot goes | pass |
| C1 CSV: quoted comma, quoted newline, `""` escape, 2,503 rows | correct cells; 1,999 rows shown; "503 more rows" | pass |
| R1 file changes on disk | panel draws the new content within 8 s | pass |
| P1 PDF render | iframe `/preview/<32hex>/report.pdf`, no sandbox, `application/pdf` | pass |
| P2 PDF key used for another file in the same folder | 404 | pass |
| S6 second chat with no preview, then back to the first | panel hidden, no button; first chat shows its own latest preview | pass |
| A1 Mac app (fake bridge) | text file goes `open:`; Markdown in panel; Open sends `open:<md path>` | pass |
| T1 Claude Write row / Read row in a transcript | Write row has a markdown link; Read row has none | pass |
| T2 Codex `apply_patch` row | link to the patched file | pass |

Not run: the real Mac app and WKWebView PDF view (the Mac app loads the dashboard from the daemon, so it needs no rebuild); a real chat writing a file while the panel is open.
Before you change this area again, run `dashboard_files.test.ts` and `paths.test.ts`.

## 2026-11-19: Copy file location

- Preview panel header: a **Copy Path** button copies the shown file's full path. It works in the browser and in the Mac app.
- Mac app: a right-click on a path link posts `menu:<path>`. `DashboardWebView.willOpenMenu` then removes WebKit's link and share items, which act on `#`, and puts Open, Copy Path and Show in Finder at the top. The path must start with `/` and be at most 2 s old. Open and Show in Finder use the same checks as `open:` and `reveal:`.
- Browser: a right-click keeps the browser's own menu, and the page does not prevent it.
- iPhone: the preview sheet title has a menu with Copy Path, for every kind of file.

| Case | Expected | Actual |
|---|---|---|
| Copy Path button | clipboard holds the full path; button shows "Copied" | pass (Chrome test) |
| Mac app (fake bridge) right-click on `src/a.ts:12` | `menu:<full path>` posted | pass |
| Browser right-click | `defaultPrevented` false | pass |
| Native menu shows Open / Copy Path / Show in Finder | items replace WebKit's link items | not run by the agent; built, signed, installed |
| iOS and macOS builds, Release signed build | succeed | pass |

## 2026-12-02: pi theme and Commit Mono

- Third theme `pi` (`:root[data-theme="pi"]`, palette from `~/.config/rice/pi-rollout-plan.md`). The theme button cycles light, dark, pi, light and shows the NEXT theme's icon (moon, pi glyph, sun). The palette has "Light theme", "Dark theme", "pi theme". `theme-color` meta is `#142433` in pi. The Mac app still gets `theme:<name>`.
- Every dark-only rule also matches pi through `:is([data-theme="dark"], [data-theme="pi"])`. Mac app glass: dark stays `#000`, pi uses `#142433`.
- Font: `--mono` and the body use `"CommitMono Nerd Font Mono"` with the old mono fallbacks. All `ui-monospace` stacks now use `var(--mono)`. A machine without the font falls back to the system mono.
- User bubble in pi is `#2f6f92`, not `--blue`: white on `#59a4c9` is 2.77:1, white on `#2f6f92` is 5.51:1.
- Contrast in pi (WCAG): text 14.81 on bg, 14.10 on surface; secondary 6.09 / 5.80; muted 4.19 / 3.99 (under 4.5, kept from the pi palette; `prefers-contrast: more` lifts it).

| Case | Expected | Actual |
|---|---|---|
| `dashboard_theme.test.ts`: cycle light, dark, pi, light | each click moves to the next | pass |
| pi after reload | still pi (localStorage) | pass |
| body in pi | bg `rgb(20,36,51)`, text `rgb(248,248,242)` | pass |
| `.preview-pane` in pi (dark-only rule) | bg `rgb(20,36,51)` | pass |
| body and `.bubble code` font | starts with CommitMono | pass |
| palette "Light theme", "Dark theme", "pi theme" | theme switches | pass |

Screenshots (light, dark, pi; overview and chat) were taken by hand against a seeded test server; no leftover black boxes in pi.
Not run: the Mac app and iPhone with pi (the apps are handled separately).
Before you change this area again, run `dashboard_theme.test.ts`.
