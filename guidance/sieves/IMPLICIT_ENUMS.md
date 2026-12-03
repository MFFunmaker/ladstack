---
name: IMPLICIT_ENUMS
applies: Strings or integers that hold one of a fixed set of values.
proof: test
scopes: [diff, app]
lens: DDD
---

# Implicit enums

- **Discover:** Find every implicit enum.
- **Prove:** Demonstrate an entry point that accepts a value outside the set.
- **Repair:** Declare the set as an enum at its boundary and test that unknown values are rejected.
