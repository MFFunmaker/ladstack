# Principles

Read a principle's file when its trigger applies, at the start or when the work reaches it.

- [Attack the premise](principles/attack-the-premise.md): When two or more fixes that share one premise have failed the same check, including when the runner sends back the same failure twice.
- [Boundary discipline](principles/boundary-discipline.md): When wiring validation, error handling, or framework adapters.
- [Brief a subagent](principles/brief-a-subagent.md): When you hand work to a subagent, and when you use what it returns.
- [Decide or ask](principles/decide-or-ask.md): When a choice comes up that the task, the spec, or the punch list's decisions don't settle.
- [Encode lessons in structure](principles/encode-lessons-in-structure.md): When you catch the same mistake or correction a second time, or when a rule could be checked mechanically.
- [Fix root causes](principles/fix-root-causes.md): When debugging, or before you add a guard, a retry, a catch, a default value, or a special case.
- [Foundational thinking](principles/foundational-thinking.md): Before writing logic, when choosing core types and data structures, ordering scaffolding against feature work, or sharing state between actors.
- [Guard the context window](principles/guard-the-context-window.md): Before you read a whole directory, a large file, a long log, or the full output of a test run, and late in a long session.
- [Honest verification](principles/honest-verification.md): Before reporting any result, and whenever a check fails or can't run.
- [Keep a notes file](principles/keep-a-notes-file.md): In every LAD Stack task. In an interactive session, when you review or audit code, read ten or more files, hand work to subagents, or see something you can't handle at that moment.
- [Laziness protocol](principles/laziness-protocol.md): When you check the size of your diff, and before you add an abstraction, a layer, or a parameter that passes through several calls.
- [Make operations idempotent](principles/make-operations-idempotent.md): When writing jobs, listeners, commands, scheduled tasks, backfills, or anything that can retry or rerun.
- [Minimize reader load](principles/minimize-reader-load.md): When you add a class, a layer, an interface, or a piece of shared state, and when you review code where an answer takes more than two files to find.
- [Model the domain](principles/model-the-domain.md): When you write logic with a status, flags, or a lifecycle, add a branch to an if/else chain, add a second boolean beside a first, or write the same rule or array shape in a second file.
- [Prove it works](principles/prove-it-works.md): After a change and before you return a result, and before you act on a conclusion, an empty search, or a subagent's report that you haven't checked.
- [Rate a finding](principles/rate-a-finding.md): Before you report a defect that a review, an audit, or a sieve found.
- [Scope discipline](principles/scope-discipline.md): At the start of every task, and before you change a file, add a behavior, or fix a problem that the task doesn't name.
- [Sequence verifiable units](principles/sequence-verifiable-units.md): Multi-step work such as sweeps, migrations, and runs of similar edits, and how you order commits.
- [Subtract before you add](principles/subtract-before-you-add.md): When sequencing an addition, refactor, or rewrite.
- [Test behavior, not implementation](principles/test-behavior-not-implementation.md): When you write, change, or keep a test.
- [Write plainly](principles/write-plainly.md): When you write text that a person will read, such as a summary, a question, a finding, a report, a spec, or a plan.

Generated from each file's frontmatter by `scripts/check-guidance.mjs --write`. Edit the principle files, not this list.
