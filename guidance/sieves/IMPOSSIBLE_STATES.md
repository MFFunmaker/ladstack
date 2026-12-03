---
name: IMPOSSIBLE_STATES
applies: Tables, models, and value objects whose fields can combine into a state the domain forbids.
proof: test
scopes: [diff, app]
lens: DDD
---

# Impossible states

- **Discover:** Find every impossible state my data model permits.
- **Prove:** Construct each invalid state through a reachable execution path.
- **Repair:** Prevent invalid states structurally and test that they remain unreachable.
