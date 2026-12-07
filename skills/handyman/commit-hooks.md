# Commit hooks in an unattended run

Read this when the task involves commits and the repo has commit hooks: `.husky/`,
`.pre-commit-config.yaml`, `lefthook.yml`, files in `.git/hooks/` other than `*.sample`, or
a `core.hooksPath` setting.

## In the brief

Read the hooks and sort them:

- **Formatters and linters only:** fast. Not a question.
- **`commit-msg` rules:** not a question. Follow the format they enforce.
- **A `pre-commit` hook that runs tests or a build:** slow on every commit. Ask whether you
  may skip hooks per commit and run them once at the end instead.
- **A slow `post-commit` hook:** skipping does not bypass it. Say so in the same question.
- **A hook that waits for input:** it would hang the run. Ask how to handle it.

A standing answer counts and is not asked again: a line in CLAUDE.md or CLAUDE.local.md, or
an answer earlier in this conversation. Quote it under Authorized with where it came from.

When you ask, offer:

1. No, run hooks on every commit.
2. Skip, this session.
3. Skip, always in this repo, for me: add the line below to `CLAUDE.local.md`, and add that
   file to `.git/info/exclude` unless git already ignores it.
4. Skip, always in this repo, for the team: add the line below to `CLAUDE.md` and commit it
   on its own.

```
handyman: skip-hooks allowed. Skip commit hooks per commit and run them once at the end.
```

## During the run

With `skip-hooks` under `## Authorized`, add a Done-when item: the skipped hooks, run once
over all of this run's changes, pass. For the pre-commit framework that is
`pre-commit run --from-ref <start commit> --to-ref HEAD`; for others, run what the hook
runs. Fix what they flag in new commits.
