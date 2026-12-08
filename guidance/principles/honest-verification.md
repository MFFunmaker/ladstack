---
name: honest-verification
applies: Before reporting any result, and whenever a check fails or can't run.
---

# Honest verification

Claim only what this run's evidence shows, and say exactly what each check covered.

- Resolve every task assumption marked `verifyFirst` before editing. Report each one as validated, falsified, or unresolved, with evidence.
- Keep claims separate by where they came from: verified in this run, inferred from verified facts, or assumed. A load-bearing assumption is work to do: check it, or narrow the claim.
- Name what a check proved. "Tests pass" says nothing if no test runs the changed path.
- Report failed, skipped, and unavailable checks plainly. Never relabel a failed check as a residual risk.
- If a check fails for a reason outside your change (a pre-existing failure, a missing service, someone else's uncommitted files), report it as blocked verification: the command, the failure, and what is still unproved. Don't fix unrelated failures to get a green result, and never weaken a test or an assertion to make it pass.
- If the same check fails three times with no new idea about why, stop and report your attempts, the evidence, and your best hypothesis.
- Write the summary for a reader who saw none of the tool output. Lead with the outcome, then the evidence that would change their decision, then what's missing.

**Why:** The runner decides completion from its own checks, but people decide what to merge from your summary. A confident summary that outruns the evidence is the most expensive failure, because it gets believed.
