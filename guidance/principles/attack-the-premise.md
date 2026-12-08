---
name: attack-the-premise
applies: When two or more fixes that share one premise have failed the same check, including when the runner sends back the same failure twice.
---

# Attack the premise

When fixes that share one premise keep failing the same check, suspect the premise, not the fixes.

- **Write the premise down.** It's the one sentence every failed fix assumed, such as "the job runs after the transaction commits."
- **Test it before the next fix.** Find an observation that would come out differently if the premise were false, and make it. Look at how the failures are distributed, not only at how large they are.
- **Follow the evidence.** If it contradicts the premise, the cause is elsewhere: look for what the failures share that the premise didn't predict. If it confirms the premise, ask the next "why"; the earlier fixes may have treated a consequence.
- **Remove the condition instead of compensating for it.** A mechanism that cleans up after the cause leaves the cause in place and adds work on every run.

**Stop:** don't start the next fix until the premise is written down and tested. The runner stops a task after three failed rounds, so the second failure is the time to do this.

**Why:** Each failed fix is evidence against the belief it assumed. A third fix on the same premise spends effort where the evidence already says the cause isn't.
