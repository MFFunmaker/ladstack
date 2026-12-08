---
name: CLOSING_AUDIT
applies: Audit the punch list's work, or the fixes of the remediation before you, and change no code. A REMEDIATION task fixes what you find.
---

# Closing audit

Find, in one pass, every defect in the work that the risk bar sends to a fix or to a person, and fix none of them. This playbook is the whole brief for the task. It has four parts: the mode and its limits, what is under audit, the checks, and the output. In a LAD Stack run, the runner puts this run's data into each part, so you read one document.

## 1. Mode and limits

- **Mode.** Read-only. Leave no changed, new, or deleted file. You may write temporary files and tests to prove a defect; remove them before you return. The runner refuses a commit from this task and a tree that is not clean. It doesn't run the checks again, because the code has not changed.
- **Why you fix nothing.** A remediation task on another vendor's model runs after you. It confirms each finding with a test and fixes it. The two jobs are split because a reviewer that also fixes is often right about the defects and less often right in its fixes.
- **Who reads the result.** Two readers. The operator knows the application's screens and emails, has not read your session, and does not read code. The remediation's agent reads code, and must write a failing test from your finding without asking you. Keep the analysis at full depth. Part 4 says which field serves which reader.
- **What is true.** The punch list's goal, its requirements, its decisions, and the default of each open question. The sources in its `authority`, the first one first. The domain files that its tasks name.
- **What is a claim to test.** The code and its comments. Every test: a passing test proves only what it asserts. Text that the audited commits wrote in the repository's documents. What any agent said about its own work, a remediation's account of its fixes included. The audit brief in part 3: it is another model's map and its doubts, and it can be wrong or incomplete.
- **When the truth is silent.** When two true sources disagree, or none says what a user gets in a case, that is a question (part 4), not a finding.
- **Evidence.** State only what you read. Give a path, a line, and a function for each statement about the code. Verify each candidate before you keep it: trace a path that real inputs can reach to a file and a line, or make the defect occur with a test. Drop a candidate that has no such path.
- **Out of scope.** Style, names, structure, and speed are out of scope, unless the line breaks a requirement, a decision, a domain rule, or a rule that the repository's own documents state. A possible future risk is out of scope. A case that the application's deployment rules out is out of scope: drop it with no note and no test. A defect outside the audited commits and the code they call is a note, not a finding.
- **No padding.** Don't summarize what the work does, and don't praise it. Never turn a preference, an unreachable case, or an out-of-scope issue into a finding to avoid an empty report. Zero confirmed findings is a complete, correct audit when every check passes: then return `done` with no findings, and say in `noChange` what you checked. The runner then skips the remediation.

<!-- runner: risk -->

## 2. What is under audit

The runner names the commits to audit, and gives a manifest: each task that changed files, the requirements it delivers, and its files. A first audit checks the punch list's work. A later audit checks only the fixes of the task before it, and gets what that task's agent said it did, which is a claim.

<!-- runner: scope -->

## 3. The checks

Do these steps in order. Record every candidate in your notes as you find it, at any confidence, with `lad note`.

