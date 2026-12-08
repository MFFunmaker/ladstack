---
name: minimize-reader-load
applies: When you add a class, a layer, an interface, or a piece of shared state, and when you review code where an answer takes more than two files to find.
---

# Minimize reader load

Maintainability is the work a reader must do to understand the code. Track two things: **layers to trace** between the question and the answer, and **state to hold** in their head. Line counts and "clean architecture" are proxies; reader load is what matters. A flat file full of mutable state can be as hard to follow as a six-layer adapter stack.

- **Collapse layers that cost more than they save:** wrappers with one caller, interfaces with one implementation and no architectural reason to exist, indirection that was never needed.
- **Make each layer change the abstraction.** A layer that repeats the same methods and arguments as the one below adds load without hiding anything.
- **Prefer interfaces that hide real decisions.** A broad interface hiding little makes readers learn both the surface and the implementation.
- **Shrink state scope:** return values over mutations, locals over properties, properties over static state. Derive values instead of keeping copies in sync.
- **Name an invariant once, at the boundary,** so the reader learns it in one place.
- Before adding a layer or a piece of state, ask whether it reduces load elsewhere by at least as much.

Ports and adapters that [`LARAVEL_DDD_ARCHITECTURE.md`](../LARAVEL_DDD_ARCHITECTURE.md) requires are not one-caller wrappers; the architecture is the reason they exist.

**The test:** can a new reader answer "where does this come from?" and "what can change it?" in under a minute?
