---
name: foundational-thinking
applies: Before writing logic, when choosing core types and data structures, ordering scaffolding against feature work, or sharing state between actors.
---

# Foundational thinking

Get the data structures right and the code that uses them becomes obvious.

- **Data first.** Define the core types, tables, and value objects early. Trace every access pattern and choose structures that fit the dominant paths.
- **Structure, not lines.** Keep types and data models consistent with each other. Three similar statements still beat a premature abstraction. Prefer explicit over clever.
- **Concurrency.** Before sharing state between actors (requests, queue workers, scheduled commands), ask what happens if another one changes it at the same moment. If the answer isn't "nothing," isolate it, or protect it with a constraint or lock the database enforces.
- **Scaffold first.** If something helps every later step, do it first: the test setup, a shared type, a factory, a CI check. Setup before features; tests before fixes.
- **Deepen, don't spread.** Each increment should land a coherent abstraction or deepen an existing one, not spread a new capability across callers as special-case coordination.
- **Subtract before scaffolding.** Remove dead code first, then lay the foundation.

**Why:** Structural decisions are expensive to change later, so they deserve care up front. Code-level decisions are cheap to change, so they deserve simplicity.
