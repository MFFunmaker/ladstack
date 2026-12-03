---
name: UNBOUNDED_WAITS
applies: Locks, pending states, queued jobs, and external calls.
proof: argument
scopes: [diff, app]
lens: RESOURCE_LIFECYCLE
---

# Unbounded waits

- **Discover:** Find everything that waits with no time limit.
- **Prove:** Demonstrate a reachable wait that never ends.
- **Repair:** Give each wait a limit and a recovery path and test the expiry.
