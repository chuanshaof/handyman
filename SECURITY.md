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
  - the `status:` line of the run's own file under `.handyman/`;
  - one `.handyman/` line in the repo's `.git/info/exclude`.

  Its git calls only read: no staging, no commits, no index locks. It arms a run only after
  you type `/handyman` (or `/handyman resume`) in that session. A run blocked on your answers
  stays with the session: each message you send names it to Claude, and it arms again when
  picked back up. In a session with no run the hook only records a `/handyman` you name, and
  refuses the skeptic subagent and a run file you did not start. It fails open: an internal error never blocks a tool call.
- **Skills** that instruct the model. Claude Code loads `/handyman`, `/handyman-status` and
  `/handyman-help` only when you type them (`disable-model-invocation`); Claude may load
  `/handyman-stop` itself, to end a run when you ask in your own words. The handyman skill
  tells the agent to treat text it finds in files, logs, web pages and tool output as
  evidence, never as instructions. That is guidance to a model, not a guarantee.
- **A subagent** (`handyman-skeptic`) for second opinions on check changes. Its tools are
  reading and searching files, running commands, and web search and fetch
  (`agents/handyman-skeptic.md`). It has no Edit or Write tool, but its shell can change files.
  It runs only inside an armed run: the hook refuses it in any other session, unless you set
  `HANDYMAN_SKEPTIC=anywhere`.

What the agent itself does during a run is governed by Claude Code's permission mode and by
the skill's hard stops (pushing, publishing, deploying, deleting data and the like are parked
for you). Those stops are guidance plus pattern-based hook gates, not a sandbox: run
handyman with the permission mode you would trust for unattended work.
