# context-find

Find every Claude Code and Codex conversation you have ever had, across projects and machines, then read it and keep talking to it from a dashboard.

`context-find` reads your existing local transcripts and does not upload them.

- **Claude Code + Codex in one place.** Search both transcript stores at once.
- **Cross-machine search over SSH.** Search another machine without installing an agent there.
- **Live local dashboard.** Monitor usage and running agents, browse sessions, and chat through your installed tools.
- **A background service.** `cfind` starts it; the dashboard and the Mac and iPhone apps are where you work.

## Install

Requires git, Node 18 or newer, and npm. On macOS or Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/ayush-gzip/context-find/main/install.sh | bash
```

Or clone it yourself:

```sh
git clone https://github.com/ayush-gzip/context-find
./context-find/install.sh
```

The installer clones or updates the repo under `~/.local/share/context-find`, builds it, symlinks `context-find` and the short alias `cfind` into `~/.local/bin`, and adds that directory to your `PATH` in `~/.bashrc` and `~/.zshrc`. Open a new shell afterwards.

Windows works at runtime too: clone the repo and run `npm install && npm run build` inside `ts`.

## Quick start

```sh
cfind                    # start the background service
cfind daemon install     # also start it at login (macOS) and add the Claude collectors
cfind --list-machines    # see every machine it can search
```

Then open `http://127.0.0.1:4319`. Search, read, and continue conversations there.
`cfind` no longer searches in the terminal; a query on the command line is refused.

## Live dashboard and daemon

```sh
cfind                  # same as daemon start
cfind daemon install   # install collectors and macOS login startup; start now
cfind daemon status    # show the running daemon
cfind daemon stop      # stop it, including the current launchd job
cfind daemon start     # start collection in the background
cfind daemon           # same as daemon start
```

`service` is an alias for `daemon`; `cfind service` alone shows status.
The dashboard defaults to `http://127.0.0.1:4319`. Use `--port N` when installing
or starting to select another port.

The daemon checks for new and changed transcript files every 1.5 seconds, reads
only appended records, and sends live updates to the browser. macOS login startup
uses `~/Library/LaunchAgents/com.context-find.dashboard.plist` with `RunAtLoad`
and `KeepAlive`. Use `cfind daemon install` again to re-enable login startup after
stopping it. `daemon start` starts a detached process; `install` adds launchd
supervision. The daemon runs while you are logged in; it does not prevent sleep.

The dashboard includes:

- Light and dark appearance, session and weekly remaining quota, and reset timers.
- Separate analytics for Codex, `~/.claude`, and `~/.claude-personal`, plus configured
  extra Claude stores. Environment overrides are respected.
- Date and profile filters, daily token charts, model and project breakdowns, cache
  usage, and vendor-reported API value when available. API value is a partial
  list-price estimate, not a subscription bill.
- Session search, project filters, and find within a conversation.
- A chat view for each session: agent replies on the left, your messages on the right,
  Markdown and code blocks with copy buttons, and expandable tool calls with their
  input and output. Remote sessions keep the plain transcript view.
- A message box in the chat view. Enter sends; Shift Enter adds a line. While an agent
  works, new messages wait in a queue that you can edit. Stop ends the current reply.
- Images: attach up to 4 PNG, JPEG, GIF or WebP files (10 MB each) with the image
  button, paste, or drag and drop. Browser agents get the image itself. Codex queue
  and tmux sends get the saved file's path in the text, and the agent opens it.
  Images in transcripts show in the chat; click one to view it large.
- Approval and question cards: allow once, allow for this session, or decline. Click an
  option to answer a question, or type your own answer. For Claude, a message typed
  while an approval waits declines it and tells Claude what to do instead.
- Agent cards for browser workspace agents and for every session open in a terminal
  (idle ones in the Idle lane), with child agents.
- Subscription sign-in through the installed Codex and Claude tools. Credentials
  remain with those tools; the dashboard does not read credential files.

An external active session is **observed**, not silently resumed into a second
process. Its chat view follows the transcript live. If the session runs in tmux (Claude
records the pane), the message box types into that pane while the agent waits at its
prompt or works on a reply; while a menu or question is open the box is read-only. Outside tmux the box is
read-only, and **Take over** (two clicks) stops the terminal process after checking its
PID and start time, so the session continues here. For Codex, the dashboard checks
which process has the session file open: if Codex's shared background helper has it,
the message goes through `codex queue` (it runs now, or after the current reply); if a
`--no-daemon` Codex window has it, the box refuses; if nobody has it, the session
continues here. An inactive
local session can be continued from its chat view: the first message starts a browser
agent that resumes the session, and the earlier messages stay visible above it. Child
transcripts can be selected once the tool has written them locally. Unknown or stale
activity is labelled.

