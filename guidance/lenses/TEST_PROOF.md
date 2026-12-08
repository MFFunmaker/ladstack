---
name: TEST_PROOF
applies: Writing, reviewing, or relying on tests, CI, or any check as proof.
paths: [tests/**, phpunit.xml, .github/workflows/**]
pairsWith: [AUDIT, REVIEW_AND_FIX, FEATURE_HARDENING, BUG_FIX]
---

# Test proof

Tests are proofs, not checkboxes. Count proven paths, not tests.

- **Map paths to proof.** For each error path, each `finally` cleanup, and each supported format or branch in scope, find the test that forces it and asserts the outcome. Missing proofs are findings, ordered by risk.
- **Read the assertions.** A test that mocks the component under test proves orchestration, not behavior.
- **Prove on the production surface.** Tests use the real queue driver where behavior depends on it, and a browser where the success signal lives in the interface. For a database locking or isolation claim, run two independent connections against committed rows on the production database engine (using `DatabaseTruncation` or `DatabaseMigrations`, never `RefreshDatabase` or SQLite; `TEST-06`), force the operations to overlap, and assert both the lock refusal/retry and the stored outcome. A check that passes only on a lighter surface proves nothing about production.
- **Checks must see the code.** If PHPStan, the architecture tests, or the suite can't reach some code, such as an excluded path, that code is unproved. Move the code or widen the check.
- **Commit the harness.** A performance or load measurement that justified a change gets committed with it, so it can be rerun.
- **Isolation.** Tests that write files or rows clean up after themselves and don't depend on run order.
- **CI.** If the repository has no CI running the done gate, say so in `notes`. A green run on one machine is weaker proof.
- Don't delete an existing test without approval. Strengthen or supersede it.

Report missing coverage, weak tests, and hygiene problems, and name strong tests worth copying.
