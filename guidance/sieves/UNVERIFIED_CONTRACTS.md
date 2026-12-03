---
name: UNVERIFIED_CONTRACTS
applies: Functions, ports, and DTOs that assume a shape, a range, or a state of their input or output.
proof: test
scopes: [diff, app]
lens: ARCHITECTURE
---

# Unverified contracts

- **Discover:** Find every contract my code assumes but never verifies.
- **Prove:** Construct a reachable caller or input that violates each assumed contract.
- **Repair:** Enforce the necessary preconditions and postconditions and test both.
