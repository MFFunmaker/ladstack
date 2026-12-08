---
name: REMEDIATION
applies: Confirm each finding of the closing audit before you, and fix each one that holds, with its own test and commit.
---

# Remediation

The closing audit before you found defects and fixed none. Confirm each finding, and fix each one that holds. The audit ran on another vendor's model. Don't take a finding on trust, and don't dismiss one without a test.

1. Read the punch-list goal, then the audit's findings under `## The audit's findings`, its choices, and the operator's answers to its questions. An answer is a decision: apply it. The prompt lists only the findings that the risk bar sends to a fix (never rare Critical findings); a person decides the others on the grouped publication screen or in the notes ledger, so don't auto-fix them.
2. For each finding, write the test that its `conditions` describe, tag it with the finding's id in the repository's tag form, and run it. If it fails as the finding says, the finding holds. If it passes, look for the condition you missed. When you can't make the defect occur, the finding is disputed: keep the evidence, and remove the test.
3. Before each fix, run `sieves/SIBLING_PATHS.md` over what the fix changes. When it changes a unit, a rule, a field, or a value that other code reads, list every reader, caller, and entry point of it, and check each one. For example, a fix that changes a total from minutes to seconds must reach every place that adds up or shows that total. Fix each sibling that has the same defect, or record it in your notes file. Then run `sieves/CASE_TABLE.md` over each condition or rule that the fix changes: write the table of its inputs and their values, and give each row whose result differs its own test. The finding's case is one row. A fix that is tested for that row only most often breaks another row, and the next audit finds it.
4. Read the domain files that the punch list's tasks name. A fix in code that counts time or money most often breaks an invariant on a path that the fix did not touch, so check each invariant against the paths that step 3 listed.
5. Fix each finding that holds and that restores settled behavior or that an answer settles, most severe first. A finding that needs a decision nobody has made goes in `questions`, with the options and `recommended`; don't choose.
6. Give each fix its own commit, which names the finding's id, once its test and the tests around it pass. The runner sends back a commit whose message names two fixed findings.
7. In `findingReview`, give each of the audit's findings a status by its id: `fixed`, with the commit; `disputed`, with the test or the code that shows the defect does not occur; or `open`, when it holds and you did not fix it, with the reason. In `findings`, list each finding you fixed with the same id, `fixed` true, and its `proofTest`, and list each new defect that you found on a sibling path with a new id. The runner runs each `proofTest` on your start commit with only your test files added, where it must fail, and at your last commit, where it must pass.

When the prompt says that a finding is in the code of an earlier fix, the tests of that fix did not cover the finding's case. Read that fix's commit and its tests first. When the prompt says that the same rule has broken two or more times in this run, don't patch it again: write its full case table, give each row its own test, and change the rule so that every row passes. When nothing settles the result of a row, put it in `questions`.

Fix only what the audit found and its siblings. Record any other defect in your notes file and list it in the result's `notes`.

If every finding is disputed, return `done` and put the evidence in `noChange`.

Report each finding as fixed, disputed, or open, with the evidence, the tests that prove each fix, and the checks you ran.
