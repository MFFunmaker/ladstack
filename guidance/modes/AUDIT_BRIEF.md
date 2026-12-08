---
name: AUDIT_BRIEF
applies: Before the first closing audit, read the finished work and write the brief that the auditor starts from. Change no code and report no finding.
---

# Audit brief

Write the brief that another vendor's model audits from. You get no agent's account of the work: you read the code. The auditor is exact and literal. It answers in full what the brief asks, so a vague question wastes it and a precise one finds the defect. Don't judge the work. A doubt that you have becomes a question in the brief, and the auditor settles it.

1. Read the punch list: its goal, each requirement, each decision, the default of each open question, and its guardrails. Read the domain files that its tasks name. Read `modes/CLOSING_AUDIT.md`, so that you know what the auditor does with each part of your brief.
2. Read the work, task by task, from the manifest in your prompt: every changed file, and the callers and entry points of what changed. For each requirement, find each place where the code implements it and each test that claims to prove it.
3. Write one `brief` entry for each subject under "Subjects the brief must cover". Then add an entry for each decision that sets a rule the code must keep, and for each invariant of a domain file that applies to this work.
   - `claim`: what must be true, from the punch list or the domain file, in one sentence. Don't write what the code does.
   - `loci`: every place that implements or proves the claim, as `path:line` and the function or the test name. Give each entry point that reaches the rule: a page, a command, a job, a listener, another use case.
   - `conditions`: what the code branches on there, exactly as it is written: each input, state, role, constant, threshold, and comparison operator.
   - `questions`: each way the claim could be false in this code. Each question names a function, a constant, or a path, and the case to try. Ask what a specialist in the subject would ask of this exact code:
     - a value on each side of a limit or a deadline;
     - an entry point or a sibling path that reaches the same data without the rule;
     - two actions in the other order, or the same action two times;
     - an input that is missing, empty, or zero;
     - a person or a role that must be refused;
     - a test that passes without the code it claims to prove.
4. Leave out a question that names no code. Leave out a question whose case "The application and its risk bar" rules out, such as a second server in an application that has one.
5. Write the `story`: the punch list's main story from its first action to its last result, in 6 to 15 steps. Each step has explicit values: who acts and in which role, on which record, with which amounts, and at which times in the business's zone. The story crosses the work of every task, and it has at least one value at a limit. When the work is a few unrelated fixes, write one short story for each fix.
6. Check the brief against the manifest. Each subject has an entry. Each entry has at least one place and one question. The files of each task are in the `loci` of at least one entry, or your summary says why that task's work has no rule to check.
7. Change no file, and list no finding. Return `done` with `brief` and `story`.

In the summary, tell the operator in a few plain sentences how many entries and questions the brief has, and which three rules you judge the hardest to keep in this work.