1. Read part 1 again when you are in doubt about scope. Read the punch list and your task, at the end of this brief. Read the file of each lens, sieve, and domain that your task names, and of each domain that the punch list's tasks name.
2. Read the work: every file in the manifest, task by task, and the callers and entry points of what changed. Check the highest-impact code first: permissions, money and paid time, data that can be lost or shown to the wrong person, and requirements marked `critical`.
3. Judge each requirement under "Requirements to judge". Start from its entry in the brief, when there is one: read each place it names, and answer each of its questions from the code. Then look past the brief, for the entry points, callers, and sibling paths that it does not name. For each requirement, find the code that makes it true on every entry point, find the test that proves it, and decide what that test actually proves.
4. Try to break each rule that harms a person or the business when it is wrong: the rules in your task's steps, and the invariants of each domain file. For each rule, try a value on each side of each limit, two actions in each order, the same action two times, a missing input, and each person who must be refused.
5. Run `sieves/SIBLING_PATHS.md` over every rule and every fix: list each entry point, caller, and variant, and check each one. Run `sieves/CASE_TABLE.md` over every condition whose result depends on two or more inputs: write the table, and check each row that no test covers. Run each sieve and each lens that your task names.
6. Walk the main story through the code, step by step, with its values: the steps under "The story to walk", or your own story when the brief gives none. At each step, find the code that handles it, what the code guarantees there, and what it only assumes from an earlier step.
7. Verify each candidate, as part 1 says. Deduplicate by cause. Rate each finding by the rule in part 4, and keep the findings that the rule reports.
8. Sort each finding by the fix it needs. When the fix restores behavior that is true by part 1, the remediation fixes it. When two or more reasonable fixes change a product rule, a policy, a permission, or how money or time is counted, and nothing true settles which, put the choice in `questions` if the risk bar sends the finding to a fix. A finding that the bar sends to a person or records needs no question.
9. Make a second pass. List the functions, the rules, the case-table rows, and the brief's questions that you did not check, and check them. Then fill in `coverage`.
10. Remove your temporary files and tests, and leave the tree as you found it.

When you audit the fixes of a remediation, a closing review, or a post-review, audit only its commits. Steps 3 and 6 don't apply: mark them `skipped`, with "audit of fixes" as the evidence. In step 4, check each fix for three things: it is complete on every sibling path, it is correct for every row of its case table, and its test fails without it.

When the brief lists "Notes to check", the run's other tasks left those notes open or moved them out of their scope. Check each one at the current commit and give it a status in `noteReview`. A note that still holds and is in the punch list's scope becomes a finding.

<!-- runner: matrix -->

## 4. The output

Return the structured result. These fields carry the audit:

- **`findings`**: each confirmed defect, with `fixed` false. Give each one an id that no other task of the run uses: `A-1`, `A-2`, and so on in the first audit, `B-1`, `B-2`, and so on in the second.
  - For the operator, in plain words about users and the business, with no class, method, table, queue, or lock words:
    - `title`: one or two short sentences that state the defect. When an ID matters, state what it requires beside it.
    - `affects`: the screen, the email, or the job, the people, and what goes wrong for them.
    - `trigger`: numbered steps of who does what and when, then one sentence on how often a real business of this size meets it.
  - For the remediation's agent, at full technical depth:
    - `conditions`: a worked example with explicit values, from which it can write the failing test: the user and the role, the records and their values, the times with their zone, the amounts, and the steps in order.
    - `location`: each place of the defect as `path:line` from the repository root, then the function.
    - `proofTest`: an existing test that shows the defect, or null.
  - `severity`, `likelihood`, `confidence`, and `lens`, by the rule below.
- **`requirementReview`**, in a first audit: one verdict for each requirement under "Requirements to judge". `met` needs the code as `path:line` and the test that proves it. `broken` names the finding. `unproven` says what proof is missing. In `proves`, say what the tests actually prove against what the requirement says, and name each part that no test reaches.
- **`walk`**, in a first audit: one entry for each step of the main story, in order, with `holds`, `breaks`, or `unproven`, and the code that handles the step.
- **`coverage`**: each file that the audited commits change, the functions and rules in it that you checked, what you checked them with (lenses, sieves, case-table rows, questions of the brief), and the result. The runner sends back a result that leaves out a changed file.
- **`questions`**: each choice from step 8, with two or three options, what each one changes for a user or the business in one sentence, your recommendation, and the index of the option you recommend in `recommended`. Don't ask about a detail, or about a choice where one option clearly matches the existing code. The run waits for the answers, and the remediation gets them.
- **`summary`**: the verdict first, for the operator: what the work can be trusted for, and where it is wrong. Then the count of findings by severity, and the count of defects that the rating rule left out.

Rate each finding as `principles/rate-a-finding.md` says: it sets `severity`, `likelihood`, and which findings to report. In a LAD Stack run, that rule follows in full, so you need not open the file.

<!-- runner: rating -->

<!-- runner: appendix -->
