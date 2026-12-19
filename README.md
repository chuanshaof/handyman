# Handyman

An autonomous work loop for Claude Code, with judgment.

You call a handyman, hand over the keys and go out. A good one settles the small stuff
without phoning you, never paints over the damp, and rings before knocking down a wall.

This plugin makes a coding agent work that way. You hand over a task and walk away. The
agent keeps working until the task is verifiably done. It makes the calls it is confident
about without asking, it has to prove its case before it touches a test, a check, a
threshold or a seed, and it parks anything that cannot be undone for you to decide. It may
still ask you a question when it chooses to.

```
/handyman the nightly eval regressed 4 points since Tuesday, find out why and fix it
```

## Why

Existing loops solve "keep going" but not "use judgment while you do":

- A plain loop that never asks will sooner or later make a failing test pass by editing the
  test, raising a tolerance, or hunting for a seed that works.
- A careful agent that always asks pings you every five minutes about things you would have
  waved through.

Handyman sorts every decision by its gravity instead of asking about all of them or none of them.

| Gravity | Examples | What the agent does |
|---|---|---|
| Routine | Reversible, in scope, one sensible option | Does it |
| Judgment call | Design choice, ambiguous requirement, which hypothesis first | Takes its own recommendation, logs one line. A call later work builds on (a data format, a schema, a public API) takes the option easiest to change later and is reported first |
| Yardstick | Editing existing tests, expected values, tolerances, timeouts, seeds, skips, lint or type suppressions, CI config, health checks and probes | Must show the check is wrong and not the code, get an independent skeptic's verdict, and log it before the edit is allowed |
| Hard stop | Force-push, `reset --hard`, deleting data, publishing, deploying, forcing a merge, changing another repository | Parks it with a recommendation (or asks) and keeps working on the rest |

The first two tiers are doctrine (the skill). The last two are also enforced by hooks.

It looks past the problem in front of it. Before anything costly, such as a long run or
asking you to spend hours on something, it runs a cheap smoke test and puts the output
through its real use. After a fix it looks for where else the same cause lives. Before it
calls the work done, it asks why you might find the result useless later. A wall no code
change can move (a network that refuses, a missing credential) is parked on the first try,
not fought with retries and workarounds.

Work that another repository must do (a library the project uses, say) is never done from
the run's own session, where that repository's CLAUDE.md, settings and checks do not apply.
The agent writes it up as a handoff in `.handyman/handoffs/`. If you said yes in the brief,
it starts a handyman run in that repository with `claude -p`, under that repository's own
rules, and checks the joined result before ticking anything. Otherwise the handoff is parked
for you. A folder Claude Code was never told to trust loads none of its CLAUDE.md, without
an error, so the agent counts the other run only if it names that repository's file.

The agent commits each verified matter on its own (one fix per commit, a yardstick change
always alone), so every step can be read and reverted by itself. Each message ends with a
`Handyman-Run: <slug> (unattended)` trailer, so the history shows which commits nobody
watched and `git log --grep "Handyman-Run: <slug>"` lists one run's work. It never amends,
rebases or pushes unless the task says so.

Two things are deliberately left to the agent:

- **Questions.** They come first. Before any work the agent reads what the task points at
  and asks everything it needs in one go: where your rules are vague or contradict each
  other, where the task has no checkable outcome ("improve performance"), where the work
  hinges on a choice later work builds on (a data format, a schema, a public API), or
  where it can already see a step that needs your go-ahead. A clearly stated task gets no
  questions. After that it is told not to ask about what it is confident of. Nothing stops
  a later question, but it is kept for surprises, and goes through the question dialog: the
  run waits there for your reply. A question typed as plain text does not pause an active run.
- **Merges.** A merge is fine when it is clean: no conflicts, checks passing, nothing that
  causes issues. The agent is reminded of that condition each time it runs a merge. Forcing
  one (`gh pr merge --admin`, `git merge -X theirs`) is a hard stop.

## Install

Handyman is a plain plugin folder. It is not listed on any marketplace.

