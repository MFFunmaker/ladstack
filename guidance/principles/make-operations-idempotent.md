---
name: make-operations-idempotent
applies: When writing jobs, listeners, commands, scheduled tasks, backfills, or anything that can retry or rerun.
pairsWith: [MIGRATION_SCHEMA_CHANGE]
---

# Make operations idempotent

Design every state-changing operation to reach the same correct end state no matter how many times it runs or where the last run stopped.

Ask of each one: what happens if this runs twice? What happens if the previous run crashed halfway?

- **Derive each step from what exists, not from what the last run meant to do.** Read the current state, compare it with the goal, and apply only the difference. In Laravel: prefer database unique constraints with atomic conflict handling (`upsert()`, PostgreSQL `insertOrIgnore()` compiling to `ON CONFLICT DO NOTHING`, or MySQL strict `ON DUPLICATE KEY UPDATE`) over `firstOrCreate()` inside transactions (`firstOrCreate()` in Laravel 13 wraps `create()` in a savepoint via `createOrFirst()`, avoiding PostgreSQL 25P02 aborts, but still adds savepoint overhead and multi-statement read-then-insert snapshot races under repeatable read; never manually catch a raw unique-constraint error without a savepoint inside a PostgreSQL transaction per `TXN-07` and `DUR-06`), idempotency-keyed jobs, and backfills that skip rows already done.
- **Queued work runs more than once.** Jobs and listeners retry after timeouts and failures, so a duplicate delivery must not charge, email, or count twice.
- **Leave nothing a crash makes ambiguous.** A lock, a temporary file, a half-written record, or a claimed job must be recognizable as stale by the next run. Write to a temporary path and rename it into place, and compare artifacts by content rather than by timestamp.

If any answer is "it depends on what the last run left behind," add a reconciliation step.

**Why:** Crashes, retries, and restarts are normal. If partial state changes the next run's outcome, every restart becomes a debugging session.
