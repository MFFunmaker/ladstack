---
name: SPEC_WRITING
applies: Define a feature's behavior and decisions before implementation, usually together with the user.
---

# Spec writing

Write a spec explicit enough to implement without guessing. You usually write it with the user, so ask as you go.

1. State the feature in one sentence: the outcome for a user or operator, not the mechanism.
2. Read the adjacent specs, the product brief, and the code that already exists. Note overlaps, conflicts, and frozen terms.
3. Name the actors and walk each main workflow end to end.
4. Draft these sections, and mark any that don't apply "N/A" with a reason: goals; non-goals; primary flows; MVP scope; roles and permissions; state model and workflow rules; validation and constraints; notifications and side effects; safety, privacy, and abuse; dependencies and links to other specs; open decisions.
5. Give every requirement a stable ID, such as `R-12`. Punch lists track coverage by these IDs, so a dropped requirement stays visible.
6. Write each rule as who, when, and effect. Each state transition names its trigger, the states before and after, and its side effects. Each permission names its role.
7. Cite the source of every frozen rule. Anything you can't cite is an open decision: state the question, why it matters, what it blocks, and the default if it's deferred.
8. Reference rules that other specs own instead of restating them.
9. Run a blindspot pass over privacy, abuse, authorization, irreversible state, public exposure, billing, legal risk, and schema impact.
10. Mark as Critical each requirement whose break is not acceptable even once: an action without permission, a skipped step that law or policy requires, lost or exposed data, or a wrong charge. A review reports a break of a Critical requirement at every likelihood, as `principles/rate-a-finding.md` says.
11. Run each sieve in `sieves/INDEX.md` whose scopes include `spec` against the draft. Write each instance it finds as a requirement, a rule, or an open decision, and name the sieves that found nothing.
12. Keep implementation architecture out unless it changes behavior or constraints, and make MVP scope distinguishable from future ideas at a glance.

If the behavior is already settled enough that the next step is a punch list, don't rewrite the spec. Return `done` and say so in `noChange`.

Write the spec to the task's artifact path. Report the open decisions and anything a developer would still have to guess.
