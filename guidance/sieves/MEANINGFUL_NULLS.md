---
name: MEANINGFUL_NULLS
applies: Nullable columns and optional fields.
proof: test
scopes: [diff, app]
lens: SCHEMA_MIGRATION
---

# Nulls with meaning

- **Discover:** Find every null that has a meaning.
- **Prove:** Construct a reachable record whose nulls contradict each other.
- **Repair:** Give each meaning an explicit state and test that the contradiction is unreachable.
