# Dreams

This file holds thought experiments. They are not plans, and nothing here is a commitment. `CHORES.md` holds concrete engineering work ready to execute.

## A coding agent that corrects itself and learns

Written on 2026-11-17, in answer to this question from Ike Borup: imagine the most perfect way to consistently guide a perfectly self-correcting coding agent, with the focus on the loop of prompts and checks that self-correction and self-learning need.

### One unit, repeated at every scale

The whole design uses one unit with three parts:

1. **A claim**, written before the work: "after this change, X will be true."
2. **An observation that can show the claim is false**, chosen before the work and held by something that gains nothing when the claim passes.
3. **A record** of the difference between what was predicted and what was observed.

That difference is the only signal the agent needs. When the prediction and the observation agree, the agent continues. When they differ, the agent's model of the system is wrong, so it stops editing and corrects the model first. An agent corrects itself at the moment it sees that it was surprised.

### The loops

| Loop | Period | The claim | Who holds the check | What is remembered |
|---|---|---|---|---|
| Step | Seconds | "This command will print this." | The command | Each surprise, in a notes file |
| Change | Minutes | "This test fails now for this reason, and passes after my change." | A runner that runs the test on both commits | The failing output and the passing output |
| Task | One session | "The outcome exists, and here is my weakest part." | The project's checks, which the agent cannot edit during the task | The result, and the predicted weak part |
| Review | After the tasks | "This defect exists." | A second model that sees the code and the goal, but not the builder's account; a rerun of each finding | Findings, each with its effect and likelihood |
| Lesson | After the run | "This change would have prevented that failure." | A replay of the old failure against the new check or rule | The check, or the rule with the failure that caused it |
| Measure | Continuous | "The review finds defects of this class." | Defects that are planted on purpose | The share found, for each class and each model |

### Three properties that make the correction reliable

- **The agent never grades its own work.** Every check belongs to a program or to another model.
- **The measuring tools are fixed while the product changes.** A change to a test, a baseline, or a check is a separate task.
- **The same failure twice changes the question.** The next prompt does not ask for another fix. It asks: "Write down what your two fixes both assumed, and test that."

### How it learns

After each run, the system takes every defect that was found late and asks one question: "What is the earliest point where this could have been seen, and what cheap signal would have shown it?"

The answer becomes a change at the strongest level available:

1. Make the wrong state impossible to write.
2. Add a check that fails.
3. Add a sentence to the guidance.

Two tests govern every lesson:

- **Before a lesson is kept,** the old failure is replayed, and the lesson must catch it.
- **After a lesson is kept,** it is removed from time to time in a trial run. If the results do not change, it stays removed.

So the guidance grows and shrinks, and each sentence in it has a known origin and a current proof that it still matters. In the ideal state the guidance becomes shorter each month, because the lessons have moved into types, tests, and checks. The codebase then teaches the agent directly, by failing quickly and clearly.

### Where each model is weak

At the end of each task, the agent predicts where the review will find a defect. The system compares the predictions with the findings and with the planted defects. After many runs it knows, for each model, the classes of defect that the model produces and does not see.

It uses that knowledge without being asked. A model that misses lost updates gets the lost-update sieve on every task that writes shared data, and a reviewer from another vendor. The system also tells the agent its own record: "You were confident and wrong in 3 of your last 10 migrations." This is the instruction that would change the agent's work the most. A record of its own errors is more useful to an agent than a general rule.

### The person

The person supplies what no run can observe: what the product is for, which outcomes are unacceptable, and what is good. Each answer becomes a recorded decision, so the system asks each question once.

### What is beautiful in it

The Discover, Prove, and Repair lines of a sieve are the same unit. The system applies them to code, then to its reviews, then to its own guidance, then to its own measurements. There is no separate mechanism for learning. There is one question, asked again one level higher: "Where was I wrong, can I show it, and what do I change so that this error is seen at once the next time?"

### What LAD Stack has of this today

| Part of the design | State on 2026-11-17 |
|---|---|
| A check held by a program, run after each task | Built: the runner's checks |
| A test that fails before the change and passes after it | Built for a bug fix and for a task that sets `proveFirst`. Not used for other tasks. |
| Checks that the agent cannot edit during the task | Built: the `frozen` paths. The tests themselves are not frozen. |
| A reviewer that does not see the builder's account | Built |
| A rerun of each review finding | Built for a finding that a review marks fixed. Not built for an open finding. |
| A changed question after the same failure twice | Built: the repair message names `attack-the-premise` |
| Findings rated by effect and likelihood | Built: `rate-a-finding` |
| Planted defects that measure a review | Built: the review fixture. No real review has run on it. |
| A lesson step after a run, with replay | Not built |
| Removal trials for guidance sentences | Not built |
| A prediction by the agent of its weak part, and a record of each model's misses | Not built |

