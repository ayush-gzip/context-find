# Sleep idle chats (STUB-138): test plan and results

## 2026-11-10: first build

### What it does

The daemon checks every 60 s. A chat is put to sleep when all of these are true:

* It is an idle Claude chat.
* It is not one of the 5 most recent chats.
* It is not exempt (see the keep-awake rules).

How a chat sleeps:

* **In tmux:** `/exit` is typed into its pane, and the pane stays at its shell.
* **Outside tmux:** cfind sends SIGTERM.
* **cfind's own dashboard agents:** cfind stops the agent's idle child process.

How a chat wakes, on a message or on **Wake**:

* `claude --resume <sid> --permission-mode <mode> --model <model>` is typed into the old shell.
* If that shell is not free, the command starts in a new window in the old tmux session. If that session is gone, it starts in a `cfind` session.
* A message waits in the outbox until Claude is idle again.

State lives in `<dataDir>/sessions.json`, in the form `{on, rows[]}`. Each row has a state:

| State | Meaning |
| -- | -- |
| awake | Claude runs. |
| sleeping | cfind is closing it. |
| asleep | cfind closed it, and cfind can wake it. |
| waking | cfind started Claude again. |
| closed | It ended some other way, for example you typed /exit. |

Live process checks set `awake`. The stored state is not trusted for that.

### Code

* **`ts/src/sleeper.ts`:**
  * `Sleeper`: the store, the check, the queue of sleep and wake jobs, and the backoff.
  * `transcriptFacts`: reads the mode, the model, and any pending ScheduleWakeup or CronCreate.
* **`ts/src/live.ts`:**
  * `draftOf`: reads Claude's input box.
  * `endChat`: closes a chat.
  * `paneSpots`: lists the tmux panes.
  * `typeInShell`: types the resume command into a shell.
  * `startOf`.
  * `startInTmux(cwd, cmd, session?)`.
* **`ts/src/web.ts`:**
  * The `sleep` SSE event.
  * The actions `wake` and `sleep-setting`.
  * `create` with an asleep sid: wake, then hold the message.
  * `live-send` while closing: hold the message.
  * A closed chat resumes with its mode, its model and its old tmux session.
* **`ts/src/agents.ts`:**
  * `resumeWords`, `sleepable`, `sleepAgent`, and `Agent.asleep`.
  * `resumeInTerminal(..., place)`.
* **`ts/src/chatfeed.ts`:** `watched(path)`.
* **`ts/src/monitor.ts`:** `LiveRecord.kind`.
* **Web:** `ts/src/dashboard/dashboard.js` and `.css`:
  * Asleep, Starting and Closing states.
  * The Wake button.
  * The board keeps asleep chats.
  * The held note "Waiting until Claude starts".
  * The settings switch.
* **iPhone app:** see `cfind-apple/feat_iphone_app_test.md`, 2026-11-10.

### Keep-awake rules

These chats never sleep, and they do not count against the 5:

* State busy, waiting or shell (background commands).
* Used in the last 10 min.
* Held outbox messages.
* The pane has the keyboard in a window shown by an attached tmux client. Other visible panes may sleep.
* The pane is in copy mode.
* The chat is open in a dashboard tab or on the phone.
* A helper agent of the chat wrote in the last 10 min.

These checks run at sleep time:

* A ScheduleWakeup that has not fired, or a CronCreate with no CronDelete.
* A draft in the input box, or no input box on screen (for example, a menu is open).

When `/exit` does not end Claude in 10 s, cfind presses Esc and Ctrl+U and leaves the chat running. It then backs off: 20, 40, 80, then 160 min, which is the cap.

* No SIGTERM in tmux. Claude may be asking something.
* No SIGKILL anywhere. It would leave the MCP helpers behind.

### Build and run

```sh
cd ts
npm run build
env -u TMUX -u TMUX_PANE npm test       # 181 pass on 2026-11-10
env -u TMUX -u TMUX_PANE node --loader ./test/typescript-loader.mjs --test --test-reporter=spec \
  test/sleeper.test.ts test/sleep_api.test.ts test/dashboard_sleep.test.ts
```

