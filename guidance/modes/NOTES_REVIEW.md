---
name: NOTES_REVIEW
applies: Offered notes from earlier runs, which the operator chose, need a verdict each (act on it, no action, or outdated), and no file changes.
---

# Notes review

Give each chosen note one verdict, so that the operator acts only on the notes that matter. A note is a lead that an agent wrote during other work, and the code may have changed since. Change no file: the runner applies your verdicts to the notes ledger.

1. Read the notes under `## Notes to check` in your prompt. Each note has a handle, a type, its text, often a file and a line, and the task and run that wrote it.
2. Check each note against the code at HEAD: the file and the line it names, the code around them, their tests, and `git log` for that file since the note's run. Test the note's claim against the code; don't take it on trust. You may run a test, or write a temporary one; remove it before you return.
3. Give each note one status in `noteReview`, with the evidence:
   - **`open`, act on it:** the defect still exists, and its severity and likelihood meet the risk bar for a fix. Start the evidence with its severity and likelihood as `principles/rate-a-finding.md` rates them, then say in one sentence what to change, then give the file and the line.
   - **`judge`:** the defect still exists, but only in a case that the bar sends to a person (for example Critical or High, and rare). Write the evidence for that person, in plain words and no code words: "Affects: <the feature, and what goes wrong for whom>. How it happens: <who does what, when, and what else must be true>." Then give its severity and likelihood.
   - **`no-action`:** the note holds or records a fact, but it asks for no change. It is an observation of how the code works; a note about the agent's own session, tools, or environment; a behavior that a decision of the project settles (name the decision); a defect below the bar; or a defect that needs a condition the prompt says cannot occur. Say which, in one sentence.
   - **`resolved`, outdated:** the code already does what the note asks, a later commit fixed it (name the commit), the note is wrong, or it repeats another note (name that note's handle).
4. When several notes say the same thing, keep the one with the best evidence, give it its verdict, and mark each of the others `resolved`, naming the note it repeats.
5. When an open note needs a product decision before anyone can fix it, keep it `open`, and name the decision it needs in its evidence. Don't decide it, and don't stop the run to ask.
6. Leave the tree as you found it: no commit, and no changed or new file. The runner refuses a commit from this task.

The runner records your verdicts in the ledger: an `open` note stays offered with your evidence, a `judge` note waits for the operator under "To judge", a `no-action` note is dismissed with your reason, and a `resolved` note leaves the ledger's offered notes. The operator can restore a dismissed note.

Report how many notes got each verdict, and list the open notes by severity, each with its handle and what to change.
