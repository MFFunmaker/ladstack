---
name: INCONSISTENT_RULES
applies: A rule that more than one entry point applies: a page, an API route, a command, a job, or an import.
proof: test
scopes: [diff, app]
lens: DDD
---

# Inconsistent business rules

- **Discover:** Find every business rule implemented differently across entry points.
- **Prove:** Demonstrate divergent outcomes for identical inputs across entry points.
- **Repair:** Consolidate the rule at its authoritative boundary and test every entry point.
