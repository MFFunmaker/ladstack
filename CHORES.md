# Chores

Concrete, actionable engineering work for LAD Stack: hardening fixes, proven workflow improvements, and maintenance tasks ready to execute (unlike `DREAMS.md`, which holds unproven thought experiments).

---

## 1. External-boundary hardening & live runtime verification

Motivated by real-world Laravel pilot runs (2026-11-30), where every runner failure occurred at the boundary between LAD Stack and real external runtimes/frameworks rather than in mocked unit tests.

### 1.1 Verify Gemini (`agy`) and Anthropic (`claude`) in read-only `bwrap` turns
- [ ] Run real read-only `bwrap --ro-bind / /` turns on both `agy` (e.g. `google-gemini-4-neon`, used for `AUDIT_BRIEF`) and `claude` (e.g. `anthropic-opus-5.5` / `anthropic-fable-5.2`, used for read-only audits when Codex builds).
- [ ] Verify each runtime under kernel `MS_RDONLY` can:
  - initialize cleanly without crashing on read-only `~/.gemini` or `~/.claude` (seed isolated per-task writable state under `runtimeStateDirectory` if needed, matching `codex.ts`),
  - accept LAD Stack's structured output schemas against the live API,
  - write notes to `$LAD_NOTES` (`noteBoxDir`) and run read-only shell/test commands without nested-sandbox conflicts,
  - fail with kernel `EROFS` on any write to `source/` or `.git/`,
  - resume its session cleanly across multi-turn turns (e.g. blind Turn 1 → Turn 2 or `lad resume`).

### 1.2 Add a live external-boundary smoke suite (`lad doctor --live` / `npm run test:live`)
- [ ] Add an opt-in ~30-second live integration smoke suite that runs one minimal trivial turn on **each real CLI (`claude`, `codex`, `agy`)** in **both writable and read-only `bwrap` modes**.
- [ ] Assert real authentication, live API strict-schema acceptance (for both `runtimeResultSchema` and v2 `phaseWire` schemas), writable `$LAD_NOTES`, kernel `EROFS` on `source/`, and real session resume.
- [ ] Keep it opt-in (separate from offline `npm test`) so CI/local unit tests stay fast and zero-cost, while giving a one-command pre-flight check before major runner releases or real project runs.

### 1.3 Unify isolated workspace materialization
- [ ] Extract one shared isolated-workspace preparation helper used by `prepareWritableTurnWorkspace`, `prepareReadOnlyWorkspace`, and `runGateOnCandidate` in `runner/src/run.ts` and `runner/src/publisher.ts`.
- [ ] Ensure runtime dependency hydration (`hydrateWorktreeRuntime`: `vendor/`, `node_modules/`, `public/build/` + Composer classmap regeneration) and `.env`/scratch overlays (`prepareGateRuntimeMounts`) stay in lockstep across all three paths instead of drifting apart.

---

## 2. Dynamic converging audit and remediation tail

Motivated by LAD Stack's own multi-round Astra/Neon remediation cycles and validated by Astra catching 12 defects (1 Critical, 9 High, 2 Medium) in a real Laravel pilot run after 5,000+ tests passed.

- [ ] Lift the hardcoded 3-pair `CLOSING_AUDIT` / `REMEDIATION` cap in `runner/src/punch-list.ts` and support a configurable `auditTail` block in `ladstack.json` / punch lists.
- [ ] Replace static pair guessing with dynamic alternating-vendor pair spawning up to `maxPairs`, driven by deterministic runner rules (not subjective LLM self-assessment):
  - **Zero-finding stop:** stop immediately when an audit reports 0 auto-fixable findings.
  - **Diminishing-returns bar + one confirmation pass:** once an audit crosses the configured bar (e.g. 0 Critical and 0 High, only Medium/Low remaining), remediate those and run one final confirmation audit/remediation pass (unless a brand-new Critical/High surfaces), then stop cleanly.
  - **Oscillation / regression brake:** halt and hold for the operator if Pair *k* introduces more Critical/High defects than Pair *k−1* fixed or re-flags the same requirement/location in a tug-of-war.
  - **Fix-scoped vs. full-diff resweep:** keep Pair 2+ fix-scoped by default, with an opt-in `resweepFullDiff` mode for high-invariant or security-critical punch lists.
- [ ] Surface dynamically spawned tail pairs cleanly in `watch.html` and `report.ts`.

Config sketch:

```json
"auditTail": {
  "maxPairs": 5,
  "diminishingBar": "no-critical-or-high",
  "confirmationPass": true,
  "haltOnOscillation": true,
  "resweepFullDiff": false
}
```

---

## 3. Metaprompt brief compiler for hyper-literal auditors (Neon → Astra)

Upgrade `AUDIT_BRIEF` / `auditPrompt()` (and standalone `AUDIT` / planning tasks targeting Astra) with the Neon → Astra workflow proven across LAD Stack's own audits.

- [ ] Keep controller invariants tamper-proof (`riskBar`, output JSON schema, evidence contract, and blind-first Turn 1 → Turn 2 isolation stay runner-owned).
- [ ] When the downstream auditor runs on an Astra profile, instruct `AUDIT_BRIEF` (typically Gemini 4 Neon) to compile structured, hyper-literal specification inputs injected by `auditPrompt()`:
  - **Falsifiable invariant checks & probes:** zero fluff and zero vague verbs ("carefully check", "consider"); every probe names exact files, lines, symbols, branch conditions, thresholds, and edge cases.
  - **Explicit `outOfScope` boundaries:** compiled from deferred spec items, `ownerAnswers`, and non-goals so hyper-literal Astra stays focused on in-scope defects.
  - **Pre-flagged `ambiguities`:** Neon audits the task/requirements for under-specified boundaries a hyper-literal model would exploit or misinterpret — resolving what authority docs settle and marking genuinely ambiguous gaps so Astra classifies them as `UNKNOWN` / `unproven` (or pauses via `needs_input` in standalone audits) instead of firing false-positive Criticals.