* Unset TMUX and TMUX_PANE for test runs.
* The tests use scratch tmux servers (`tmux -L cfind-sleep-*`) through `CFIND_TMUX_BIN`, and fake Claude through `CFIND_CLAUDE_BIN`.
* `CFIND_DATA_DIR` points `sessions.json` at a scratch folder.

### Test cases

| # | Case | Expect | Result |
| -- | -- | -- | -- |
| S1 | 9 chats: 1 busy, 1 waiting, 1 shell, 6 idle | Only the oldest idle chat sleeps. The row keeps the tmux session and the shell pid. | pass |
| S2-S5 | Recent, held, focused pane, open in cfind, helper wrote | Each one is kept, and the 5 most recent of the rest are kept. | pass |
| S6 | Draft in the box (real tmux and fake Claude) | Refused, and the draft is not changed. | pass |
| S7 | Pending ScheduleWakeup or CronCreate | Not slept, tried again in 10 min. | pass |
| S8 | `/exit` ignored (real tmux) | "did not close". The process stays alive, and the box is cleared. | pass |
| S9 | Close fails | Awake, `failures` 1, and not tried again before the backoff. | pass |
| S10 | Reused pid (wrong start time) | No key and no signal. | pass |
| S11 | Outside tmux | SIGTERM ends it. One that ignores SIGTERM stays alive with "did not stop". | pass |
| A1 | Dashboard agents | They share the 5 most recent with the terminal chats. The idle child is stopped, and `asleep` is set. | pass |
| W1 | Wake, shell free | The resume command is typed into the same shell, with mode and model. The state is waking. | pass |
| W2 | Wake, shell busy | A new window opens in the old tmux session. | pass |
| W3 | Two wakes, or a message while waking | One Claude only. | pass (unit and API) |
| W4 | Daemon restart during waking or sleeping | Both become asleep. They become awake again if Claude runs. | pass |
| W5 | Switch off | Nothing sleeps. The switch value is saved. | pass |
| W6 | A message arrives while the chat closes | It wakes right after it closes. | pass |
| W7 | Waking with no live record after 30 s | Asleep, with "Claude did not start". | pass |
| API | `create` to an asleep chat | `{terminal, queued, held}`. Claude starts once with `--permission-mode auto --model claude-opus-5-5`. The message is held. The `sleep` event shows `waking`. | pass |
| UI | Web: headless Chrome on the phone-harness daemon (`HARNESS_SEED=asleep`) | The chip, the board, Wake, the error line, the held note, and the switch work. | pass (`dashboard_sleep.test.ts`) |

### Real checks

**Real Claude 2.1.321** on a scratch tmux server, with `scratchpad/real-check.mts`:

* `/exit` closed it in 1.8 s.
* No child process was left.
* The pane showed Claude's own `claude --resume` hint.
* The resume command went into the same zsh, with the same sid and a new pid.
* After the wake, "Reply AGAIN" was answered in the same transcript, with the same model and mode.

**Bug found by the real check:** Claude draws a no-break space (U+00A0) after `❯`. `draftOf` saw no input box, so it refused every chat. It is fixed, and a unit case covers it.

**Test chats:** the check created 4 test chats in `~/.claude-personal/projects/-Users-ayush` (the "cfind sleep real check" sessions).

**Dry run on the live machine** (2026-11-10), with `scratchpad/dry-run.mts`, which decides but closes nothing:

* 20 Claude chats were live. 8 would sleep and 12 stay awake.
* The 12 that stay: 1 busy, 2 shell, 3 focused panes, the 5 most recent, and 1 other exempt chat.

**Bug found by the dry run:** the first rule treated every pane of a shown window as on screen, which kept 13 of the 20 chats. Work-2 shows 8 panes in one window. The rule now keeps only the focused pane.

**Bug found by the dry run:** sorting by file time ranked chats by a common touch about 1 h earlier. It now sorts by the last message (`lastActive`).

### Not covered yet

* Real Claude refusing `/exit` (for example, a confirm prompt).
* A Claude version that draws a different input box. In that case `draftOf` returns undefined, and the chat is simply not slept.
* The phone's waking and closing states against a real daemon. They have unit tests only.

### Before you change this area again

Run these again:

