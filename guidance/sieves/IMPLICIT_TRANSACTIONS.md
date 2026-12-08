---
name: IMPLICIT_TRANSACTIONS
applies: Operations that write more than once, or that write and then call, dispatch, or send.
proof: seam
scopes: [spec, diff, app]
lens: EXECUTION_PATH
---

# Implicit transactions

- **Discover:** Find all the implicit transactions in my app.
- **Prove:** Demonstrate how each multi-step operation can partially complete.
- **Repair:** Make each operation atomic or recoverable and test interrupted execution.
