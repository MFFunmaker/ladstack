---
name: MIGRATION_SCHEMA_CHANGE
applies: Plan or make a persisted-shape change, such as tables, columns, indexes, constraints, or backfills.
---

# Schema migration

Plan or make the smallest safe persisted-shape change the requirement needs. Apply the `SCHEMA_MIGRATION` lens throughout.

1. Confirm a schema change is necessary. Read the current migrations, models, and data flow. If the requirement can be met without changing persisted shape, don't edit; return `needs_input` with the evidence and the cheaper path.
2. Confirm the change is approved by the task or a punch-list decision. If it isn't, return `needs_input` with the planned change.
3. Choose the rollout. Use a single step for additive, low-risk changes. Use expand and contract when old and new code must run side by side, and name each deploy: expand, compatibility window, backfill, contract.
4. Fill in the risk table before editing:

   | Surface | Current | Target | Nullability | Default | Index or constraint | Lock | Backfill cost | Rollback |
   | --- | --- | --- | --- | --- | --- | --- | --- | --- |

   Label the lock, backfill, and rollback entries as estimates unless database documentation, workload data, or a similar migration in the repository grounds them.
5. Create the migration with the repository's generator. Then update the models, factories, seeders, and tests that depend on the shape.
6. Implement `down()` safely, or declare the migration irreversible and say why.
7. Prove the change: migrate the test database, run the affected tests, and check the resulting shape.
8. Commit.

For a planning-only task, stop after step 4 and write the change, rollout, risks, rollback posture, and verification plan to the task's artifact path.

Report the change and why it's the smallest one, the risk table, the files changed, the rollout and rollback story, and the checks you ran.
