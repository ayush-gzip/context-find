# cfind todo: test plan

Linear: STUB-135.

## 2026-11-07: store, CLI, server API, hooks

Build and run:
```sh
cd ts && npm run build
node --loader ./test/typescript-loader.mjs --test test/todo.test.ts test/collector.test.ts
```
Tests use a temp `CFIND_DATA_DIR` and a temp project with a `.git` folder. No real data.

| Case | Expected | Actual |
| --- | --- | --- |
| T1 subfolder of a git project | the git root is the project | pass |
| T1 folder without git | the folder itself | pass |
| T2 same words, other case and spaces | same id, not added twice | pass |
| T2 done question asked again | new item | pass |
| T2 unknown id | error "No item #99" | pass |
| T3 8 processes x 20 adds at once | 160 items, 160 unique ids, no lock or temp file left | pass |
| T4 lock file 60 s old | removed, write goes on | pass |
| T5 `cfind ask` with CLAUDE_CODE_SESSION_ID | question added with chat {claude, sid} | pass |
| T5 `cfind todo --hook` with stdin cwd | JSON hookSpecificOutput.additionalContext, questions then goals | pass |
| T5 hook with nothing open, or bad stdin | no output, exit 0 | pass |
| T6 GET/POST /api/todos | answer, add, done stick in the file | pass |
| T6 POST with a root that has no list | refused, no file made | pass |
| T6 no token | 403 | pass |
| T6 agent writes from another process | `todos` event on /api/events within 3 s | pass |
| collector: Claude install twice | one todo hook, not async | pass |
| collector: Codex install twice | one SessionStart hook, other hooks kept | pass |

Live checks:
- Real hook command from `~/.claude-personal/settings.json`, piped `{"cwd": ".../context-find/ts/src"}`: prints the context-find list. Pass.
- Real Claude Code (`claude -p --no-session-persistence --model haiku`) in a scratch git project with a scratch `CFIND_DATA_DIR`, TMUX and TMUX_PANE removed so the pane hook does not tag a real pane: the model listed "#1 (goal) Paint the shed blue" and "#2 (question) Use oak or pine for the gate?". Pass.
- Real Codex (`codex exec --ephemeral -s read-only`, CLI 0.164.0): SessionStart hooks run, but the new hook is skipped until it is trusted once in the Codex TUI. The model said NONE. Not yet verified: run the same command again after trust.

Not done:
- `sandbox_workspace_write.writable_roots` in `~/.codex/config.toml`: the auto-mode classifier blocked the edit. Without it a sandboxed Codex chat cannot write the list.

Re-run before touching this area: T1-T6, the collector tests, and the live Claude check above.

## Dashboard To do view (test/dashboard_todos.test.ts)

What it checks, in its own headless Chrome (playwright-core, channel chrome) against a temp CFIND_DATA_DIR with synthetic items:
- nav badge counts open questions across projects; Overview "Open questions" card lists them
- project with open questions first; Questions before Goals; item text is never parsed as HTML
- ticking a goal calls done and moves it under Done; unticking reopens
- Answer saves the answer, shows the "Saved. The agent sees it next time it runs cfind todo." note when no chat is found
- Add goal, two-step Remove; no sideways scroll at 390 px; no console or CSP errors

Re-run: `cd ts && npm run build && node --loader ./test/typescript-loader.mjs --test test/dashboard_todos.test.ts`
(set `CFIND_TODO_SHOT=/path/shot.png` to save a screenshot). Skips if Chrome or Playwright is missing.
Not covered: sending the answer into a live chat (needs a real session in the metrics snapshot).

## 2026-11-07: review fixes and live check

- An answer goes only to a chat that is open now (`s.open`). Before, the dashboard could resume a closed chat in tmux (`create` with sid) just to deliver an answer.
- `test/asks.test.ts` "cfind ask exits 0" ran the real CLI in the repo with the real data dir. Now that `cfind ask` writes the list, it added "Go?" to the real context-find list. The test now uses a temp cwd and `CFIND_DATA_DIR`. Check: hash `~/.context-find/dashboard/todos/*.json` before and after `npm test`; they must match. Result: unchanged.
- Full suite: 159/159 pass.
- Live: daemon restarted (`launchctl kickstart -k gui/$(id -u)/com.context-find.dashboard`). Own headless Chrome (playwright-core, channel chrome), read only: badge 6, two projects (ayush, context-find), questions show the asking chat's title as a link, no console or CSP errors.
- Not tested: an answer sent into a live chat. A live send types into a real tmux pane, and real panes are off limits for tests.
- Codex sandbox write, after the user added `writable_roots`: `codex exec --ephemeral --skip-git-repo-check -s workspace-write` in a scratch `git init` folder ran `cfind todo add` and it printed "added #1". Pass. The scratch list file was then deleted.
- 2026-11-07: added `cfind todo ask "QUESTION"` (adds a question without marking the chat as waiting). Reason: a real chat with 3 open questions filed them as goals, since `cfind ask` takes one question per turn. T5 covers it; todo + asks tests 14/14 pass.
- 2026-11-07: the demo video was removed from the repo. `playwright-core` 1.64.1 is now a dev dependency of `ts/`, and both browser tests import it by name. `dashboard_render` and `dashboard_todos` pass.

## Dashboard chat To do panel and step chips (STUB-136, same test file)

Second test in `ts/test/dashboard_todos.test.ts`, synthetic data, own headless Chrome:
- steps are hidden from the project To do view and the nav badge counts only open questions
- "2/4" chip on the Agents card and the Sessions row of the chat that has steps
- chat header To do button: count (open questions + open steps), panel lists only this chat's items, "2 of 4 done", done steps struck through
- Add step posts kind step with this chat's {source, sid}; ticking a step moves progress to "3 of 5 done"
- a chat in a folder with no list shows "No steps yet. Agents add them with cfind todo step." and no Add step field

Re-run: same command as above. Not covered: answering from the chat panel into a live chat (needs a real open session).
- 2026-11-07 live, after the STUB-136 build and a daemon restart: this chat added 3 steps with `cfind todo step`. Sessions row shows "0/3"; header count 4; the panel lists its 2 questions, 3 steps and goals; no console errors. Full suite 161/161.
