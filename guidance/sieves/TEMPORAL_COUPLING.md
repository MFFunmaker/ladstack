---
name: TEMPORAL_COUPLING
applies: Jobs, listeners, scheduled commands, and requests that can run at the same time or in a different order.
proof: seam
scopes: [spec, diff, app]
lens: RESOURCE_LIFECYCLE
---

# Temporal coupling

- **Discover:** Find everything whose correctness depends on timing or execution order.
- **Prove:** Reproduce a harmful interleaving, race condition, or execution order.
- **Repair:** Eliminate the temporal dependency or enforce synchronization, then test competing executions.
