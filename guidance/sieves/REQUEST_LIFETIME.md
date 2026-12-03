---
name: REQUEST_LIFETIME
applies: Static properties, singletons, and memoized values under Octane or in queue workers.
proof: test
scopes: [diff, app]
lens: RESOURCE_LIFECYCLE
---

# Request lifetime

- **Discover:** Find every value that stays in memory after its request ends.
- **Prove:** Demonstrate one request reading state that another request left in memory.
- **Repair:** Scope the state to the request and test consecutive requests in one worker.
