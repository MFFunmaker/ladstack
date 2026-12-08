---
name: UNSCOPED_QUERIES
applies: Queries on records that belong to a user, a team, or a tenant.
proof: test
scopes: [diff, app]
lens: SECURITY
---

# Unscoped queries

- **Discover:** Find every query that relies on its caller to limit it to one owner.
- **Prove:** Demonstrate a reachable request that reads or changes another owner's records.
- **Repair:** Scope the query where it is defined and add an adversarial test for each entry point.
