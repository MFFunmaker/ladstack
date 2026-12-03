---
name: FEATURE_HARDENING
applies: Raise a working feature to ship quality, covering edge cases, failure paths, interface, tests, and operational readiness.
---

# Feature hardening

Fix a working feature's highest-value gaps with the least churn.

1. Confirm the main path works end to end, and record the proof: a passing test, a browser check, or a traced path. If it doesn't work, this is a bug fix or an unfinished feature; return `needs_input`.
2. State the current state (what works, what is naive, what is untested) and the target state in observable terms. "Cleaner" isn't a target.
3. Choose the two or three probes worth the most for this feature, and say why:
   - **Failure paths.** Each external call, write, dispatch, and file operation on failure, timeout, or a malformed response. Empty, maximal, and concurrent input. Broad catches that hide the real error.
   - **Naive logic.** Magic numbers, string comparisons that should be enums, branches that silently drop a case, defaults that only suit the demo. Changing a default or threshold is a product decision, so ask.
   - **Interface.** Loading, error, and empty states, keyboard and focus, and layout (the `INTERFACE_USABILITY` lens).
   - **Integration realism.** Cache invalidation, a queued job's downstream effect, a command run through Artisan, and an API's 4xx, 5xx, and timeout paths.
   - **Test quality.** Tests that are the only proof of a probed behavior but assert markup or "doesn't throw."

   When the task names sieves, each sieve is a probe too. Run it over the feature as its Discover line says, and prove each instance as its Prove line says before you fix it.
4. Fix the gaps that the risk bar in your prompt sends to a fix, in order of value. Each fix gets its root cause, the smallest change, and a test that fails without the fix.
5. Exercise the feature directly when the tooling allows, not only through the suite.
6. Keep net-new behavior and architecture cleanup out of this pass, and note them.
7. Run the targeted tests, then commit.
8. List each gap you confirmed in the result's `findings`, rated as `principles/rate-a-finding.md` says, with its own `id` and whether you fixed it. For each gap you fixed, give in `proofTest` the name of the test that fails without the fix. The runner runs that test on the task's start commit with only your test files added, where it must fail, and at your last commit, where it must pass. If an unfixed gap needs a decision, put it in `questions`. Never auto-fix rare Critical findings; every unresolved Critical finding holds publication on one grouped operator Accept/Fix screen. Fill in `affects` and `trigger` for every finding, in plain words.

If the probes find nothing material, don't invent work. Return `done` and put the probes you ran and their evidence in `noChange`.

Report the gaps you fixed, what each new or rewritten test proves, the checks you ran, and the risks that remain.
