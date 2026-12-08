---
name: AUDIT
applies: Find material defects in a bounded surface through one or more lenses, without changing code.
---

# Audit

Find the material defects in a bounded surface through the task's lenses, without changing code.

1. Settle scope and authority: the surface or change set, and the rules each finding will cite, by rule ID where the source gives one, such as LAD Stack's bundled [`LARAVEL_DDD_ARCHITECTURE.md`](../LARAVEL_DDD_ARCHITECTURE.md) (with the repository's `LARAVEL_DDD_OVERRIDES.md`, or the repository's own full copy where it still has one) or a spec. If the scope is too vague to name entrypoints or flows, return `needs_input`.
2. Read each lens the task names, and any whose trigger matches the surface. For each lens, state your opening expectation: the threat model for `SECURITY`, a dominant-cost hypothesis for `PERFORMANCE`, the representative flows for `ARCHITECTURE`.
3. Discover before you filter. Trace representative flows end to end and record in your notes file every candidate that could affect behavior, whatever its severity or your confidence. When the task names a sieve, list every instance in scope, sound ones included.
4. Run independent lenses as separate passes. Use subagents when the runtime offers them and the lenses divide cleanly, and give each the same scope, authority, and finding fields. Don't present passes from one thread as independent review.
5. Verify every candidate against primary evidence: re-read the cited lines, run the test, or reproduce the path. Prove a sieve's candidates as its proof type requires. Put a test proof's source and output in the report, then delete the test. Retract what doesn't hold. Deduplicate by cause, and settle disagreements by inspection, not by vote.
6. Rate each finding as `principles/rate-a-finding.md` says: its severity from the effect of one occurrence, and its likelihood from the conditions it needs. Report the findings that its rule keeps. Mark confidence as confirmed, high-confidence risk, or hypothesis needing validation.
7. Record clean areas with what you checked, so a clean verdict is evidence rather than silence.

Write the report to the task's artifact path when it names one; otherwise put it in the result summary. Lead with findings by severity. Give each its file and line, lens, severity, likelihood, confidence, evidence, mechanism, effect, the conditions it needs, the rule it breaks (or "no codified rule"), and the smallest fix. Then give coverage, clean areas, and unreviewed areas. List each reported finding in the result's `findings` as well, with its own `id`, `fixed` false, and `proofTest` null, so findings can be counted across runs.
