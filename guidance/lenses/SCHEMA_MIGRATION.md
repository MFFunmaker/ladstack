---
name: SCHEMA_MIGRATION
applies: Adding or changing migrations, columns, indexes, constraints, or backfills.
paths: [database/migrations/**, app/Models/**, database/factories/**, database/seeders/**]
pairsWith: [MIGRATION_SCHEMA_CHANGE, FEATURE_IMPLEMENTATION, SPEC_TO_PUNCHLIST]
---

# Schema migration

Schema changes are expensive and hard to reverse. Make one only when the requirement needs a different persisted shape.

- **Approval first.** A migration needs approval in the task or a punch-list decision. Without it, return `needs_input` with the planned change.
- **Migrations only.** Every shape change goes through a migration file, never through Tinker, `DB::statement` outside a migration, seeders, or application code.
- **Never edit an applied migration.** Write a new one.
- **Alter completely.** When changing a column, restate every attribute you mean to keep. A partial redefinition drops the rest.
- **Order.** Create parent tables before children. Add stricter constraints and partial indexes after the base tables and backfills they depend on.
- **Existing rows.** Account for nullability, defaults, historical rows, and backfill cost. Heavy backfills, lock-prone rewrites, and index builds on busy tables need approval.
- **Columns in use.** Dropping or renaming a column that existing code reads needs expand and contract, and approval. Adding identity columns such as `users.uuid` or tightening nullability/uniqueness on existing tables follows the staged expand, deploy, backfill, constrain, and cutover rollout of `DATA-07`.
- **Package tables.** Keep Laravel- and package-owned tables close to stock.
- **Reversibility.** Implement `down()` safely, or declare the migration irreversible and say why.
- **Engine.** Write for the production database engine, and prove the migration there (the `TEST_PROOF` lens). Guard engine-specific features only when the repository supports more than one engine.
- **Context map.** Update `CONTEXT_MAP.md` when the change affects a bounded context's aggregates, Published Language, or consumed table and column dependencies (such as `users.uuid`, `users.role`, or read-model projections) under `MAP-02` (see the `DDD` lens).
