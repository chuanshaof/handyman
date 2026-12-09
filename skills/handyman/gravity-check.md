# Gravity check (yardstick changes)

Read this before any yardstick change in a handyman run: an edit that changes what
"passing" means (see the gravity table in [SKILL.md](SKILL.md), section 2).

A failing check is evidence about the work. Changing the check destroys the evidence, so the
burden of proof is on the change.

1. **Claim.** State why the check is wrong and the code is right. "It fails" or "it blocks me"
   is not a claim.
2. **Other direction first.** If any fix to the code under test makes the existing check
   pass, do that instead. What a check measures is not always code under test: a health
   check measures startup, a timeout the slow call, an alarm the load or the leak. Find out
   why that is slow or failing and fix it. Only when it behaves as it reasonably should and
   the check is still stricter is loosening the check a claim: show the measured value next
   to the check's limit and the documented defaults.
3. **Evidence independent of you.** The user's words, the spec or docs, upstream
   documentation, `git log` and `git blame` on the check, other callers. For seeds,
   tolerances, timeouts and retries, show the mechanism that makes the old value wrong.
   "It passes with the new value" proves nothing; if it only passes with one seed, it is
   still broken.
4. **Second opinion.** Run the `handyman:handyman-skeptic` agent with the failing output and the
   proposed diff. Do not give it your conclusion. Skip this step only when the user's own
   request demands the change (they asked for the behaviour this test pins down to change).
5. **Verdict.**
   - The claim holds and the skeptic upholds it: add a list item under `## Yardstick changes`
     that starts with the file's path in backticks, then what changes, the claim, the
     evidence and the skeptic's verdict. Then make the smallest change that fits the claim.
   - Otherwise: leave the check alone. Fix the code, or park the question with your
     recommendation. An entry that records a REJECT or UNSURE verdict opens nothing.

The hook enforces the record. Denied until the file has its entry: edits that change or
delete lines a test file had when the run started, edits to check configuration, new
suppressions and skips, and changed seeds, thresholds, tolerances, timeouts or retry counts.

- **Free:** adding tests, reworking files and lines this run created, and putting back what
  was there when the run started.
- **Misfires.** The gate reads patterns, so it sometimes trips on ordinary code, such as an
  HTTP timeout that is the feature you were asked to change. Then log
  `` - `path` false positive: <why this is not a check> `` and retry. That needs no skeptic.
  Never use the label for a real check: the user sees the misfires counted separately.
- **No routes around it.** Not shell edits, scripts, renames, new config files or a checkout
  of an older version. When the run ends, the hook judges the net change to every file since
  the run started, whatever made it.