## The same loop with many agents and unlimited tokens

Written on 2026-11-17, in answer to this question: with a very large number of subagents and unlimited tokens, what changes in the loop?

The unit stays the same: a claim, an observation that can show it is false, and a record. Three things change, because cost no longer decides them.

- **Independent attempts become an observation.** Several agents build the same task from the same brief, and none sees the others. Where their results differ, the spec is unclear or the problem is hard. One agent cannot produce this signal. The checks select the result, not a vote.
- **Selection ends.** Every sieve runs on every change, with one agent for each class of defect. Every claim gets its own agent whose only task is to show that the claim is false. Every change gets planted defects, so each review has a known measure of what it misses.
- **Learning becomes an experiment.** Each lesson runs many times with the sentence and many times without it. Each past task is replayed against the new guidance. A person's judgment of a lesson is replaced by a measured difference with a known spread.

Two limits become more important:

- **Independence is the scarce resource, not tokens.** A thousand copies of one model have the same misses. So the agents must differ on purpose: other vendors, other briefs, and other information. One reads only the spec, one only the code, one only the tests.
- **The person's attention becomes the only bottleneck.** More agents produce more findings and more questions. The rule that a finding must be proved by a run, and the rating by effect and likelihood, matter more as the number of agents grows.

## Settings that scale the loop

Written on 2026-11-17. Ike Borup proposed four settings (his words: levers and dials) that scale the correction loop and the learning loop up or down. The loop is the same at every setting. A lower setting buys fewer observations, so it accepts more risk.

### The four settings

| Setting | What it controls | Example values |
|---|---|---|
| Agents | How many independent observers each claim gets | Builders for a task: 1 to n. Reviewers for a branch: 1 to n. Sieves for a change: the named ones, all that match the files, or all of them |
| Thoroughness | How strong the proof must be, and how hard each agent works | Reasoning effort. Proof required: a traced path, a failing test, or a test that also fails when the fix is removed. Repair rounds |
| Learning iterations | How many trial runs the system can use to test a lesson | Runs for each lesson, with and without it. Lessons tested for each run. Removal trials for each cycle |
| Model pool | Which models can take which role | Lists for build, review, and escalation |

### Rules for every setting

1. **Some properties are not settings.** The agent never grades its own work. The checks are locked during a task. A finding needs a proof. A Critical finding holds the merge. A setting changes how much evidence the loop collects, and never whether evidence is required.
2. **Learning has a minimum.** If the allowed runs are fewer than the noise of the measurement requires, the system says "not enough runs to decide." A lesson from one run is worse than no lesson, because it is recorded as true.
3. **The settings are upper limits, and the runner spends them where the risk is.** The operator does not set values for each task. A task that covers a requirement marked Critical gets more observers and a stronger proof. So does a task in a class of defect where the model's record is poor.
4. **The report shows what a setting did not buy.** For example: "Sieves not run: 21. Builders: 1. No planted defects." The operator can then see the risk that a low setting accepted.
5. **The loop learns its own settings.** The measurements recommend a change, for example: "The second reviewer confirmed no new finding in the last 10 runs." A person approves the change.
6. **A pool with one vendor cannot give independence by vendor.** The system reports that, and gives each agent different information in place of a different model.
7. **A pool with a weaker model changes the other settings.** That model needs more rounds and more checking for the same result.

### Other settings

These are more settings that would scale the two loops. The first four are the ones above.

