---
name: ENVIRONMENT_BEHAVIOR
applies: Code and configuration that branch on the environment, a debug flag, or a missing setting.
proof: test
scopes: [diff, app]
lens: SECURITY
---

# Environment behavior

- **Discover:** Find every behavior that changes with the environment.
- **Prove:** Demonstrate a difference between environments that weakens safety or correctness.
- **Repair:** Make the behavior the same in every environment, or guard the exception explicitly, and test both.
