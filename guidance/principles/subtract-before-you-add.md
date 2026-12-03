---
name: subtract-before-you-add
applies: When sequencing an addition, refactor, or rewrite.
---

# Subtract before you add

When evolving a system, remove complexity first, then build on the simpler base.

- Remove dead code, redundant validators, and stub references before constructing anything new.
- Get to the minimum that works before polishing it.
- Design for observed usage, not speculative edge cases.
- Add no validators, parsers, or guards beyond what the spec demands.
- When a reference or comment carries nothing new, delete it rather than leaving a stub.
- Leave the design slightly simpler and more capable than you found it, behind the same or a smaller surface.

Stay inside the task's scope: subtract within the code you're changing, and list larger removals in `notes`.

**Why:** Every line is something to read, test, and keep consistent. Building on dead weight carries it forward, and removing it later is harder once new code depends on it.