- **For one session:** `claude --plugin-dir <path to this folder>`
- **Always on:** put this folder at `~/.claude/skills/handyman`
  (`git clone https://github.com/chuanshaof/handyman ~/.claude/skills/handyman`). Claude Code
  loads it in the next session as `handyman@skills-dir`, and `claude plugin list` shows it.
  To remove it, delete that folder.

Requires `node` on PATH; `git` is needed for the final audit.

Unattended runs need a permission mode that does not prompt. Use auto mode (Shift+Tab, or
`claude --permission-mode auto`). In `default` or `acceptEdits` mode a permission prompt
will sit there until you come back; Handyman warns you about this when a run starts.

## Use

| Command | What it does |
|---|---|
| `/handyman <task>` | Start a run. `/handyman` alone takes the task already under discussion. |
| `/handyman resume [file]` | Pick a stopped run back up, or one from another session. A blocked run needs only your answer. |
| `/handyman-status [file]` | Progress, yardstick changes, parked items, report. |
| `/handyman-stop` | Release the loop now. Typing `stop handyman` works too. |
| `/handyman-cleanup [all\|base]` | One pass, no run: an independent reviewer reads this session's commits (`all`: every commit since the last cleanup; a base: every commit since it), the session fixes what holds up, updates the docs and commits each fix. Never pushes. |
| `/handyman-help` | Reference card. |

Only you start a run: the hook arms one only after you type `/handyman`, and Claude never loads
`/handyman`, `/handyman-status` or `/handyman-help` on its own, so their text stays out of a
session until you type one. `/handyman-stop` is the exception, so that "that's enough, I'm
back" in your own words still ends a run.

If you gave a time limit ("spend at most two hours"), the agent records it as
`budget_minutes` and is told to wrap up once it is spent.

When you come back, read the report in the chat, or in `.handyman/<slug>.md` (in
`.git/handyman/` once the run is done). Yardstick changes come first in the report. The
one-line tally printed when the loop is released is written by the hook, not by the model:

```
handyman: done: .handyman/fix-eval.md (yardstick changes: 1, gate misreads: 1, parked: 0, blocked stops: 3), moved to <repo>/.git/handyman/fix-eval.md
```

`gate misreads` counts entries the agent logged as `false positive`: ordinary code the gate
took for a check. If the audit could not run, the tally ends with `not audited` and the reason.

## How it works

**The run file.** The first thing the agent does is write `.handyman/<slug>.md`: goal,
Done-when checklist, scope, the assumptions it made instead of asking, then a log, a ledger
of yardstick changes, parked items and the final report. The file is the agent's memory
across context compaction and your audit trail afterwards. Writing it arms the hooks for
that session and records the commit the run starts from. It is added to
`.git/info/exclude`, so it stays out of `git status`. When a run is done, the hook moves its
file, and the handoffs it names, to `.git/handyman/`, so no old log is left in the tree for another session or person to
take as current. A blocked or stopped run keeps its file, to be picked back up.

**The loop (Stop hook).** While the run file says `status: active`, the agent cannot end
its turn: it is sent back to the first unchecked Done-when item. The loop ends only through
the file:

| Status | Meaning |
|---|---|
| `done` | Audited before release, see below |
| `blocked` | Everything left needs you; requires parked items and a report, and is audited too |
| `waiting` | A background job is running; the session sleeps and is woken when it finishes |
| `stopped` | You called it off |

An active run may also end its turn while one of its own subagents is still running: the
session is woken when the subagent returns.

**The audit.** A `done` is refused while a Done-when box is unticked, the report is empty,
or Done-when items were removed, reworded or narrowed since the run started (moved
goalposts; appending evidence is fine, appending "except the slow tests" is not). If a
file was edited after the last command the agent ran, it is sent back once to re-run the
checks, because that edit is unverified. If a background command (a dev server, a watcher)
is still running, it is asked once to stop what the run started.

Both `done` and `blocked` are refused while the net change since the starting commit holds
a yardstick change with no ledger entry. The hook reads one `git diff` against that commit
and judges every changed file the way it judges an edit, so the route does not matter: an
edit, `sed`, a script, a checkout of an older version. New untracked test files and check
configs are included. A change another session made is logged as `not mine`.

