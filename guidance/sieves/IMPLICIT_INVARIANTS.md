---
name: IMPLICIT_INVARIANTS
applies: Rules that must always hold for an aggregate, a record, or a relation between records.
proof: test
scopes: [spec, diff, app]
lens: DDD
---

# Implicit invariants

- **Discover:** Find every invariant my app assumes but never enforces.
- **Prove:** Demonstrate a reachable counterexample for each unenforced invariant.
- **Repair:** Enforce each invariant at its authoritative boundary and add regression tests.
