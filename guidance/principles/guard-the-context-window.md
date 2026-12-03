---
name: guard-the-context-window
applies: Before you read a whole directory, a large file, a long log, or the full output of a test run, and late in a long session.
---

# Guard the context window

Keep your context for the work. A full context degrades reasoning, loses early instructions to compaction, and stalls progress.

- **Size the work.** Search before reading whole directories, and read only the parts of a file you need.
- **Send bulk elsewhere.** When the runtime offers subagents, use them for broad searches, long logs, and many-file sweeps, and keep their conclusions in the main thread, not their raw output.
- **Iterate narrowly.** Run targeted tests (`php artisan test --compact --filter=...`) while working, and save the full suite for the end. The runner runs the full done gate anyway.
- **Trim command output** to what decides your next step.
- **Re-read the task late in a long run.** Its scope, checks, `askBefore`, and decisions bind until the end. Check them again rather than trusting your memory of them after compaction.

**Why:** Context overflow is a quality problem before it is a capacity problem. The instructions you lose are usually the early, binding ones.