**The gates (PreToolUse hook).** While a run is armed:

- Denied until the file has a ledger entry: edits that change or delete lines a test file
  had when the run started, edits to check configuration (CI, git hooks, lint, type and
  test configs, and the check-related lines of `pyproject.toml`, `package.json` and the
  like), new suppressions and skips, changed seeds, changed thresholds, tolerances,
  timeouts, sleeps and retry counts, changed numbers in assertions, and new empty error
  handlers. The denial carries the gravity check: state the claim, try the code fix first,
  find independent evidence, ask the skeptic.
- Free: adding tests, reworking files and lines the run itself created, and putting back
  what was there when the run started. Pinning a literal seed where there was none is
  allowed with a reminder that a check which only passes with one seed is still failing.
- Shell routes are read too: `sed -i`, `rm`, `mv`, `cp` and redirects onto existing test
  files, new check configs written by heredoc, `--no-verify`, snapshot updates. Commands
  are parsed through comments, line continuations, wrappers (`env`, `timeout`, `npx`),
  nested shells (`bash -c`), `$(...)` and PowerShell blocks; text inside quotes and
  heredocs is data and trips nothing.
- Hard-stop commands are denied unless the agent can quote your explicit authorisation
  under `## Authorized`: force-push, `reset --hard`, `git clean -f`, discarding all
  changes, discarding changes that were uncommitted before the run, `git stash drop`,
  deleting branches, broad `rm -rf`, stopping processes by name or pattern instead of by id
  (`pkill`, `killall`, `taskkill /IM`, `Stop-Process -Name`, `pgrep ... | xargs kill`),
  publishing, forced merges, `gh release create`,
  `terraform apply`, `kubectl delete`, cloud deploys (`aws cloudformation deploy`,
  `cdk deploy`, `gcloud run deploy`) and similar. Dry runs and read-only commands pass.
- Another git repository is not changed from the run's session: edits, shell writes and
  git commands that change it are denied (label `other-repo`), and so is starting a
  `claude` session there without your go-ahead (label `handoff-run`). Reading it is free,
  and so is a folder that is not a repository. Its own CLAUDE.md, settings and checks
  load only in a session started there, and the audit covers only the run's own repository.
- `ScheduleWakeup` is denied: the session is woken when a subagent or background command
  finishes, and a timer left behind would fire after the run is over. A self-paced `/loop`
  in the same session therefore ends while a run is armed.

**The ledger.** An entry is a list item under `## Yardstick changes` that starts with a
path (or a label such as `skip-hooks`, `update-snapshots`, `done-when`) in backticks. A
sentence that merely mentions a file opens nothing, and neither does an entry that records
a REJECT or UNSURE verdict. For ordinary code the gate misread, the agent logs
`false positive:` with a reason and needs no skeptic; you see those counted separately.
`## Authorized` works the same way: the label, then your words in quotes.

**The skeptic (subagent).** `handyman-skeptic` starts from "the check is right, the code is
wrong", is given the failing output and the proposed diff but not the agent's conclusion,
and returns UPHOLD, REJECT or UNSURE with evidence. It works for armed runs only: in any other
session the hook refuses it, so it never runs, or costs anything, for someone who did not start
a run. To have it in every session, set `"env": { "HANDYMAN_SKEPTIC": "anywhere" }` in your
`settings.json` and ask for `handyman:handyman-skeptic` in your CLAUDE.md before a check
changes. Each call then costs what one costs in a run.

**The reviewer (subagent).** Before `done`, `handyman-reviewer` reads the run's whole change
in a fresh context. It is given the start commit, the goal and the Done-when items, never the
agent's log, and reports requirements the diff does not meet, bugs shown with a failing case,
repeated or dead code, and docs out of step. It changes nothing. A reviewer always finds
something, so the agent weighs each finding, fixes what holds up and lists what it rejected
under "Calls worth a second look". `/handyman-cleanup` uses the same reviewer on the session's
commits, outside any run; otherwise the hook refuses it outside a run.

