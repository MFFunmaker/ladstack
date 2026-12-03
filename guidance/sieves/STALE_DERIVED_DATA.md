---
name: STALE_DERIVED_DATA
applies: Caches, counters, totals, denormalized columns, search indexes, and exported files.
proof: test
scopes: [spec, diff, app]
lens: RESOURCE_LIFECYCLE
---

# Stale derived data

- **Discover:** Find every derived value that can outlive its source of truth.
- **Prove:** Demonstrate a derived value becoming stale after its source changes.
- **Repair:** Enforce invalidation, synchronization, or recomputation and test freshness.
