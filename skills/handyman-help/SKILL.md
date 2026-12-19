---
name: handyman-help
description: Quick reference for the handyman plugin - commands, run statuses, gravity tiers and what the hooks enforce. Type /handyman-help.
disable-model-invocation: true
---

Print this card as is, then stop.

```
HANDYMAN  call it, hand over the keys, go: an autonomous work loop with judgment
          settles the small stuff, never paints over the damp (the checks),
          rings you before knocking down a wall (anything that cannot be undone)

  /handyman <task>           start a run; works until verifiably done, decides what it can
  /handyman                  same, for the task already under discussion
  /handyman resume [file]    pick a stopped run back up; a blocked one needs only your answer
  /handyman-status [file]    progress, yardstick changes, parked items, report
  /handyman-stop             release the loop now (also: "stop handyman")
  /handyman-cleanup [all|base]  one pass, no run: independent review of this session's
                                commits (all: since the last cleanup), fixes, commits them

  Run file   .handyman/<slug>.md   brief, log, ledger, report. Kept out of git status;
                                   once done, moved to .git/handyman/.
  Status     active | waiting | done | blocked | stopped

  Gravity    Routine         reversible, obvious            -> does it
             Judgment call   real fork, reversible          -> decides, logs one line
                             later work builds on it        -> easiest to change, flagged
             Yardstick       tests, checks, thresholds,     -> must prove the check is wrong,
                             seeds, skips, suppressions        get a skeptic's verdict, log it
             Hard stop       irreversible or outward        -> parks it for you

  Free       adding tests, reworking the run's own files, putting original lines back
  Questions  asked up front, all at once, before work starts: vague or conflicting
             rules, a task with no checkable outcome, a choice later work builds
             on (data format, schema, public API). Later only for surprises.
  Walls      blocked network, missing credential: parked on the first try
  Other repo never changed from this session: a handoff file, run there by
             handyman in its own session if you allowed it, parked if not
  Review     before done, an independent reviewer reads the whole change against
             the goal; the run weighs each finding, fixes what holds up
  Foresight  before anything costly: a cheap smoke test through its real use;
             after a fix: where else the cause lives; before done: useless later?
  Allowed    merging when the merge is clean
  Commits    one per verified matter, yardstick changes on their own, each with a
             "Handyman-Run: <slug> (unattended)" trailer; no amend,
             no rebase, no push unless the task says so; slow commit hooks: asks
             in the brief to skip them per commit and run them once at the end

  Hooks      Stop          turn cannot end while the run is active; "done" and "blocked"
                           are audited against the commit the run started from;
                           asks once to stop leftover background commands
             PreToolUse    blocks unlogged check changes, hard-stop commands
                           (killing processes by name too) and wake-up timers;
                           refuses the subagents and run files outside an armed run
                           (HANDYMAN_SKEPTIC=anywhere allows the skeptic everywhere;
                           a typed /handyman-cleanup allows the reviewer)
             UserPrompt    /handyman-stop always releases the loop; a blocked run
                           is named to Claude with your next message
             PostToolUse   /handyman or /handyman-cleanup named mid-message counts as typed
             SessionStart  re-injects the run after compaction or resume
             /clear        releases the run; /handyman resume picks it up again

  Unattended runs need a permission mode that does not prompt: auto mode (Shift+Tab).
  Tests: node test/handyman.test.js      Docs: README.md in the plugin folder
```
