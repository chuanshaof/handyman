# Contributing

Thanks for helping. Handyman is a Claude Code plugin: a skill, a hook and a subagent. What it
does and how it works is in [`README.md`](README.md). The rules for changing it, for people
and coding agents alike, are in [`AGENTS.md`](AGENTS.md). Read that first.

## Try your change

Load your clone as a plugin in a scratch project:

```
claude --plugin-dir /path/to/handyman
```

Then run `/handyman <a small task>` there and read the run file it writes under `.handyman/` (moved to `.git/handyman/` once done).

## Before you open a pull request

```
node test/handyman.test.js     the hooks, end to end
node evals/checks.test.js      the eval graders catch known cheats
```

Both are free (no model calls) and run on every push and pull request, on Linux and Windows.
`node evals/run.js` runs real Claude Code sessions on seeded repos. It costs money, so run
the cases your change touches, and say in the pull request what you ran and what it showed.

A change to the skill text, the hook's messages or the gates is a change for every user. Say
in the pull request which failure it addresses, in general terms, and how you checked it.

## Reporting a bug

Open an issue with what you asked handyman to do, what it did, and the run file if you can
share it. Remove anything private from it first. Security problems go through
[`SECURITY.md`](SECURITY.md), not an issue.