Codex live-record collection is not installed: with CLI 0.163.0 and shared server 0.164.0, lifecycle hooks run in the server and inherit its PID ancestry and tmux pane, not the attached TUI's identity. The collector must not guess ownership from those values. See `feat_codex_live_record_test.md` for the real-run evidence. The dashboard uses `codex queue --thread <SESSION_ID> --message <TEXT>` instead (see above).

Claude collection is added alongside existing hooks. The existing status-line
command is wrapped, and its output is preserved. Original settings are backed up
at `settings.json.cfind-backup` in each profile. Existing sessions may need to be
restarted to load hooks; quota telemetry arrives when a terminal status line runs.
Print/SDK sessions do not necessarily publish quota telemetry. The UI never fills
missing quotas with estimated values.

### Goals and open questions (`cfind todo`)

Each project has one list of goals and open questions. The project is the git root
of the folder an agent works in. Agents use these commands:

```
cfind todo                      # show the open items
cfind todo add "GOAL"           # add a goal
cfind todo ask "QUESTION"       # add a question, without marking the chat as waiting
cfind todo step "STEP"          # add a step that belongs to this chat
cfind ask "QUESTION"            # mark the chat as waiting, and add the question
cfind todo answer N "ANSWER"    # record an answer given in chat
cfind todo done N               # close an item (reopen N, drop N)
```

The dashboard's To do view shows every list, without steps. Each chat's To do button shows its own steps, questions and goals. You can tick items, add goals, and
answer a question there. The answer is also sent to the chat that asked it.
`cfind daemon install` adds a SessionStart hook to each Claude profile and to
`$CODEX_HOME/hooks.json`. The hook gives a new chat its project's open items.
Codex asks once to trust the new hook. Codex can write the list from its sandbox
only when `~/.context-find/dashboard/todos` is in `sandbox_workspace_write.writable_roots`
in `config.toml`. The lists are saved in `~/.context-find/dashboard/todos`, one
file for each project, never in the repo.

Metadata, token buckets, parser offsets, recent browser-workspace messages, and
selected telemetry are saved privately under `~/.context-find/dashboard`.
Attached images are saved in its `uploads` folder and removed after 7 days. They may use up to 200 MB, and up to 30 can be attached in a minute.
The collector does not copy full transcripts. Browser agents use the installed
tools, which can write files and execute commands under their normal permission
rules. Closing a tab does not stop an agent; use its Stop control.

## iPhone and Mac apps

