---
name: TRUST_BOUNDARIES
applies: Data or identity that crosses from a user, a request, a job payload, or an external system into code that acts on it.
proof: test
scopes: [spec, diff, app]
lens: SECURITY
---

# Trust boundaries

- **Discover:** Find every trust boundary crossed without revalidating authority.
- **Prove:** Demonstrate a reachable unauthorized action or data exposure.
- **Repair:** Enforce authorization at the point of use and add adversarial regression tests.