* `test/sleeper.test.ts`
* `test/sleep_api.test.ts`
* `test/dashboard_sleep.test.ts`
* `scratchpad/real-check.mts`, adapted. It needs a real `claude` and a few tokens.

Also do a dry run against the live chats before you enable a rule change.

## 2026-11-10: dark background, and reopening chats after a restart

### Dark background

* **Request:** "make this the bg", with a solid black image (576x492, one colour, #000 at full opacity).
* **Change:** in dark mode, `--tint-a` and `--tint-b` in `dashboard.css` are now `#000`. Before, they were navy and purple, and that tint showed through the sidebar glass. The page was already `#000`.
* **Light mode:** not changed.
* **Follow-up, "I don't see the bg change":** the Mac app shows its page over the window's frosted glass (`NSVisualEffectView`), and `.mac-app` made the page and sidebar see-through. So the glass, not the tints, set the colour. Now dark mode paints `html`, `body` and `.sidebar` `#000` in the Mac app, and the dark `--sidebar-bg` is `#000` (was `#1a1a1d99`).
  * **Check:** headless Chrome, dark, `scratchpad/bg-check.mjs` on the phone-harness daemon. Browser: sidebar `rgb(0,0,0)`, body tints `rgb(0,0,0)`. With `mac-app`: html, body and sidebar are all `rgb(0,0,0)`.
  * **Not checked:** the real Mac app window. It needs a page reload (Cmd+R).
* **Second follow-up, a screenshot of a full-screen chat:** the screenshot showed grey `#222225`. The open chat is `aside#drawer.drawer.full`, which paints `--surface` (`#1c1c1e`), and its `.composer` also paints `--surface`. The first fix did not cover them. Now, in dark mode, `.drawer.full` and its `.composer` use `--bg` (`#000`). The side panel (a chat that is not full screen) keeps `--surface`, because it is a raised panel over the board.
  * **Check:** `scratchpad/bg-chat.mjs` opens an agent chat in headless Chrome, dark. `elementsFromPoint` shows that the drawer paints `rgb(0,0,0)`, and 5 pixels on the screenshot are `0 0 0`. The composer box and the cards stay `#1c1c1e`. 185 tests pass.

### Reopen after a restart

* **Mark lost chats:** each check records `seenAt` for every chat it sees running. The check also records the tmux session, window index, pane index and window layout.
  * Some rows are awake but have no process now. If the Mac booted after `seenAt` (`kern.boottime`), the row becomes `asleep` with `lost: true`. The same happens if the chat had a pane and the tmux server started after `seenAt` (`#{start_time}`), or no tmux server runs.
  * In any other case the row becomes `closed`, for example when you closed the pane yourself.
* **Events:** the `sleep` event carries `lost: N`.
* **Reopen** (`{action:"reopen"}`) starts the lost chats again:
  * It starts all of them when sleep is off, or the 5 most recent when sleep is on. The rest stay asleep, and Wake or a message starts them.
  * `live.ts reopen()` rebuilds them in tmux:
    * Each tmux session comes back by name (`new-session`, or `new-window` if the session exists).
    * The chats of one window become panes (`split-window`, with `tiled` after each split).
    * The saved layout is used when it fits. tmux refuses a layout with a different pane count, and then `tiled` stays.
* **Login shell:** each pane runs your login shell: `$SHELL -ic '<resume command>; exec $SHELL -l'`. The pane stays at a shell after Claude ends. The shell keeps its pid, so a later wake types into it. Woken chats that need a new window use the same wrapper.
* **Not now** (`{action:"reopen-dismiss"}`) clears `lost`. The chats stay asleep.

| # | Case | Expect | Result |
| -- | -- | -- | -- |
| R1 | 8 chats are seen, then the Mac restarts (no processes, boot after `seenAt`, no tmux server) | All 8 are asleep and lost, and their shell pid is cleared. | pass |
| R2 | Reopen with sleep on | 5 start: chats 4-7 in one Work-2 window (by pane index, with the saved layout) and chat 3 in Work. The other 3 stay asleep. `lost` is 0. | pass |
| R3 | You close a pane while the server still runs | The chat is closed, not lost. | pass |
| R4 | The tmux server restarts | Its chats are lost. | pass |
| R5 | Not now | `lost` is 0, and the chats stay asleep. | pass |
| R6 | Reopen with sleep off | All 7 start. | pass |
| R7 | Real tmux: `reopen()` into an existing session and a missing one, with a quote in an argument | Work gets a new window with 2 panes, and Gone is made again with 1 pane. All 3 chats start with the right argv. After `/exit`, the pane stays with the same shell pid. | pass |

The scratch tmux tests set `ZDOTDIR` to the scratch folder, so `zsh -i` does not read your own startup files.

**Real check:** `scratchpad/reopen-check.mts` passed. It used `reopen()` with real Claude 2.1.321 and your real login shell, on a scratch tmux server.

* The chat resumed through `zsh -ic` with your startup files.
* The live record named the new pane.
* `/exit` closed it.
* The pane stayed, with the same shell pid.
* Claude printed `Resume this session with: claude --permission-mode auto --model claude-fable-5-2 --resume <sid>`.

## 2026-11-19: a chat stopped at a startup question

Bug: after the tmux server died, Reopen resumed a chat whose folder had a new project MCP server (playwright). Claude stopped at "New MCP server found in this project" and recorded no session. After 30 s cfind marked it asleep ("Claude did not start"), so each Wake or held message started another `claude --resume <id>`. Three copies were stuck at the same question, and the chat showed "Starting" with no way to answer it.

Fix:
- `live.ts resuming(profile, sid)`: finds a process whose args are `…/claude … --resume <sid>`, and its tmux pane through the parent chain. A shell whose command line holds the words in quotes does not match. Only ids of `[\w-]+` are accepted.
- `Sleeper.wake`: when such a process exists, the chat goes to waking and nothing new starts.
- `Sleeper.tick`: a waking chat past 30 s stays waking, with no error, while its resume process runs.
- `web.ts terminalOrStarting`: `/api/live-screen` and the live-key, send and stop actions also find a waking chat's pane through `resuming`. You can read and answer the question from cfind's terminal view.
- Dashboard: a waking chat shows its terminal view and the terminal button (`waking(s)` in `termShown`).

| Case | Expected | Actual |
|---|---|---|
| `resuming.test.ts`: fake `claude --resume <id>` process | found, status `starting`; quoted shell words not found; other id not found; odd id refused | pass |
| `sleeper.test.ts`: wake, then Claude waits at a question for 31 s | stays waking, no error | pass |
| same, asleep again while the process runs, then Wake | waking; no second start or typing | pass |
| `dashboard_sleep.test.ts`: chat in `waking` | terminal card shows, terminal button pressed; gone when awake and idle | pass |
| `npm test` | 196 pass | pass |

Live cleanup on 2026-11-19: ended the 2 extra copies (pid 53722 in Work-4:1.2, pid 49039 in Work-4:2.1, and closed window 2). The copy in Work-4:3.1 (pid 51801) still waits at the question.

## 2026-12-03: scratch tmux servers must not read ~/.tmux.conf

* **Bug:** the tests started scratch servers with `tmux -L <socket>` and no `-f`. The server read `~/.tmux.conf`, and tmux-continuum (`@continuum-restore on`) restored the saved layout and ran `claude --resume` in it. `kill-server` raced the restore script, and the script started the server again. Two servers (`cfind-sleep-29640`, `cfind-agy-60018`) held 6 copies of 3 real chats from 2026-12-02. The copies had lower pids, so `liveRecords()` gave them first, and `checkPane` refused: "The tmux pane no longer runs this session".
* **Fix:** every scratch tmux call and wrapper script in `ts/test/*.ts` passes `-f /dev/null`.
* **Run:** `cd ts && npm run build && node --loader ./test/typescript-loader.mjs --test --test-reporter=tap test/sleeper.test.ts test/agy_tmux.test.ts test/sleep_api.test.ts test/open_terminal.test.ts test/zoom.test.ts test/outbox.test.ts test/send_now.test.ts test/tmux_resume.test.ts test/agy_acp.test.ts`. Result: 43 pass.
* **Leak check after every tmux test run:** `pgrep -fl '^tmux -[LS]'` shows no scratch server, and `pgrep -fl 'claude --resume' | wc -l` does not change.
* **Rule for new tests:** a new scratch tmux server must use `-f /dev/null`.
