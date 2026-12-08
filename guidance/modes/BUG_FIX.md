---
name: BUG_FIX
applies: Diagnose and correct a concrete defect or regression.
---

# Bug fix

Find the cause of a concrete defect, fix it with the smallest safe change, and prove the reported behavior is fixed.

1. State the failure in one sentence: what happens, what should happen, and for whom.
2. Reproduce it with the strongest evidence you can reach. Best is a new test that fails against the current code. Next is an existing failing test, command, or log trace. Last is a traced code path plus the task's checks. If you can't reach the best rung, name what prevents it, such as an external service or nondeterminism. When the task names a sieve, its Prove line says what the reproduction must show.
3. Treat the reported diagnosis as a hypothesis. Trace the execution path until the answer is a wrong decision in the code, not a consequence of an earlier one.
4. Write the regression test first and watch it fail. When practical, commit it before the fix so the history reads red, then green. When the task has `covers`, the runner runs the tagged tests on the task's start commit with only your test files added, and at least one test for each requirement must fail there. A test that stops with an error, for example on a class that the fix adds, does not show the defect: make it fail on an assertion.
5. Apply the smallest fix that corrects the behavior for every valid input. A sieve's Repair line says where the fix belongs. Don't hard-code the reported example, loosen an assertion, or add a guard that hides a state that should never exist.
6. Look for the same fault elsewhere: run `sieves/SIBLING_PATHS.md` on your fix. List every other caller, entry point, and variant of the same shape, and fix each one inside the task's scope, or say why it is sound. List the rest in `notes`. When the fix changes a condition or a rule, also run `sieves/CASE_TABLE.md` over it, and give each row whose result differs its own test.
7. Keep cleanup, redesign, and new features out. Fix architecture drift only when it causes the bug or blocks the proof.
8. Run the targeted tests, then commit.

Don't make a speculative edit. If the bug is already fixed, or the behavior matches the spec, return `done` and put the evidence in `noChange`. If you can't attribute the behavior to a cause, return `needs_input` with what you checked and the evidence or decision still needed.

Report the symptom, the cause and its evidence, the fix, the regression proof, and the checks you ran.
