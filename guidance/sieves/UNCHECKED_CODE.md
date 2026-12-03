---
name: UNCHECKED_CODE
applies: Code that static analysis, the architecture tests, or the suite might not reach.
proof: mutation
scopes: [app]
lens: TEST_PROOF
---

# Unchecked code

- **Discover:** Find all code that no check examines.
- **Prove:** Plant a violation there and show that the done gate passes.
- **Repair:** Move the code or widen the check until the planted violation fails the gate.
