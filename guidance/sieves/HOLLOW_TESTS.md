---
name: HOLLOW_TESTS
applies: Tests that a task relies on as proof.
proof: mutation
scopes: [diff, app]
lens: TEST_PROOF
---

# Hollow tests

- **Discover:** Find every test that passes against incorrect code.
- **Prove:** Break the code under test and show that the test still passes.
- **Repair:** Strengthen the test until it fails against the broken code.
