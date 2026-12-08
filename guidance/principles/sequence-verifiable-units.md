---
name: sequence-verifiable-units
applies: Multi-step work such as sweeps, migrations, and runs of similar edits, and how you order commits.
---

# Sequence verifiable units

Order work as small units that each end in a state you can check, and don't start the next until the current one is green.

- **Cut at proof boundaries.** A unit is something you can check on its own: a reproduced symptom, a contract, a state transition, a passing test. A file boundary isn't automatically a proof boundary. If two pieces can't be checked separately, treat them as one unit.
- **Front-load the risk.** Do first the work that could invalidate the plan, such as an unproven assumption or an unfamiliar API, before work that merely takes effort.
- **Bracket each unit.** Known-good state, one change, run the check, then continue. A break caught at the unit that caused it is cheap to find. One caught after a batch is buried under work built on it.
- **Commit in the order that proves the work.** A failing test, then the fix. A removal, then the reshape. Scaffolding, then the feature. Each commit stands on its own, and the sequence reads as an argument a reviewer can replay.

**Why:** Small checked steps localize failures and turn "trust me" into "watch it go red, then green." They also give the runner and the reviewer clean points to resume from.
