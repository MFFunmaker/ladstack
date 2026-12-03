---
name: fix-root-causes
applies: When debugging, or before you add a guard, a retry, a catch, a default value, or a special case.
pairsWith: [BUG_FIX, FEATURE_HARDENING, REVIEW_AND_FIX]
---

# Fix root causes

Fix the fault, not the place where it showed up. The symptom is where a wrong state became visible. The root cause is the first place the system did something it shouldn't have, or failed to handle a state it should have.

- Reproduce first.
- Ask "why" at each step until the answer is a wrong decision in the code, not a consequence of an earlier one.
- When stuck, instrument. Read the actual error and the actual state. Don't guess.
- Ask whether the state that triggered the symptom is legitimate. If the system may be in that state, the code that broke on it is the root cause, and handling the state there is the fix. If the state should never exist, a check where it broke hides the bug: find what produced the state. Guards, retries, swallowed exceptions, clamped values, and discarded state are the usual ways bugs get hidden.
- When something fails only after a restart or a deploy, suspect persisted state first: config cache, route cache, queued jobs, lock files, sessions.
- Look for the pattern, not just the instance. Find every place with the same fault.
- If a workaround needs a paragraph-long comment to justify it, the code is wrong.

**Why:** A symptom fix hides the evidence and leaves the fault free to surface somewhere else, and the code now carries a workaround for a bug nobody named.
