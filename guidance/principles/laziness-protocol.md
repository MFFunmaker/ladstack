---
name: laziness-protocol
applies: When you check the size of your diff, and before you add an abstraction, a layer, or a parameter that passes through several calls.
---

# Laziness protocol

Bias toward deletion and the smallest change that solves the problem.

- **Minimize the diff.** Make the smallest change that solves the problem. Fewer lines beat elegant boilerplate.
- **Consolidate decisions.** Don't make the same choice in several places. Put it behind one source of truth and pass the result along.
- **Make new abstractions earn their place.** Before adding a port, DTO, service, adapter, or interface, name its reason: a second caller, a boundary the architecture requires, or a test that can't be written without it. If you can't name one, don't add it.

**Why:** Each extra layer is permanent reading cost for a benefit that often never arrives.
