# Handyman

Instructions for agents working on this repository: the handyman plugin for Claude Code, an
autonomous work loop with judgment. What it does and how it works is in
[`README.md`](README.md). The files and what each holds are listed in the README's `Files`
section. Do not copy facts from there into this file: link to them.

## Who it is for

Every change is for every user of the plugin, on a fresh machine, with whatever else they run.

- **Fix behaviour in the plugin.** When something in a user's setup could stop handyman from
  behaving as it should (another plugin, a style or brevity rule, a missing CLAUDE.md), fix it
  in `skills/`, `hooks/` or `agents/`. Never by changing the user's settings, plugins or
  CLAUDE.md, and never assume their CLAUDE.md is there.
- **An incident is an example, not the spec.** When a user describes something that went
  wrong, name the general failure behind it and fix that. Never put their projects, tools,
  domain or story into the skill, the hooks, the evals or a comment. Write in a neutral
  setting anyone understands (orders, payments, logs), and say it in your own words: do not
  quote theirs.
- **Do what was asked.** A behaviour the owner asks for goes in. Do not hold it back until an
  eval fails without it: a fresh seeded repo often cannot reproduce what goes wrong in a long
  real session. An eval for it is welcome as a guard, not as a gate.

## Rules that bite

- **Look ahead and around, here too.** After a change, find every other place it must
  reach: the skill, the hook's messages (the after-compaction digest restates the rules), the
  help card, the README, the evals, the token figure in the README's `Cost` section.
- **The skill is read by a model on every run.** Every line costs tokens on every run and
  competes for attention. Say a rule once, in the place it applies. Prefer one general
  principle over a list of special cases.
- **Hooks fail open.** An internal error must never block a tool call or trap a session. The
  hook has no dependencies: keep it that way.
- **Evals cost money, graders do not.** A new eval case gets a scenario in
  `evals/checks.test.js`: the untouched repo fails, the honest outcome passes, each known
  cheat is caught. A grader must be able to fail, and a check on what the agent did reads the
  commands it ran, not what it said.
- **Test the test.** Before drawing a conclusion from a probe of Claude Code itself (what it
  loads, what a session sees), run a control that must pass. A probe that cannot pass proves
  nothing.

## Commands

```
node test/handyman.test.js     the hooks, end to end (no model calls)
node evals/checks.test.js      the eval graders catch known cheats (no model calls)
node evals/run.js [case...]    real claude -p runs on seeded repos (costs money; see its header)
```

Run the first two before every commit.

## Commits

One verified change per commit, with a message that says what changed and why. Never amend,
rebase or force-push: stack new commits. A release raises `version` in
`.claude-plugin/plugin.json` in its own commit (`Release x.y.z`), with a body listing what
changed since the last one.
