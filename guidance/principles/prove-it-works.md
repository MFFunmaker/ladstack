---
name: prove-it-works
applies: After a change and before you return a result, and before you act on a conclusion, an empty search, or a subagent's report that you haven't checked.
---

# Prove it works

Verify the real thing directly, not a proxy for it.

- Run the feature, read the stored row, load the page, or inspect the diff. "It compiles," a cached value, a log line that should have appeared, and your own or a subagent's report are proxies.
- When a check fails, suspect the way you observed it before suspecting the system.
- An empty search is a claim too. Try another query or tool before concluding that something doesn't exist.
- Re-derive important conclusions another way. After reading code, run it. After observing behavior, read the code that produced it.
- Before handing off, make one genuine attempt to break your result: a boundary input, a different cause that would explain the same symptom, a caller you didn't check, a negative test.
- Match the depth of proof to what failure would cost. A reversible local edit needs a focused test. Work on authorization, concurrency, persisted data, or anything hard to undo needs the falsification attempt and a check through a second channel.
- When you'll repeat a check, script it, so a reviewer can rerun it instead of trusting you.

**Why:** Unverified work has unknown correctness. Indirect checks feel cheaper than looking, but acting on a wrong inference costs far more. Rereading your own work isn't verification: authorship makes you want to agree with it.