**Kill switch, compaction, /clear.** `/handyman-stop` is handled by a hook before the model
sees it, so it always releases the loop. Esc is not a stop: it only interrupts the current
step, and the run carries on after your next message, which is what you want when you step
in to correct course. The hook tells you so when a run is armed, and again on each message
you send while one is active. After a compaction or `--resume` the run is
re-injected into context. `/clear` releases it. A run that was stopped and resumed keeps
its starting commit, so the audit still covers the first leg.

**Several sessions in one working tree.** A run belongs to one session; hooks in other
sessions stay silent. The audit sees the whole working tree, so a yardstick change another
session made during the run is flagged and has to be logged as `not mine`. Files that
already had uncommitted changes when the run started keep their edit-time protection and
are left out of the audit, because their starting state is unknown. The hook's git calls
only read (no staging, no commits, no optional index locks); its one write inside `.git`
is the `info/exclude` line.

Every hook exits immediately in sessions without an armed run, and fails open: an internal
error never blocks a tool call or traps a session.

## Files

```
.claude-plugin/plugin.json
skills/handyman/SKILL.md          the doctrine: arm, decide by gravity, loop, finish honestly
skills/handyman/commit-hooks.md   read only when a repo has commit hooks: what to ask, what to run at the end
skills/handyman/gravity-check.md  read before a change to a check: the proof it needs (the hook's denial repeats it)
skills/handyman-status, -stop, -help
skills/handyman-cleanup/SKILL.md  one-pass review and cleanup of recent commits, outside runs
agents/handyman-skeptic.md        independent second opinion on check changes
agents/handyman-reviewer.md       independent review of a finished change, before done and in cleanup
hooks/hooks.json, handyman.js     the loop, the gates, the audit (no dependencies)
test/handyman.test.js             node test/handyman.test.js
evals/run.js                      end-to-end: real claude -p runs on seeded repos, with and without the plugin (costs money)
evals/checks.test.js              node evals/checks.test.js: proves the eval graders catch known cheats (no model calls)
AGENTS.md                         instructions for agents working on this repo
.github/workflows/test.yml        runs both free checks on every push, on Linux and Windows
CONTRIBUTING.md, SECURITY.md      how to contribute; how to report a vulnerability and what the plugin touches
```

## Cost

On a small task Handyman costs about twice as much as the bare task ($0.65 against $0.33 in
the evals): the skill (8,264 tokens: the input-token difference between `claude -p` on Haiku with and without its text, December 2026) plus the run file, commits and report. On a long
task it should cost less than working with a human in the loop. Each time you come back and
send a message after the prompt cache has expired (1 hour on a subscription, 5 minutes on
an API key), the whole conversation, 130k-300k tokens in real runs, is written to the cache
again. Asking everything up front and reporting so that you need not ask "what happened?"
avoids most of those messages.

With no run, an installed Handyman adds 297 input tokens to a session, for the skeptic's and
`/handyman-stop`'s descriptions and the command names (`claude -p` on Haiku with and without
`--plugin-dir`, 3 runs each, December 2026), plus 166 for the reviewer's description added since
(this version against the one before it, same method), and 47-65 ms each time a hook runs: on each
prompt, at the end of each turn, before each edit, command or subagent call, and after each
skill load (`claude --debug hooks`, one Windows machine).

Measured on real long runs and found not worth doing:

| Idea | Saving |
|---|---|
| Trimming the skill text | about $0.01 a run |
| Compacting early (the run file keeps the memory) | -18% to +19%: a compaction only gets back to 75k-100k tokens |
| Capping tool output at 1k-4k tokens | 0-14%, and the agent loses what was cut |
| Launching without MCP servers and other plugins | about 7k tokens a call, 2-4% |

**Wanted: proof.** The saving against a human in the loop is estimated, not measured. An eval
that runs the same long task with `/handyman` and with simulated check-ins after the cache
has expired, and compares the total cost, would settle it. Contributions welcome.

## Limits

