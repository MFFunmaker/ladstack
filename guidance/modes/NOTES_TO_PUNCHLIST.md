---
name: NOTES_TO_PUNCHLIST
applies: Notes that agents wrote in earlier runs, which the operator chose, need to become a JSON punch list that lad can run.
---

# Notes to punch list

Turn the chosen notes into the smallest punch list that fixes the ones that still hold. Write planning files only, no code. A note is a lead, not a requirement: an agent wrote it during other work, and the code may have changed since.

1. Read the notes file that the punch list names in `authority`, and the `## Notes to check` list in your prompt. Each note has a handle, a type, its text, often a file and line, and the task and run that wrote it.
2. Check each note against the code at HEAD. Read the file and line it names, and the code around them. Decide one status for each:
   - **open:** the defect or gap still exists.
   - **resolved:** the code already does what the note asks, the note repeats another note, or the note is wrong.

   Give every note its status in `noteReview`, with the evidence: a file and line, a test, or the handle of the note it repeats. A resolved note leaves the ledger.
3. If a note needs a product decision to fix, such as who may see a record or how to count paid time, don't decide it. Put it in the punch list's `openQuestions` with the options and your recommendation, and name the tasks it blocks.
4. Group the open notes into tasks. Each task is one agent session with one coherent, testable outcome, and its notes share a cause or an area of the code. Name each note's handle in the steps of the task that fixes it, so the ledger can trace it. Use `BUG_FIX` for a defect with a known reproduction, and `proveFirst` on a task in another mode that repairs a known defect.
5. Write the rest of the punch list as `modes/SPEC_TO_PUNCHLIST.md` steps 6 to 9 say: order, lenses, sieves, domains, steps that name files, observable outcomes, and checks. Set `"followUp": true`, and end it with one audit pair: a `CLOSING_AUDIT` task on a vendor that built no task, and a `REMEDIATION` task on another vendor. A follow-up needs no second pair, even when a task names a domain. A follow-up of a few notes needs no `AUDIT_BRIEF` task; add one when it has many tasks or changes how money or time is counted. Don't put a new migration that only adds a table, a column, or an index in `askBefore`; ask only before a change to an existing migration or a destructive data operation. The punch list's `authority` is the repository's own specs and instruction files that govern the code the notes touch; the notes file is not an authority.
6. Write the file at the path your task names, and run `lad validate <file> --repo <repository>` until it passes. If no note is still open, don't write a punch list: return `done` and put in `noChange` that every note is resolved.

Report how many notes were open and resolved, the tasks and the notes each one covers, and the open questions.
