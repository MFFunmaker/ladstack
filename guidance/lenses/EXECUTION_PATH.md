---
name: EXECUTION_PATH
applies: Multi-step workflows, error handling, transactions, or any code where ordering and failure paths matter.
pairsWith: [AUDIT, REVIEW_AND_FIX, BUG_FIX]
---

# Execution path

Read code by asking "what happens next?" at every branch, and "what happens when this fails?" at every operation that can fail.

- For each try/catch/finally in scope, mark which code each `finally` actually covers. Code between try blocks may be covered by none.
- For each method that creates or receives an owned resource, list every exit: the return, each rethrow, each early return, and each exception a callee can throw. Check what gets cleaned up on each.
- For each transaction, list what runs before it, inside it, and after it. If a step after the commit fails, is the committed state still consistent? Is the order (validate, process, store, commit, clean up) safe if the process dies between steps?
- A user action that is refused or fails partway must not leave its earlier steps saved. Keep one intent in one transaction.
- A form that edits existing state carries the integer `version` it read and rejects a stale write with `StaleRevision` (`LOCK-04`). Do not use `updated_at` for optimistic locking: coarse timestamp granularity collides on concurrent same-second edits, and context models without aggregate-mapped framework timestamps set `$timestamps = false` (`TIME-05`). Otherwise the last write silently wins.
- Trace into callees. Could cleanup run twice, and is that safe?
- Don't assume a catch handles the error. Trace what happens after it.
- For each time the code derives from a local time (a break, a notice time, a deadline, the end of a window), trace it through the spring-forward day and the fall-back day, not only the times the code stores. Two ends of one thing found in two different ways disagree on those days. Read `domains/TIME.md` when the code schedules anything.

Report leaks and inconsistent committed state first, then ordering and double-cleanup problems, then paths that work today but are fragile. List the paths you traced fully as clean.