### Reference Astra metaprompt (verbatim)

> I need your help writing a prompt for a very special model called GPT-6.2 Astra. Based on extensive experience, Astra behaves like a hyper-intelligent savant colleague: it has an immense capacity for sustained focus, niche domain mastery, and first-principles synthesis across almost any field of study.
>
> Its defining trait is superhuman literalness. It treats every word in a prompt as a binding specification and does not gracefully guess unstated human intent—which can make casual communication difficult. However, when you lean into that precision, it becomes a detail-oriented, encyclopedic juggernaut that excels at exhaustive auditing, adversarial verification, and deep architectural planning.
>
> How to design the prompt for Astra:
>
> 1. Zero fluff, zero persona hype: Do not flatter Astra, tell it how smart it is, or use motivational clichés. Write like a formal engineering specification.
> 2. Exploit its literalness with airtight structure: Define every key term, constraint, severity tier, and stopping condition unambiguously. Leave no vague verbs (e.g., "carefully check" or "consider"). Explicitly state what is out of scope so its thoroughness stays focused on what matters.
> 3. Channel its appetite for rigor, not unnecessary complexity: Give it dense, high-signal, demanding analytical tasks (invariant checks, edge-case falsification, failure-mode tracing, cross-layer contradictions), while explicitly penalizing speculative bloat or over-engineering.
> 4. Enforce an evidence & uncertainty contract: Require exact citations (files, lines, symbols, specs) for every claim, and require it to label unverifiable gaps as UNKNOWN rather than interpolating.
> 5. Separate internal depth from human-readable output: Encourage maximal analytical density internally, but bind its final output to a rigid, prioritized, decision-ready schema so a human or downstream implementation agent can act on it without wading through unranked detail.
>
> Before writing the final prompt for Astra, flag any ambiguities or under-specified boundaries in my task description that a hyper-literal model would exploit or misinterpret.

---

## 4. Grok Build CLI driver and xAI Grok 4.6 / 4.7 / 4.8 readiness

Prepare LAD Stack to run xAI models through the Grok Build CLI as a full fourth independent vendor alongside Anthropic (`claude`), OpenAI (`codex`), and Google (`agy`), ready for Grok 4.6, 4.7, and the upcoming Grok 4.8 release.

- [ ] Implement `runner/src/drivers/grok.ts` (`grokDriver`) wired into `runner/src/run.ts` and `runner/src/profiles.ts`, matching `claude.ts` / `codex.ts` / `agy.ts` conventions:
  - structured JSON output schema enforcement (with any Grok/xAI strict-schema adapter needed),
  - streaming feed event parsing (messages, tool calls, commands, reads, file changes, usage/tokens, session ID),
  - clean session resume across turns (questions, repair rounds, blind-first audits, `lad resume`),
  - isolated per-task writable runtime state directory (`runtimeStateDirectory`) under kernel `bwrap --ro-bind / /` so `readOnlyEnforcement` can be flipped to `true` safely.
- [ ] Confirm and wire model IDs and supported effort levels in `runner/src/profiles.ts` (and model notes under `guidance/models/`) for `xai-grok-4.6`, `xai-grok-4.7`, and `xai-grok-4.8` as soon as IDs are published.
- [ ] Verify DCG hook integration / preflight check for Grok Build CLI in `runner/src/commands.ts` (`lad doctor`).
- [ ] Add Grok Build to the live external-boundary smoke suite (`lad doctor --live` / `npm run test:live`) covering both writable and read-only `bwrap` turns (real auth, strict schema acceptance, writable `$LAD_NOTES`, kernel `EROFS` on `source/`, and session resume).

---

## 5. Fast and ultra-fast mode toggles for supported CLIs and models

Allow operators to opt into faster inference tiers per repo, per punch list, per task, or live from the watch UI when the underlying CLI and model support it (such as Codex `/fast` / fast service tier on GPT models and ultra-fast mode on supported GPT models like Sol, or fast mode on any other CLI that exposes one).

- [ ] Extend `runner/src/profiles.ts` with a capability declaration per profile/runtime listing supported speed modes (e.g. `speeds: readonly ('standard' | 'fast' | 'ultra-fast')[]`), validating unsupported selections fail-closed in `lad validate`, `lad run`, and `/api/request`.
- [ ] Layer `speed` (default `'standard'`) across `ladstack.json`, punch list defaults, task overrides, CLI flags, and live `set` requests in `runner/src/watch.ts` / `runner/src/commands.ts` (matching how `effort` is layered today).
- [ ] Pass the runtime-specific CLI flag / config override in each supporting driver (`codex.ts`, and `claude.ts` / `agy.ts` / `grok.ts` where supported) without altering reasoning `effort` unless the runtime couples them.
- [ ] Surface the speed toggle in `runner/web/watch.html` (task Settings tab and global defaults), showing only the modes valid for the task's selected profile, and record the active speed tier in `events.jsonl` and `report.ts` scorecards.


