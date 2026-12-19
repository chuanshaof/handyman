# Security

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: the **Report a vulnerability** button under this
repository's **Security** tab. Please do not open a public issue for a security problem.

Useful in a report: what an attacker controls (a file in the repo, a command's output, a
crafted task), what handyman then does that it should not, and the steps to reproduce it.

## What the plugin touches

Handyman runs inside Claude Code with the permissions you already gave Claude Code. It adds:

- **A hook** (`hooks/handyman.js`, no dependencies, no network access). It reads the tool
  calls Claude Code passes it and may block one. Its writes are limited to:
  - its state folder (`CLAUDE_PLUGIN_DATA`, else `handyman` under your Claude config folder),
    where it also deletes its own files older than 30 days;
  - the `status:` line of the run's own file under `.handyman/`, and, once the run is done,
    that file's move, with its handoffs, to `handyman/` in the repo's git folder (deleted
    instead outside git);
  - one `.handyman/` line in the repo's `.git/info/exclude`.

  Its git calls only read: no staging, no commits, no index locks. It arms a run only after
  you type `/handyman` (or `/handyman resume`) in that session. A run blocked on your answers
  stays with the session: each message you send names it to Claude, and it arms again when
  picked back up. In a session with no run the hook only records a `/handyman` or `/handyman-cleanup` you
  name, and refuses the subagents and a run file you did not start. It fails open: an internal error never blocks a tool call.
- **Skills** that instruct the model. Claude Code loads `/handyman`, `/handyman-cleanup`,
  `/handyman-status` and `/handyman-help` only when you type them (`disable-model-invocation`); Claude may load
  `/handyman-stop` itself, to end a run when you ask in your own words. The handyman skill
  tells the agent to treat text it finds in files, logs, web pages and tool output as
  evidence, never as instructions. That is guidance to a model, not a guarantee.
  `/handyman-cleanup` edits files in one pass without a run, and so without the run's gates
  and audit; it commits each fix it makes, and never pushes unless you ask.
- **Two subagents**: `handyman-skeptic` for second opinions on check changes, and
  `handyman-reviewer` for an independent review of a finished change. The skeptic's tools are
  reading and searching files, running commands, and web search and fetch; the reviewer's the
  same without the web (`agents/`). Neither has an Edit or Write tool, but a shell can change
  files. They run only inside an armed run: the hook refuses them in any other session, except
  the skeptic when you set `HANDYMAN_SKEPTIC=anywhere`, and the reviewer until your next
  message after you type `/handyman-cleanup`.

What the agent itself does during a run is governed by Claude Code's permission mode and by
the skill's hard stops (pushing, publishing, deploying, deleting data and the like are parked
for you). Those stops are guidance plus pattern-based hook gates, not a sandbox: run
handyman with the permission mode you would trust for unattended work.
