---
name: handyman-cleanup
description: Review this session's commits (or, with `all`, every commit since the last cleanup) with an independent reviewer, fix what holds up, remove redundancy and bring the docs in step, committing each fix. One pass, no handyman run; never pushes unless asked. Type /handyman-cleanup.
disable-model-invocation: true
argument-hint: "[all | base commit]"
---

# Cleanup

The user typed `/handyman-cleanup`. Review the code this session committed, fix what is
worth fixing, update the docs, then report. One pass. This is not a handyman run: write no run
file and do not loop.

## Scope

- Record `start=$(git rev-parse HEAD)` first.
- **By default, only the commits this session made.** Take their hashes from the
  conversation. If you are unsure which commits are yours, show `git log --oneline -15` and
  ask; never guess. Other sessions work on other things: never review or edit their commits,
  even ones that sit between yours, so never hand on a range (`<first>^..<last>`) that
  could hold them.
- **A range, only when the user asks for one** after the command: a commit they name (every
  commit from it to `$start`), or `all` (every commit since the last successful cleanup, by
  any session). For `all` the base is the marker file
  `$(git rev-parse --git-common-dir)/claude-last-cleanup`, the commit the last range cleanup
  reviewed up to, if `git merge-base --is-ancestor <marker> HEAD` passes; with no usable
  marker, say so and ask the user for a base.
- Nothing in scope (no commits of this session, or an empty range)? Say so and stop.
- Never review uncommitted changes: another session may be working in the same tree.

## Do

1. **Review, independently.** Run the `handyman-reviewer` agent (subagent_type
   `handyman:handyman-reviewer`). Give it the scope (this session's commit hashes, or the
   range's base with `$start` as the head) and what the commits set out to do, from their
   whole messages (`git show -s --format=%B <sha>...`, or `git log --format=%B <base>..$start`):
   a rule a body states is a requirement, not a choice to hand back. If the user asked for
   any of this work in this conversation, give it those requests too, in the user's words:
   they are requirements, and a commit message can leave one out. Give it nothing of your own
   view: its worth is that it has not seen it. If the agent is refused or unavailable, do
   steps 2 to 5 of its brief (`agents/handyman-reviewer.md` in this plugin) yourself, and say
   in the report that the review was not independent.
2. **Weigh each finding.** Reviewers over-report, and fixing everything adds
   layers nobody needs. Fix a bug only once you have seen it fail (its evidence, or your own
   failing case). An `unshown` bug, or one you cannot reproduce, goes in the report, not in
   the code. Fix repetition, leftovers and stale docs when the finding holds on reading.
3. **Commit** each fix on its own once the check you ran for it passes: one fix per commit,
   only the files you changed for it, with a message that says what changed and why. Follow
   the user's and the repo's commit rules (CLAUDE.md, message conventions, hooks); never skip
   hooks, amend, rebase or push. Uncommitted fixes in a shared tree read as nobody's work.
4. **Check.** Run the repo's full tests or self-checks (its README, CLAUDE.md or AGENTS.md
   says which). If they fail, fix forward in a new commit, or report what still fails.
5. **Mark.** Only for `all` or a named base, and only when every step finished and the
   checks passed, write `$start` to the marker file. If anything failed or was cut short,
   leave the marker, so the next cleanup covers this range again. A cleanup of this
   session's commits never moves it: other sessions' commits since it are still unreviewed.

## Rules

- Before editing a file, check `git status`. If it has uncommitted changes (possibly another
  session's work), do not touch it; list it as skipped.
- Also run `git diff $start HEAD -- <path>`. If another session's commit made after `$start`
  changed the lines you would edit, leave them and list them as skipped; otherwise edit the
  current file.
- Do not push unless the user asks.
- End with a short list: the commits or range reviewed, the reviewer's verdict, what you fixed
  (file:line and commit hash, one line each), the findings you rejected and why, what you skipped and why,
  the checks you ran and their results, what was not tested, and whether the marker moved.
