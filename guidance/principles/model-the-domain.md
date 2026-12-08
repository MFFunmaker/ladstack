---
name: model-the-domain
applies: When you write logic with a status, flags, or a lifecycle, add a branch to an if/else chain, add a second boolean beside a first, or write the same rule or array shape in a second file.
---

# Model the domain

Encode the domain in a structure instead of scattering it across conditionals. A structure that matches the domain makes invalid states unrepresentable and deletes branches. Choosing it while writing is cheap; recovering it later reads as a refactor and gets deferred.

Reach for:

- an enum with behavior, or a state machine on the aggregate, instead of scattered booleans and status checks;
- a value object or DTO instead of loose parameters and repeated array-shape assumptions;
- a lookup table, registry, or match on an enum instead of branching spread across files;
- domain events instead of ad hoc side effects bolted onto writes;
- a module organized around one body of domain knowledge instead of steps like load, validate, transform, save. Execution order isn't ownership.

Don't force it. Boring code is right when the current shape is clear, local, and unlikely to grow. Be skeptical of an abstraction that adds indirection without removing branches, duplicated rules, invalid states, or lifecycle risk.

The signs you skipped this: a new feature grows an if/else chain by one more branch, a second boolean must stay in sync with the first, or the same domain rule appears in two use cases.

**Why:** The domain's rules are the code's most valuable content. In one place, they get tested once and changed once.
