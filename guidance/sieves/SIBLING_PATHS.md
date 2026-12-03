---
name: SIBLING_PATHS
applies: A fix made in one path when other callers, entry points, or variants have the same shape.
proof: test
scopes: [diff, app]
lens: EXECUTION_PATH
---

# Fixes that miss sibling paths

- **Discover:** For each fix in scope, list every path of the same shape: the other callers of the changed code, the other entry points to the same behavior (a page, a command, a job, a listener, an import, an email), the parallel variants (day, week, and month views; create and edit; one record and a batch), and the copies of the changed logic. Mark each one fixed by this change, sound for another reason (say which), or not fixed.
- **Prove:** Reproduce the original defect through a sibling path that the fix did not reach, with a test that enters through that path.
- **Repair:** Move the fix into the code that all the sibling paths share, or else apply it to each one, and test the defect through every path. Record each sibling outside the task's scope in the result's `notes`.
