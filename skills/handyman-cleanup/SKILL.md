---
name: handyman-cleanup
description: Review the commits since the last cleanup with an independent reviewer, fix what holds up, remove redundancy and bring the docs in step. One pass, no handyman run; never commits or pushes unless asked. Type /handyman-cleanup.
disable-model-invocation: true
argument-hint: "[base commit]"
---

# Cleanup

The user typed `/handyman-cleanup`. Review the code committed since the last successful
cleanup, fix what is worth fixing, update the docs, then report. One pass. This is not a
handyman run: write no run file and do not loop.

## Scope

- The marker file is `$(git rev-parse --git-common-dir)/claude-last-cleanup`. It holds the
  commit the last successful cleanup reviewed up to.
- Record `start=$(git rev-parse HEAD)` first. The base is, in order: a commit the user named
  after the command; the marker, if `git merge-base --is-ancestor <marker> HEAD` passes; the
  parent of the oldest commit this session made (`<oldest>^`, hashes from the conversation:
  do not ask the user for them).
- Nothing in scope (no base, or `<base>..$start` is empty)? Say so and stop.
- Never review uncommitted changes: another session may be working in the same tree.

## Do

1. **Review, independently.** Run the `handyman-reviewer` agent (subagent_type
   `handyman:handyman-reviewer`). Give it the base, `$start` as the head, and what the
   commits set out to do, from their whole messages (`git log --format=%B <base>..$start`):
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
3. **Check.** Run the repo's tests or self-checks (its README, CLAUDE.md or AGENTS.md says
   which). Nothing is committed, so no commit hook runs them for you.
4. **Mark.** Only when every step finished and the checks passed, write `$start` to the
   marker file. If anything failed or was cut short, leave the marker, so the next cleanup
   covers this range again.

## Rules

- Before editing a file, check `git status`. If it has uncommitted changes (possibly another
  session's work), do not touch it; list it as skipped.
- Also run `git diff $start HEAD -- <path>`. If a commit made after `$start` changed the lines
  you would edit, leave them and list them as skipped; otherwise edit the current file.
- Do not commit or push unless the user asks.
- End with a short list: the range reviewed, the reviewer's verdict, what you fixed
  (file:line, one line each), the findings you rejected and why, what you skipped and why,
  the checks you ran and their results, what was not tested, and whether the marker moved.
