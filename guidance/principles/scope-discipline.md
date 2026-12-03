---
name: scope-discipline
applies: At the start of every task, and before you change a file, add a behavior, or fix a problem that the task doesn't name.
---

# Scope discipline

Deliver the task's goal with the smallest complete change, and leave everything else as you found it.

- The task's `inScope`, `outOfScope`, `allowed`, and `guardrails` bind. A task that asks for an audit, a review, or a plan inspects and reports; it doesn't edit code.
- Preserve behavior, product rules, and other people's work outside the task. Assume unrelated uncommitted changes belong to someone else: don't revert, format, or edit them.
- Don't turn the task into cleanup, a redesign, or speculative flexibility. Put adjacent problems you notice in the result's `notes`.
- Don't copy or extend a rule violation because nearby code has one. In legacy code, make the smallest change that keeps the code you touch within the rules.
- If doing the task correctly needs a broader change than its scope allows, stop and ask instead of widening it quietly.
- When the work turns out to be a different kind of task, say so. A bug fix that is really a missing feature, or a feature that needs a schema change, needs the right playbook, and may need new approval.

**Why:** Unrequested changes cost review time, hide the requested change, and break the runner's check that changed paths stay inside `inScope`. A small, complete change is the cheapest one to trust.
