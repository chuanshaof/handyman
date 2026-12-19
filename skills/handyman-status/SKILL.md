---
name: handyman-status
description: Show where handyman runs stand - status, Done-when progress, yardstick changes, parked items and the report. Type /handyman-status.
disable-model-invocation: true
argument-hint: "[run file]"
---

Report on handyman runs in this project. Read only: change nothing.

1. Glob `.handyman/*.md` under the project root, and `handyman/*.md` in the folder
   `git rev-parse --git-common-dir` names (where the hook moves finished runs). None found: say
   "No handyman runs here." and stop.
2. This session's run is the one whose frontmatter says `session: ${CLAUDE_SESSION_ID}`. List it
   first. If `$ARGUMENTS` names a run, show only that one. Otherwise show this session's run in
   full and every other run as one line (file, status, title).
3. For a run shown in full, print:
   - the file, its status and title
   - **Done when**: ticked out of total, then the unticked items
   - **Yardstick changes**: every entry, verbatim. Never summarise these away. "none" if empty.
   - **Authorized**: every entry, verbatim, if any
   - **Parked**: each item with its recommendation, or "none"
   - the last three Log lines
   - for a `done` or `blocked` run, the Outcome line of its Report
4. If a run says `active` or `waiting` but belongs to a session that is no longer running, say
   so: it is stale, and `/handyman resume <file>` picks it up.