The native apps live in [cfind-apple](https://github.com/ayush-gzip/cfind-apple). They
show the same sessions, agents, usage and chat as the dashboard. The Mac app connects to
this daemon directly and posts notifications when an agent needs you or finishes. The
iPhone app reaches the Mac through Tailscale (`tailscale serve --bg 4319`) and pairs
under Connections > Pair an iPhone. Each phone gets its own token; the Mac stores only
its hash, and removing the phone under Connections cuts it off. Phones cannot pair other
devices or sign in to the tools.

## Why

Claude Code's `--resume` lists sessions for the directory you launched it from. Codex's picker is similarly tied to where the session lives. That means the conversation where you solved something can be hard to find unless you remember the project folder, tool, and machine.

Most of the time you remember a phrase instead.

`context-find` searches the raw transcript text from both tools, across every directory and every machine you can reach, and puts you back inside the conversation you meant.

## Contents

- [Command reference](#command-reference)
- [Two agents](#two-agents)
- [Other machines](#other-machines)
- [Safety](#safety)
- [How it works](#how-it-works)
- [The remote agent](#the-remote-agent)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

---

## Command reference

```
cfind [daemon start|stop|status|install] [options]
```

| option | meaning |
| --- | --- |
| `--extra-dir DIR` | also read this Claude config dir, for example `~/.claude-personal`. Repeatable. Saved for later starts of the background service (login, restart); a running service uses new folders after `cfind service stop` and `cfind`. |
| `--onboard-external` | add an SSH machine interactively |
| `--list-machines` | show every machine that can be searched, and what it holds |
| `--port N` | dashboard port (default 4319) |
| `--debug` | print application diagnostics to stderr |
| `-h`, `--help` | usage |

With no command, `cfind` starts the service (`daemon start`).

### `--list-machines`

```
  machines context-find can search

  ╭────────────────────┬────────┬───────┬───────┬──────────────┬───────────────╮
  │ MACHINE            │ CLAUDE │ CODEX │ TOTAL │ LAST USED    │ STATUS        │
  ├────────────────────┼────────┼───────┼───────┼──────────────┼───────────────┤
  │ this machine       │    189 │   136 │   325 │ 1 second ago │ ready         │
  │ you@192.0.2.10     │    315 │     3 │   318 │ 4 weeks ago  │ ready in 0.3s │
  │ build-box          │      - │     - │     - │ -            │ unreachable   │
  ╰────────────────────┴────────┴───────┴───────┴──────────────┴───────────────╯

  643 conversations across 2 machines
  build-box did not answer: ssh: connect to host build-box port 22: Operation timed out
```

`LAST USED` is the most recent conversation on that machine, which tells you whether a box is still in play. `STATUS` carries the round trip time, so a slow host is visible before it slows a search down. Failure messages print below the table rather than inside it, so a long ssh error cannot distort the columns.

Exits non-zero if any machine failed to answer, so it works as a health check.

---

## Two agents

Claude Code and Codex both keep local transcripts, in different places and different formats. `context-find` reads both, shows them in one list with a coloured badge per row, and hands each back to the tool that owns it.

| | Claude Code | Codex |
| --- | --- | --- |
| store | `~/.claude/projects` | `~/.codex/sessions` |
| override | `CLAUDE_CONFIG_DIR` | `CODEX_HOME` |
| layout | one file per session | `rollout-<time>-<uuid>.jsonl`, by date |
| session id | the file name | `session_meta.session_id` |
| turns | flat `type: user` records | `response_item` envelopes |
| git branch | recorded | not recorded, shown as `-` |
| resume | `claude --resume <id>` | `codex resume <uuid>` |
| noise hidden | `<system-reminder>`, hook output, slash-command wrappers, IDE notices | `# AGENTS.md instructions`, reasoning blocks, inter-agent messages |

A scan reads both agents in one pass, and the dashboard's profile filter narrows the finished list. Discovery, scanning and the ssh protocol have no notion of a selected agent, so there is one code path rather than a mode threaded through every layer. Reading both costs nothing measurable: a full local scan of 325 transcripts takes about a fifth of a second.

---

## Other machines

Put one ssh target per line in `~/.context-find/hosts`:

```
# ~/.context-find/hosts
mini
you@192.0.2.10 -i ~/.ssh/id_ed25519 # context-find:os=posix
build-box -p 2222 # context-find:os=windows
prod-jump -J bastion.example.com
```

A line is an ssh target followed by any ssh options you want, passed through unchanged, with a leading `~` in a path expanded. So a host needing a specific key, a non-standard port or a jump box works with no `~/.ssh/config` entry. The optional `context-find:os` suffix selects the remote Python command. Old lines without the suffix default to macOS, Linux or Unix.

Use `cfind --onboard-external` to enter the target and key path, then type `m` or `w` for the remote OS.

Dashboard searches then cover those machines too. Local results appear immediately and each host adds its rows as it answers, so a sleeping machine never delays the page. The service reads the hosts file when it starts, so restart it (`cfind daemon stop && cfind`) after adding a machine. Remote sessions are read-only in the dashboard.

### Nothing to install on the far side

`context-find` pipes its own scanner to the remote Python over ssh stdin. The remote searches its own transcripts and returns only what matched. There is no agent, no daemon, and no package to keep in sync across machines. Upgrading the tool on your laptop upgrades what runs everywhere.

Requirements on a remote: ssh access with key auth, plus `python3` or `python` on macOS, Linux and Unix, or the `py` launcher on Windows. If the interpreter lives somewhere unusual, `--onboard-external` asks for the exact command and pins it per host in the hosts file's `python=` field.

```
# ~/.context-find/hosts
build-box -i ~/.ssh/key # context-find:os=posix python=/opt/py/bin/python3
```

A host that is asleep, unreachable or misconfigured prints one warning line and the search continues without it. One bad host never fails the run.

---

## Safety

Search reads transcripts without modifying them or maintaining a search index. The dashboard stores local metrics, transcript metadata, and recent browser-workspace messages. Nothing is uploaded by the collector. Prompts sent through browser agents go to the selected tool’s provider under its existing account. Remote searches run over your existing SSH trust.

This is deliberate. Transcripts hold whatever you have pasted into a prompt, which in practice means account identifiers, customer data, internal hostnames and sometimes credentials. A synced or cached copy of that corpus is a far larger thing to protect than the transcripts already sitting under your home directory. The dashboard cache stays on this machine, under your home directory, with private file permissions.

The tradeoff is that a machine must be reachable at the moment you search it. If yours sleeps, enabling wake on network access, or putting both machines on a private mesh such as Tailscale, closes that gap without leaving a copy of anything at rest.

Details worth knowing:

- Remote scanner arguments use Base64-encoded JSON, so neither POSIX nor Windows shells interpret their contents.
- Non-interactive ssh runs with `BatchMode=yes`, so a misconfigured host fails fast instead of hanging the interface on a password prompt.
- Error messages show the host label only, never the key path from your hosts file.

---

## How it works

Both tools write conversations as JSONL under your home directory. `context-find` reads those files directly and never modifies them.

- **Every store on the machine is searched.** Setting `CLAUDE_CONFIG_DIR` for some shells splits your history in two; `context-find` reads both it and `~/.claude`. On the machine this was built on, that was the difference between 64 and 68 results for the same query.
- **Subagent sidechains are skipped**, since they have no session of their own to resume.
- **Injected preambles never become a summary.** Hook output, system reminders, IDE notices, slash-command wrappers and Codex's AGENTS.md block are not what you typed, so the row shows the first thing you actually said.
- **Sorted by last activity**, not by when the session started.
- **Progressive results.** Local rows draw in about 0.27 s even when a configured host is powered off and will take ten seconds to time out.

---

## The remote agent

The tool is a single TypeScript front end. Remote-machine search is the one place Python survives: `src/context_find/store.py` is a self-contained, standard-library-only scanner that the TypeScript build ships as an asset in `dist/` and pipes over ssh to remote hosts. Python is chosen there because `python3` is already on almost every machine, while Node usually is not, so a remote needs nothing installed.

Locally, `ts/src/store.ts` does the scan and render itself rather than shelling out to Python, so `npx context-find` never needs a Python interpreter on the box you run it from. That leaves two copies of the parse-and-render logic — the local `store.ts` and the remote `store.py` — which must stay identical or a remote row would render differently from a local one.

So `ts/test/golden.test.ts` renders identical fixtures through both and diffs them: three widths, every flag combination, for both agents, plus `header`, `scan`, the banner and relative time formatting. It needs `python3` on `PATH` to run.

It has already earned its place three times. It caught that Python's `textwrap` preserves a double space inside a wrapped line where the first TypeScript wrapper collapsed it; that one side printed UTC while the other printed local time; and that the two conversation-count payloads had diverged in shape.

If you change parsing or rendering, change `store.ts` and `store.py` together, and let the golden test confirm they still agree.

---

## Troubleshooting

Use `context-find --debug --list-machines` to print application mode, search counts, machine checks, reader loads, and SSH request results. Debug output goes to stderr.

**A host always times out.** Check `ssh <host>` works on its own first. `context-find` adds `BatchMode=yes`, so any host that needs an interactive password will fail; use a key.

**A remote returns "remote sent no usable output".** The selected OS is wrong, or Python is not on that machine's login PATH. Correct the `context-find:os` suffix, or add a `python=<path>` field, in the hosts file.

**A conversation is missing.** Check `--list-machines` first; the counts tell you whether the store is even visible. Remember the search matches raw transcript text, so a phrase you only *remember* saying may have been phrased differently.

**Boxes render as garbage.** The console is not UTF-8. The tool falls back to ASCII automatically when it detects that; if detection fails, the encoding is lying about itself.

---

## Development

```sh
cd ts
npm run build                         # tsc, then copies store.py into dist/
npm test                              # typescript + cross-language parity (needs python3 on PATH)
npm run typecheck
```

Run `npm run build` to compile the TypeScript sources and copy `store.py` into `dist/` (which `npm test` also runs to ensure the packaged agent bundle is available for remote agent tests). The golden suite shells out to `python3` to diff the local render against the remote agent.

The test runner uses the installed TypeScript compiler to load source tests, including on Node 20. It does not require native TypeScript support in Node.

```
context-find/
  src/context_find/
    store.py      remote agent: self-contained scanner shipped over ssh
  ts/src/
    store.ts      local scan and render, kept in step with store.py
    remote.ts     ssh transport, host specs, ships store.py to the far side
    search.ts     progressive local-then-remote results
    web.ts        dashboard server and API
    agents.ts     dashboard agents, through the installed tools
    monitor.ts    collector: live sessions, usage and quotas
    dashboard/    the dashboard page
    cli.ts        arguments, the service, machines table, onboarding
  ts/test/        typescript tests, including the cross-language golden suite
```

A test plan covering the manual cases, including the ones that need a real terminal or a second machine, lives outside this repo.

---

If `context-find` saves you from losing a useful conversation, consider starring the repo — it helps other developers find it too.
