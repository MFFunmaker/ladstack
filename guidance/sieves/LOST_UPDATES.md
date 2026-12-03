---
name: LOST_UPDATES
applies: Forms, counters, and jobs that read a value, compute, and write it back.
proof: seam
scopes: [diff, app]
lens: EXECUTION_PATH
---

# Lost updates

- **Discover:** Find every read-modify-write that two actors can interleave.
- **Prove:** Reproduce an overwritten update with two actors.
- **Repair:** Guard the write with a lock, a version check, or an atomic statement, and test competing writers.
