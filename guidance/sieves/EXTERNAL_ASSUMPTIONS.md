---
name: EXTERNAL_ASSUMPTIONS
applies: Calls to external APIs, received webhooks, and imported files.
proof: test
scopes: [spec, diff, app]
lens: EXECUTION_PATH
---

# External assumptions

- **Discover:** Find every assumption my app makes about an external system.
- **Prove:** Demonstrate a plausible response, failure, or delay that the app mishandles.
- **Repair:** Validate each response at the boundary, handle each failure, and test them.
