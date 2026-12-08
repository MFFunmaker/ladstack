---
name: keep-a-notes-file
applies: In every LAD Stack task. In an interactive session, when you review or audit code, read ten or more files, hand work to subagents, or see something you can't handle at that moment.
---

# Keep a notes file

Write an observation down when you make it. Don't rely on remembering it many steps later.

- **Where.** In a LAD Stack task, use the `lad note` command that the runner names in your prompt. It writes the task's notes file in the run's state directory, and the operator sees each note as you write it. In an interactive session, keep one file per task outside the repository, in your runtime's scratch or temporary directory, so the tree stays clean.
- **What.** What you can't deal with now, and what the operator should know you saw. If you can fix it or check it in this step, do that instead of writing a note.
- **Type.** `candidate` (a possible defect), `return` (a place to come back to), `question`, `out-of-scope`, or `observation` (a fact about the code that matters later, such as a measured query count). Give the file and line when there is one.
- **Candidates first.** In a review or an audit, write every candidate before you verify any. Keep the ones you retract, with the reason, so they can be counted.
- **Subagents.** Have each subagent write its own notes, named with `--agent`, and read them when it finishes, not only its summary.
- **Re-read your notes** after compaction, after a pause, and before each new part of the work: `lad note --list --open`.
- **Close every note before you return a result.** A note closes in one of four ways: `fixed`, `finding` (it is in the result's `findings`), `moved` (it is out of scope, and you listed it in the result's `notes`), or `retracted`, with the reason. In a LAD Stack task, the runner refuses a done result while a note is still open. Say in the summary how many notes closed each way.

**Why:** You see a problem once, and the time to act on it comes later. Compaction and long sessions lose what is only in your context. A note keeps it, its open notes show what is unfinished, and the operator can read what you saw while you work.
