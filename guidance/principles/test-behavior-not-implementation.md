---
name: test-behavior-not-implementation
applies: When you write, change, or keep a test.
paths: [tests/**]
pairsWith: [FEATURE_IMPLEMENTATION, BUG_FIX, FEATURE_HARDENING]
---

# Test behavior, not implementation

A test is a claim about what the code does for its users: a caller, a person using the page, or another service. Behavior is what they can observe: return values, errors, state they can read back, a row written, a job dispatched, a request sent. Implementation is what they can't: private helpers, internal call order, which collaborator did the work.

Judge each test against two imagined edits:

- **Break the behavior.** Return a wrong value, skip an effect, or do it twice. If the test still passes, it proves nothing. Usual causes: an assertion looser than the contract, an expected value computed by the code under test, an assertion on data the test built itself.
- **Change the internals.** Keep every observable result and restructure underneath. If the test fails, it's pinned to the implementation and will need rewriting on every refactor.

Keep tests that catch the first edit and survive the second. To write one, drive the code through its users' interface (an HTTP request, a Livewire action, a command, a use case) with a concrete input, and derive the expected value from the requirement, not from a run of the code.

The contract decides. When "an empty cart never charges" is the promise, asserting that the payment client got no call is behavior; pair it with a case where the charge happens. The error type callers branch on is contract; an exact message is usually not. `assertSee` on incidental text, "the component mounts," and "it doesn't throw" rarely prove anything.

**Why:** Implementation-pinned tests cost a rewrite on every refactor and still catch no bugs.
