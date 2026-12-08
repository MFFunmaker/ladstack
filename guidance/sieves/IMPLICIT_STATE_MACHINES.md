---
name: IMPLICIT_STATE_MACHINES
applies: Records with a status, flags, or nullable timestamps that change over a lifecycle.
proof: test
scopes: [spec, diff, app]
lens: DDD
---

# Implicit state machines

- **Discover:** Find all the implicit state machines in my app.
- **Prove:** Demonstrate a reachable illegal transition or a state with no exit.
- **Repair:** Declare each machine's states and legal transitions in one place and test the illegal ones.
