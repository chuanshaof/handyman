---
name: handyman-stop
description: Stop the active handyman run in this session and release the loop. Only while a handyman run is armed here, never for other jobs, builds or processes. Use for "/handyman-stop", "stop handyman", "cancel the run", "call off the handyman", "stop looping", "that's enough, I'm back".
---

The user is ending the handyman run. Do not continue the task.

If you see `HANDYMAN DISARMED` from the hook, the run is already released: go to step 2.

1. Find this session's run file: `.handyman/*.md` whose frontmatter has
   `session: ${CLAUDE_SESSION_ID}` and a status other than `done` or `stopped`. Set
   `status: stopped`. No such file: say "No active handyman run." and go on with anything else
   the user asked.
2. Add one Log line to the run file: stopped by the user, and what was in progress.
3. Tell the user in five lines or fewer: what is done and verified, what is half done (and
   whether the working tree is in a consistent state), what was not started, and anything
   under Yardstick changes or Parked.