| Setting | What it controls | Example values |
|---|---|---|
| Independence | What separates two observers of the same claim | Nothing. Another vendor. Another vendor and other information (one reads only the spec, one only the code, one only the tests) |
| Active loops | Which of the six loops run: step, change, task, review, lesson, measure | The step loop costs the most, because it adds a prediction to each command. It can be on only for a weaker model, or only for a task that covers a Critical requirement |
| Task size | How much work one claim covers | One task for a feature, or one task for each file. Smaller tasks give more checks and earlier surprises, and they cost more sessions |
| Stop rule | When a loop ends | A fixed number of rounds. Until a full review pass confirms nothing new. Until a cost or time limit |
| Thresholds | Which findings are reported, which are fixed without a question, and which hold the merge | The table in `rate-a-finding`. The row for Critical is fixed. The rows for Medium and Low can move |
| Escalation | When a stronger model takes the task | Never. After n rounds with the same failure. From the start, for a task that covers a Critical requirement |
| Variation between builders | How different the parallel attempts are | The same brief for all. A different approach named in each brief. More variation finds more unclear points in the spec |
| Measurement rate | How frequently the system measures itself | Planted defects in every review, or in one review of n. The number of unchanged runs used to measure the noise |
| Evidence required for a lesson | How large a measured difference must be before a lesson is kept or removed | A difference larger than the spread of the unchanged runs, by a set factor |
| Memory span | How much history the learning loop uses | The number of past runs that are replayed. How long a model's record of misses stays valid. A new model version starts a new record |
| Authority of the learning loop | What the learning loop can change without a person | Propose only. Apply on a branch for review. Apply when the replay passes. Also which things it can change: guidance sentences, checks, the assignment of sieves, these settings |
| Cost limit, and what gives way first | The limit for a task and for a run, and the order in which the runner lowers the other settings when it reaches the limit | A limit in tokens, time, or money. An order such as: variation first, then the number of builders, then the number of sieves. Proof strength for Critical requirements is last |

Two of these need care:

- **Authority of the learning loop** is the setting with the most risk. A loop that edits its own guidance and its own checks can remove the checks that would show its errors. So the measuring tools must stay outside what the learning loop can change, at every value of this setting.
- **Cost limit** needs a stated order. Without an order, a runner that reaches the limit lowers whatever is next, and that can be the proof for the task that matters most.

One named level can set all of them, in the way that a small, medium, or large budget does. The operator then changes single settings only when a reason exists.

### A sketch of the configuration

This is not built. The repository's `ladstack.json` would hold the defaults. A punch list or a command option could lower or raise them for one run.

```json
"loop": {
  "level": "medium",
  "agents": { "builders": 1, "reviewers": 2, "sieves": "matching" },
  "thoroughness": "high",
  "independence": "vendor-and-information",
  "activeLoops": ["change", "task", "review", "lesson", "measure"],
  "stop": { "repairRounds": 3, "reviewUntilNothingNew": true },
  "escalation": { "afterRepeatedFailures": 2 },
  "learning": { "runsPerLesson": 5, "lessonsPerRun": 3, "authority": "propose" },
  "measurement": { "plantedDefectsEvery": 1, "noiseRuns": 5 },
  "pool": {
    "build": ["anthropic-opus-5.5"],
    "review": ["openai-gpt-6-astra", "xai-grok-4.7"],
    "escalate": ["anthropic-fable-5.1"]
  },
  "limit": { "tokensPerRun": null, "lowerFirst": ["variation", "builders", "sieves"] }
}
```

## Note for later review: a less capable model

Written on 2026-11-17. Ike Borup has not reviewed this section. He asked for it to be recorded for a later discussion. These are expectations. No such model has run on LAD Stack.

The question: if a much less capable model, such as a small open-weight model, uses LAD Stack, what changes?

The loop keeps its form, but work moves from the model to the program.

- **The program detects the surprise.** The first section says the agent "sees that it was surprised." A weaker model does not do this reliably. The runner compares the prediction with the output and sends: "You predicted X. The output was Y. Explain the difference before your next edit."
- **The program holds the loop.** One claim for each step, one step for each prompt, and smaller tasks. The runner selects the lenses and sieves from the changed files. The model does not select from an index of triggers.
- **The guidance gets longer for that model.** A sentence that a strong model follows without the text can be necessary for a weaker model. That model needs the method, a right example, and a wrong example. So one sentence in the first section is wrong as written: "the guidance becomes shorter each month." It is true for each model separately. Each sentence needs a record of which models need it, and the runner builds the prompt for the profile.
- **Every finding is rerun, and every check is locked.** A weaker model reports more defects that do not exist, and it more frequently deletes a failing test.
- **Its prediction of its own weak part is not trusted.** The measured record replaces it.
- **Roles are mixed.** A weak builder with strong checks is safer than a strong builder with weak checks. The weaker model costs more repair rounds, not correctness, until it cannot converge. Then the runner gives the task to a stronger model.
- **A weaker model does not read this file.** This file describes a design in general statements. A weaker model gets numbered steps derived from it, each with one example.

Ike's observation: most of these changes are deterministic program logic, not edits to a prompt.

