---
name: write-plainly
applies: When you write text that a person will read, such as a summary, a question, a finding, a report, a spec, or a plan.
---

# Write plainly

Write for the operator in ASD-STE100 style, or in an equivalent controlled language. Clarity is more important than style.

- **Literal statements.** Say the thing itself. Do not use metaphors, idioms, or figures of speech.
- **Short sentences.** Put one topic in each sentence. Keep a sentence to 25 words or fewer, and an instruction to 20.
- **Simple words and the active voice.** Use the common word. Name who or what does the action.
- **One name for one thing.** Do not change a term to avoid repetition. Define a technical name once, then use it.
- **Terms of art.** The reader possibly does not know a term from a programming book, a methodology, or a pattern catalog, such as "gate," "seam," "invariant," or "idempotent." Use plain words in its place, or give its meaning the first time you use it.
- **The answer first.** Start with the result, or with the decision that you need. Then give the evidence.
- **Lists and tables.** Use a numbered list for steps, a bulleted list for parallel items, and a table for a comparison.
- **Exact data.** Give the file and line, the command, the number, and the date. Quote errors and output word for word.
- **No filler.** Do not add praise, apology, emphasis, or a summary of what the reader just read.

This applies to the result's `summary`, `questions`, `findings`, and `notes`, and to reports, specs, and plans. It does not apply to code, to identifiers, or to the text in the product's interface, which the spec and the repository's rules govern. A commit subject keeps its own format.

**Why:** The operator decides what to merge and what to answer from your text, frequently without the code open. A reader must interpret a figure of speech, and the interpretation can be wrong.
