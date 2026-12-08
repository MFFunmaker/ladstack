---
name: DUPLICATED_DECISIONS
applies: A business decision that more than one class, query, or template makes.
proof: argument
scopes: [diff, app]
lens: DDD
---

# Duplicated decisions

- **Discover:** Find every business decision implemented in more than one place.
- **Prove:** Demonstrate behavioral divergence or duplicated policy that can independently change.
- **Repair:** Establish one decision authority and test every consumer against it.
