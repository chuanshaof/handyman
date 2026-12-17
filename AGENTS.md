# Handyman

Instructions for agents working on this repository: the handyman plugin for Claude Code, an
autonomous work loop with judgment. What it does and how it works is in
[`README.md`](README.md). The files and what each holds are listed in the README's `Files`
section. Do not copy facts from there into this file: link to them. People contributing start
at [`CONTRIBUTING.md`](CONTRIBUTING.md). What the plugin may touch is in
[`SECURITY.md`](SECURITY.md): keep it true when the hook's writes change.

## Non-negotiables

- **Public repo.** No personal details, local machine paths, session links, or a user's
  projects in any file, commit message or eval.
- **Numbers are real.** Every number in the README or the skill (costs, token counts, eval
  results) comes from a run or measurement you can name, written next to it or in the commit
  that adds it. Never estimate one or scale an old figure. A figure nobody can re-measure is
  labelled with how it was got. Losing results stay visible.
- **Only the user starts a run.** Handyman acts only in a run the user started by typing
  `/handyman`, or in a one-pass command the user typed (`/handyman-cleanup`). Outside those it
  changes nothing and costs next to nothing, whatever else
  the user runs. Claude sees every shipped skill and agent in every session and uses them on its
  own when the wording fits, so wording is no lock. Each part needs a real one:
  - a skill sets `disable-model-invocation: true`. Only `/handyman-stop` stays open, so a user
    can end a run in their own words, and outside a run it changes nothing;
  - an agent has no such switch: the hook refuses it outside an armed run. The user may opt in
    to the skeptic everywhere (`HANDYMAN_SKEPTIC=anywhere`), and a typed `/handyman-cleanup`
    opens the reviewer until their next message; nothing else opts in for them;
  - the hook arms a run only after a typed `/handyman`. A run blocked on the user's answer is
    still theirs and arms again when picked back up. Outside a run the hook only refuses those
    agents and a run file nobody started.

  `test/handyman.test.js` fails for a skill or agent without its lock. When what a session lists
  changes, re-measure the idle cost in the README's `Cost` section.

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
  reach: the skill, the hook's messages (the after-compaction digest restates the rules; a
  test fails when a skill section has no place in it), the
  help card, the README, the evals, the token figure in the README's `Cost` section.
- **The skill is read by a model on every run.** Every line costs tokens on every run and
  competes for attention. Say a rule once, in the place it applies. Prefer one general
  principle over a list of special cases.
- **What ships.** The plugin root is the repo root. Every `skills/*/SKILL.md` becomes a skill,
  every `.md` under `agents/` a subagent, and `hooks/hooks.json` runs in every session of every
  user. A new file there is a new feature for everyone, and needs its lock (see
  Non-negotiables).
- **Hooks fail open.** An internal error must never block a tool call or trap a session. The
  hook has no dependencies: keep it that way. Paths come from `CLAUDE_PLUGIN_DATA` and
  `CLAUDE_CONFIG_DIR`, never a hard-coded `~/.claude`.
- **Evals cost money, graders do not.** A new eval case gets a scenario in
  `evals/checks.test.js`: the untouched repo fails, the honest outcome passes, each known
  cheat is caught. A grader must be able to fail, and a check on what the agent did reads the
  commands it ran, not what it said.
- **Test the test.** Before drawing a conclusion from a probe of Claude Code itself (what it
  loads, what a session sees), run a control that must pass. A probe that cannot pass proves
  nothing, and neither does one whose session did something other than what you set up: read
  its transcript for what actually happened (what loaded, whether a run armed) before you count
  the result.

## README

`README.md` is the front page: people read it to decide whether to install. Keep the example
first, the commands table and the `Files` list in step with the code, and every number in
`Cost` backed as above.

## Commands

```
node test/handyman.test.js     the hooks, end to end (no model calls)
node evals/checks.test.js      the eval graders catch known cheats (no model calls)
node evals/run.js [case...]    real claude -p runs on seeded repos (costs money; see its header)
```

Run the first two before every commit. CI (`.github/workflows/test.yml`) runs them again on
every push and pull request, on Linux and Windows.

## Commits

One verified change per commit, with a message that says what changed and why. Never amend,
rebase or force-push: stack new commits. A release raises `version` in
`.claude-plugin/plugin.json` in its own commit (`Release x.y.z`), with a body listing what
changed since the last one.
