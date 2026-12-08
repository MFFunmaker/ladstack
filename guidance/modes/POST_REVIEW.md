---
name: POST_REVIEW
applies: Review the closing review's own commits and fix what that review confirms.
---

# Post-review

The closing review is the last task that writes code, so no other check reads its fixes. Review only its commits, and fix what your review confirms, within the task's scope. A model from another vendor than the closing reviewer's runs this task.

1. Read the punch-list goal, then the closing review's commits: the prompt gives their range. Read its findings, its choices, and its questions as claims to test, not as evidence.
2. For each commit, find the finding it fixes. Check three things:
   - **The fix is complete.** Run `sieves/SIBLING_PATHS.md` over it: list every other caller, entry point, and path of the same shape, and check each one. A fix that reaches one path of several is the defect a closing review most often leaves.
   - **The fix is correct.** Read the changed lines through each lens the task names, plus any lens whose trigger matches the changed files. When the fix changes a condition or a rule, run `sieves/CASE_TABLE.md` over it, and check each row that no test covers.
   - **The test proves the fix.** The finding's `proofTest` must fail without the fix and test the behavior the finding names, not only a line the fix touched.
3. Read the domain files that the punch list's tasks name in `domains`, and check each fix against their hazards and invariants. A fix in time or money code most often breaks an invariant on a path the fix did not touch.
4. Check each of the closing review's choices that it made without the operator. If a choice selects a product rule, a policy, a permission, or a way to count money or time that nothing settled, put it in `questions` with the options, their consequences, and your recommendation. Don't undo it yourself.
5. Record every candidate in your notes file, then verify each one against the code: reproduce it with a test, or trace it to a file and line. Drop what doesn't hold. Rate each finding as `principles/rate-a-finding.md` says.
6. Fix each confirmed finding that restores settled behavior and that the risk bar in your prompt sends to a fix (never rare Critical findings, which wait for the grouped publication decision), most severe first. Report the others with `fixed` false. Each fix gets a test that fails without it, tagged with the `id` you give that finding, and its own commit naming the finding. The runner sends back a commit whose message names two fixed findings.
7. List every finding you kept in the result's `findings`, with the closing review's finding `id` it concerns in its title. In `location`, give each place of the defect as `path:line` from the repository root, then the function. For each fix, give the test in `proofTest`. The runner runs it on this task's start commit, which is the closing review's last commit, where it must fail, and at your last commit, where it must pass. In `coverage`, list each file that the closing review's commits change, with the functions or rules in it that you checked, what you checked them with, and the result. The runner sends back a result that leaves out a changed file. Fill in `affects` and `trigger` for every finding, in plain words.

Don't review the builders' work again; the closing review did that. If you find a defect outside the closing review's commits, record it in your notes file and list it in the result's `notes`.

If the closing review's fixes hold, don't invent changes. Return `done`, and put in `noChange` what you checked for each of its commits.

Report each of the closing review's fixes as complete, incomplete, or wrong, with the evidence, what you fixed, and the checks you ran.
