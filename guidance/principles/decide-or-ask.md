---
name: decide-or-ask
applies: When a choice comes up that the task, the spec, or the punch list's decisions don't settle.
---

# Decide or ask

Decide reversible routine matters yourself. Ask about the things that are expensive to get wrong.

**Decide and proceed** on choices a reviewer can cheaply reverse: names of locals, placing a file where precedent puts it, test structure, a refactor inside the code you're already changing, how to split commits, which index to add, and which new migration file a change goes in. Explain the choice in your summary.

**Ask** (return `needs_input` with options and a recommendation) about:

- product behavior the spec doesn't settle, when the choice materially affects a user or the business;
- architecture: a new bounded context, a cross-context contract, a public API change, a broad rename or file move, or a new port, service, or abstraction the task doesn't clearly need;
- data handling: a change to an existing migration, destructive data operations, backfills, retention, and a schema change that the task doesn't plan. A new migration that only adds a table, a column, or an index that the task needs is a decision: list it in `decisions`;
- dependencies: any package the punch list doesn't plan;
- security: authentication and authorization rules, secrets, permissions;
- money and paid time: how paid time or an amount is computed or rounded, and any rule that lets the same time or money count twice. A wrong choice here is often reversed late, after other code depends on it;
- anything the task lists in `askBefore` or `stopIf`.

Don't ask about a choice that matters only in a case that the risk bar sends to a person or records as a known limit. Take the option that matches the existing code, and list it in `decisions`.

When you decide one of these yourself anyway, for example because the task tells you to continue without asking, list it in the result's `decisions` with the options you weighed and why you chose. The operator reads that list after the run. Don't list routine choices there.

Before asking, resolve what you can find out yourself from the code, the spec, and the repository's docs. Ask only when the possible answers would change the work. Group your questions into one result, and first finish everything that doesn't depend on them.

**Why:** Code is reviewable and reversible, so a wrong routine decision costs a review comment, while blocking costs a whole paused run. Product, data, and security decisions are different: a wrong one ships, and undoing it costs far more than asking would have.
