---
name: boundary-discipline
applies: When wiring validation, error handling, or framework adapters.
---

# Boundary discipline

Validate, narrow types, and handle errors at the system's boundaries. Trust the code inside them.

- **At boundaries** (HTTP requests, Livewire actions, console input, config, queues, external APIs, uploaded files): validate input shape, parse raw data into typed values, apply coarse edge guards, and handle transport errors defensively. In Laravel, that's Form Requests or component validation, then mapping into a DTO or value object.
- **Inside:** trust already-parsed types and propagate errors without repeating shape validation or redundant null checks deep in a call chain. Keep domain invariants in the domain and business authorization in the application use case so no entrypoint, job, command, or test can bypass them.
- **Across a boundary:** expose domain concepts, not the boundary's private representation. Don't pass requests, Eloquent models, or wire formats through the domain's public surface.
- **Business logic** goes in plain classes with no framework dependency, so it can be tested without the framework. The shell (controllers, components, commands, adapters) stays thin and mechanical.

Two tests: is this data crossing a system boundary right now? If not, validating it again is noise. Can this be a plain function the shell just calls? If so, extract it.

**Why:** Scattered validation is noisy, redundant, and gives a false sense of safety, while logic tangled in framework wiring can only be tested through the framework.