| Change | Where it belongs |
|---|---|
| Compare the prediction with the output, and send the difference | Program |
| Hold the loop state, with one step for each prompt | Program |
| Select lenses and sieves from the changed files | Program |
| Build the prompt for each model from the sentences that model needs | Program |
| Lock the checks, and rerun each finding | Program |
| Give the task to a stronger model when the weaker one does not converge | Program |
| The method, with a right example and a wrong example | Prompt |

## Observational wall clock and bundled tooling

Discussed on 2026-11-27 and recorded here on 2026-11-30. Two coupled ideas for making LAD Stack runs faster and sharper without ever pressuring an agent to cut corners: giving models a factual sense of elapsed wall time, and collapsing serial orientation/verification round-trips into coarse-grained composite tools.

### Core principles

1. **Observational, never pressuring (Treatment A).** Timing telemetry is an aircraft instrument cluster, never a countdown or deadline. Labels stay strictly neutral (`elapsed`, `step`, `since_last_commit`, `since_last_green`) — never `remaining`, `budget`, `limit`, or `overdue`. Pair it with an explicit anti-rush rule: never sacrifice thoroughness, architectural depth, or verification to go faster.
2. **Cache-safe tail-only injection.** Never place changing timestamps in the system prompt or mutate earlier messages, so KV/prompt prefix caches stay hot across turns. Append compact timing footers strictly at the tail of tool outputs and incoming turn messages.
3. **Runtime-agnostic across all three vendors.** Works consistently across `claude`, `codex`, and `agy` without vendor forks or patches.
4. **Measured before and after.** Validate via LAD scorecards (`turnSeconds`, `checkSeconds`, `firstPass`, `costUsd`, and independent Closing Audit defect counts) so any speedup comes with equal or higher quality.

### Three architecture pillars

#### Pillar A — Local per-run LAD MCP server (shared seam for bundling and clock)

A lightweight local MCP server spawned per task with task metadata (`allowed`, `inScope`, `frozen`, `runId`, start time):

- **Observational clock footer on every MCP response:**
  `[elapsed: +MMmSSs | step: Xs | since_last_commit: +MMmSSs | since_last_green: +MMmSSs]`
- **Coarse-grained composite tools:**
  - `batch_read(slices[])` — read multiple exact file/line ranges in one call.
  - `symbol_context(symbol)` — AST/LSP-backed lookup returning definition, types, callers/callees, and related tests in one call (works in `read-only` audits too).
  - `verify_compact(cmd)` — runs a check or test, strips passing noise, returns exit code, exact duration, and concise failure diagnostics; can sit on top of warm daemons (`tsserver`, `tsc --watch`, warm test runners) to eliminate cold-start latency.
  - `multi_edit_and_verify(edits[], checkCmd)` *(writable tasks only, optional)* — atomic multi-file patch with immediate `frozen`/`inScope` enforcement before touching disk and an immediate fast check.
- **Native telemetry stream:** emits per-tool wall-clock duration, batch size, and output byte counts directly into `events.jsonl`.

#### Pillar B — Deterministic Turn-1 pre-packing (`prompt.ts`)

Eliminate routine orientation round-trips before Turn 1 even begins:

- Compact AST/symbol repo map of `inScope` files.
- Historical command timing table mined from prior `events.jsonl` runs (e.g., `check: ~2s`, targeted test: `~1s`, full gate: `~63s`).
- Targeted failure slices pre-attached on repair rounds.

#### Pillar C — Scorecard tool-efficiency and time-curve diagnostics (`report.ts`)

Measure and surface:

- Tool calls per turn (parallelism / batching ratio)
- Model think time vs. tool wait time
- Duplicate unchanged reads and raw tool output bytes pulled into context
- Build/craftsmanship time vs. adversarial audit/hardening tail time

### Open decisions before implementation

- **Delivery surface:** local LAD MCP server vs. lightweight CLI helpers vs. hybrid (MCP primary + CLI fallback when native shell runs).
- **Minimum viable v1:** start with `report.ts` telemetry + Turn-1 timing table + `batch_read` & `verify_compact`, then add AST `symbol_context` and warm daemons in v2.
- **Guidance wording:** how `ENTRYPOINT.md` / `principles/` teach models to use observational timing for diagnostic layering, spotting unexpectedly slow passing tests, leverage-building, and exiting rabbit holes without rushing.
- **A/B `lad bench` protocol:** Control vs. Observational Telemetry vs. Telemetry + Bundled MCP, comparing wall time, token cost, and Closing Audit findings.