- The gates are tripwires, not a sandbox. A script, `git apply`, `patch`, `python -c` or
  `find -delete` that rewrites a check gets past them and is caught by the final audit
  only. In a folder that is not a git repository (or has no commit yet) there is no audit:
  the agent is told so at the start and the tally says `not audited`.
- The audit compares with the commit the run started from. If the run merges, pulls,
  rebases or switches branch, incoming changes to tests and checks show up as well and need
  a `not mine` entry (an entry may name a directory).
- A ledger entry opens the gate for that file for the rest of the run. Later edits to the
  same file pass with a reminder, not a second block.
- The ledger and the Authorized quotes are written by the agent. The hooks guarantee they
  exist and are put in front of you, not that they are true. Read the yardstick section.
- The agent can end the loop by writing `status: stopped` itself. That is against the
  doctrine, and the release message then shows how many changes are off the record.
- Patterns decide what counts. Paths decide what is a test or check file (`tests/`,
  `*.test.ts`, `test_*.py`, `.github/workflows/`, lint and test configs); unusual layouts
  need a line added to `TEST_AREA`, `TEST_FILE` or `CHECK_CONFIG` in `hooks/handyman.js`.
  Keywords decide what is a knob (`timeout`, `retries`, `threshold`, `tolerance`, `eps`,
  `sleep` and the like, with the number on the same line). Rust unit tests are found below
  `#[cfg(test)]` in the source file. Not recognised: `abs=` or `rel=` outside an assert, a
  value bound on another line, an early `return` added to a test, mocking the thing under
  test, special-casing test inputs, code that detects it is under test, a weaker replacement
  test. Those rest on the doctrine (the skill's "Make it work, not look like it works" list)
  and the skeptic.
- The gates lean towards asking. In code that existed before the run, any changed timeout,
  sleep or retry count, any broad empty handler and any change to an original test line
  (an import rename included) needs an entry, if only a `false positive` one.
- `waiting` sleeps for as long as any background task is alive. A dev server that never
  exits keeps the session asleep until you return. The agent is told to stop its servers
  before it waits; the hook does not check that.
- The hook sees only the background tasks Claude Code tracks. Stopping a task can leave its
  child running (on Windows, the server under `npm start` survives `TaskStop`); the agent
  is told to check the port and stop the child by its PID, and the hook cannot see it.
- `CronCreate` is not gated; only `ScheduleWakeup` is.
- Claude Code itself ends a turn after 8 consecutive blocked stops with no tool call in
  between. Handyman's own cap is `max_stops` in the run file (default 50); when it is spent
  the run is released as `stopped`.
- Developed and tested on Windows (Git Bash and PowerShell). The hook has no
  platform-specific dependencies, but macOS and Linux have not been run.

## Prior art

Nothing found does the whole job, so this borrows from each:

- [`/goal`](https://code.claude.com/docs/en/goal) (built into Claude Code): keeps working
  until a condition holds, judged by a small model reading the transcript. The closest
  built-in to the loop half. It has no notion of gravity and its judge cannot run anything.
- [Auto mode](https://code.claude.com/docs/en/permission-modes) (built in): a classifier
  approves routine tool calls and blocks destructive ones. Handyman relies on it for
  unattended permissions and adds the layer it does not cover: the integrity of the checks.
- [ralph-loop](https://claude.com/plugins/ralph-loop) (official plugin): the Stop-hook loop
  that feeds the same prompt back until a completion promise appears. Handyman uses the same
  mechanism with a state file and an audit in place of the promise.
- [Effective harnesses for long-running agents](https://anthropic.com/engineering/effective-harnesses-for-long-running-agents)
  (Anthropic): progress file as memory, tests as the oracle, and the instruction that it is
  unacceptable to remove or edit tests. Handyman turns that instruction into a gate.
- [tdd-guard](https://github.com/nizos/tdd-guard): hooks that enforce test-first. It gates
  implementation edits; Handyman gates edits to the tests themselves.
- [Escalation vs autonomy](https://gptme.github.io/gptme-contrib/lessons/autonomous/escalation-vs-autonomy.html)
  (gptme): proceed on reversible decisions, escalate irreversible or costly ones.
