# Guidance

The prompts LAD Stack agents read. An agent starts at [ENTRYPOINT.md](ENTRYPOINT.md), which routes it to the principles, its model note, one playbook, and the lenses its task needs.

## Layout

| Path | What it holds | When an agent reads it |
| --- | --- | --- |
| `ENTRYPOINT.md` | The route and the ground rules. | Always, first. |
| `LARAVEL_DDD_ARCHITECTURE.md` | The Laravel + DDD architecture standard: every rule with its ID, the Dependency Rules, and the Laravel Feature Index. | When working on Laravel DDD code. A repository changes a rule through its own `LARAVEL_DDD_OVERRIDES.md`. |
| `reference/laravel-ddd/` | One small context that illustrates the core rules, with the architecture tests, the PHPStan rules, and planted violations that prove each check fails. Its README lists the surfaces that it omits. | When you need the exact shape of a class or a check. |
| `LARAVEL_DDD_TOOLING.md` | Optional companion tooling guide (`ddd:make:*` generators, `config/ddd.php` arch harness, and `#[Flow]` / `ddd:flows:*` flow map). | When the target repository ships those optional starter-kit tools. |
| `PRINCIPLES.md` | One line per principle with its trigger. Generated. | Always. |
| `principles/` | One short file per principle: what, when, and why. | When its trigger applies. |
| `modes/` | One playbook per task type, as numbered steps. | The one the task names. |
| `lenses/` | Concerns that cut across playbooks, indexed in a generated `lenses/INDEX.md`. | Those the task names, plus any whose trigger matches. |
| `sieves/` | One question per class of defect, with its Discover, Prove, and Repair lines, indexed in a generated `sieves/INDEX.md`. | Those the task names. A spec-writing task runs every sieve with the `spec` scope. |
| `domains/` | Subjects where an error costs money or breaks a rule, such as time, pay, access, and personal data: hazards, invariants and their tests, standards, and compliance questions, indexed in a generated `domains/INDEX.md`. None of it is legal advice: see ["The domain guidance is not legal advice"](../README.md#the-domain-guidance-is-not-legal-advice). | Those the task names, plus any whose words match. |
| `models/` | Optional notes per model profile. | The one for the running profile. |
| `NOTICE.md` | Attribution for the principles adapted from pstack and for the sieves. | Never; it's for maintainers. |

## Why there are several kinds of file

Every file here is a prompt. The kinds differ in what selects a file for a task, and in what the runner's code enforces for it. A task reads only the files that its keys select, so the folder can grow and each task's reading stays short.

| Kind | The question it answers | What selects it for a task | What the runner enforces |
| --- | --- | --- | --- |
| Entry point | Where do I start, and what is never allowed? | Every task. | The task's prompt names it. |
| Principle | How do I work at this moment? | A trigger in the work, such as "before you add a guard". The agent compares each trigger in `PRINCIPLES.md` with its work. | Almost nothing. The runner names `principles/keep-a-notes-file.md` in each prompt, names `principles/attack-the-premise.md` when the same check fails two rounds in a row, and puts `principles/rate-a-finding.md` in a closing audit's prompt. |
| Playbook (mode) | What does this task deliver, and in which steps? | The task's `mode`: exactly one. | The result lists each numbered step of the playbook. The mode also sets rules: where the task can stand in a punch list, what it may change, and which proof it owes, such as a test that fails on the start commit for a bug fix. |
| Lens | Which concern do I look through, such as security or performance? | The task's `lenses`, and a trigger or a path in `lenses/INDEX.md` that matches the work. | Each finding names its lens. |
| Sieve | Which one class of defect do I look for, how do I prove an instance, and where does the repair belong? | Only a task that names it in `sieves`: at most three, or one for an audit. A spec-writing task runs each sieve with the `spec` scope. | The limit on their number. |
| Domain | What is dangerous in this subject, such as money, time, access, or personal data? | The task's `domains`, and a match of the domain's words in `domains/INDEX.md`. | `lad validate` warns when a task's words match a domain that the task does not name. A punch list that changes code and names a domain ends with a second audit and remediation, or with a post-review, unless it is a follow-up. The result gives `domainChecks`, and a question for the owners goes to the later tasks and to `lad report`. |
| Model note | What does this model do wrong by habit? | The profile that runs the task. | The task's prompt names the file. |
| Architecture standard and reference code | What must the target code look like? | Work on Laravel DDD code. | `scripts/check-guidance.mjs` checks that each rule ID a file cites exists. |

The kinds are separate for these reasons:

- **The keys are independent.** A task has one playbook, some lenses, up to three sieves, some domains, and one model. One file for each combination is not possible.
- **Each kind changes for its own reason.** A model note changes with a model, a domain with a law or a standard, and a playbook with the runner's rules.
- **Each file can be measured.** A result records each file that the agent read in `guidanceUsed`, and `lad report` lists the files that no task read in the last five runs.

The runner's behavior depends mostly on the playbook and the domains. A principle, a lens, a sieve, and a model note are advice: the runner knows that an agent says it read the file, not that the agent applied it. So a rule that code can check belongs in a runner check, as "Maintaining" says.

A punch list in [`templates/`](../templates) is not guidance. It is a task that is ready to run, with blanks for its paths: one playbook, its lenses, a model, and fixed steps. `lad start` builds the same kind of punch list from a few words; see "Start work with no punch list" in the repository's [README](../README.md).

## Profiles

| Profile | Runtime | Model note |
| --- | --- | --- |
| `anthropic-opus-5.5` | Claude Code | [models/anthropic-opus-5.5.md](models/anthropic-opus-5.5.md) |
| `anthropic-fable-5.1` | Claude Code | [models/anthropic-fable-5.1.md](models/anthropic-fable-5.1.md) |
| `anthropic-fable-5.2` | Claude Code | [models/anthropic-fable-5.2.md](models/anthropic-fable-5.2.md), a copy of Fable 5.1's until it has its own. |
| `openai-gpt-6-astra` | Codex | [models/openai-gpt-6-astra.md](models/openai-gpt-6-astra.md) |
| `openai-gpt-6.1-sol` | Codex | None yet. |
| `openai-gpt-6.2-astra` | Codex | [models/openai-gpt-6.2-astra.md](models/openai-gpt-6.2-astra.md) |
| `openai-gpt-6.2-sol` | Codex | None yet. |
| `google-gemini-4-hydrogen` | Antigravity CLI | [models/google-gemini-4-hydrogen.md](models/google-gemini-4-hydrogen.md), the same text as Neon's. |
| `google-gemini-4-neon` | Antigravity CLI | [models/google-gemini-4-neon.md](models/google-gemini-4-neon.md) |
| `google-gemini-4-carbon` | Antigravity CLI | [models/google-gemini-4-carbon.md](models/google-gemini-4-carbon.md), the same text as Neon's. |
| `xai-grok-4.6` | Grok Build | [models/xai-grok-4.6.md](models/xai-grok-4.6.md) |
| `xai-grok-4.7` | Grok Build | [models/xai-grok-4.7.md](models/xai-grok-4.7.md), a copy of Grok 4.6's until it has its own. |

A profile needs a note only when its model needs guidance the rest of this folder doesn't give. Model IDs, supported effort levels, and additional `endpoint` profiles (`gemma-local-leaf`, `qwen-hosted-cluster`) are configured in `runner/profiles.json`.

## Maintaining

- Give every rule one home: a ground rule, a principle, a playbook step, a lens item, or a runner check. When a rule is mechanical, prefer the check.
- Principle, playbook, and lens files start with frontmatter: `name` (the file name without `.md`), `applies` (a one-line trigger), and optionally `paths` (file globs that also trigger it) and `pairsWith` (playbook IDs).
- A sieve file's frontmatter has `name`, `applies`, `proof` (`test`, `seam`, `mutation`, or `argument`), `scopes` (`spec`, `diff`, `app`), and `lens` (the lens its findings report under). Its body is the title and the three lines. Keep each line one sentence, and don't add a checklist: a sieve with a checklist is a lens.
- No file has a word limit. Keep a sentence when it changes what an agent does, and remove it when it does not. Do not shorten a rule until it loses a condition, an example, or the name of the wrong result it prevents.
- After any change, run `node scripts/check-guidance.mjs`. It rebuilds `PRINCIPLES.md`, `lenses/INDEX.md`, `sieves/INDEX.md`, and `domains/INDEX.md` from the frontmatter and fails if the committed copies differ (`--write` updates them). It also checks the frontmatter, references, and banned phrasing.
- A domain file says what a law or a standard requires, so each such statement gives its provision and its source, and a legal point is a question for the owners, never a conclusion. State the month in which you checked the provisions, and check a provision against its source again before you change the statement. The repository's README states the limits of these files for a reader; keep it true when a domain file changes.
- A new principle, lens, or sieve names the failure it prevents, in its text or in the commit that adds it. Every file adds a trigger that each agent must compare with its work, so a file that prevents nothing has a cost.
- `lad report` lists the files no task read in the last five runs. When a file stays on that list, fix its trigger or remove the file. A sieve is read only when a task names it, so judge a sieve by its findings.
- Never ask a model to show or reproduce its reasoning. Some models refuse such prompts, and the check rejects them.
