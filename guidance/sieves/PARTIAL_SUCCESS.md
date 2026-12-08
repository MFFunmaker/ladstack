---
name: PARTIAL_SUCCESS
applies: Operations that report success after more than one write or side effect.
proof: test
scopes: [diff, app]
lens: EXECUTION_PATH
---

# Partial-success inconsistencies

- **Discover:** Find every successful operation that can leave the system inconsistent.
- **Prove:** Reproduce an operation that reports success while leaving inconsistent state.
- **Repair:** Repair its commit and side-effect boundaries and test failure recovery.
