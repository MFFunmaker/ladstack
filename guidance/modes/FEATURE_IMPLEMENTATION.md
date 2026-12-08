---
name: FEATURE_IMPLEMENTATION
applies: Build missing behavior, or finish an incomplete slice of a feature.
---

# Feature implementation

Build the smallest complete slice that makes the requested behavior observably true.

1. Confirm the behavior is missing or incomplete. If the real problem is a regression, a hardening gap, or a schema change the task didn't plan, return `needs_input` and name the playbook that fits.
2. Read the spec rows the task `covers`, the nearest working analog in the repository, and the nearest meaningful test. Trace the user-visible path through every layer it touches.
3. Check that the task is one coherent outcome. If it holds several workflows that could ship separately, propose the split instead of building them all.
4. Build only the layers the behavior needs, in dependency order: domain types and invariants, the application use case, infrastructure adapters and bindings, then the entrypoint (controller, Livewire component, command). Use the repository's generators instead of hand-writing what they produce.
5. Reuse existing boundaries and conventions. Add a port, DTO, service, or other abstraction only for a concrete caller, boundary, or testability need, and name it.
6. Implement end to end. Leave no disconnected scaffolding, speculative configuration, or unrelated cleanup.
7. Write tests that prove a meaningful outcome: an invariant, a state transition, an authorization rule, a boundary. A test that only renders, mounts, or doesn't throw proves nothing about real behavior.
8. Keep generated artifacts current where the repository requires them, such as the flow map and `CONTEXT_MAP.md` (see the `DDD` lens).
9. Run the targeted tests, then commit. Run the done gate before you finish when you can; the runner runs it regardless.

Report what changed, the outcome each new test proves, the checks you ran and their results, and the adjacent work you left out.
