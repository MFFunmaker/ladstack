# Sieves

A sieve is one question about one class of defect. Read each sieve the task names. Read "my app" as the task's scope: the spec, the branch's changes, or the audited surface.

- **Discover** lists every instance in scope, the sound ones included.
- **Prove** shows that an instance is a defect, in the way the sieve's proof type requires:
  - `test`: a failing test that reaches the defect through an entry point, not through a state that only a factory can build.
  - `seam`: a failing test that needs fault injection or control over the order of execution. Where the task can't add the seam, give the traced sequence of events.
  - `mutation`: a planted defect that the checks don't detect. Remove it afterward.
  - `argument`: cited code and reasoning, for a person to decide.
- **Repair** says where the fix belongs. The proof becomes the fix's regression test.

Report a sieve's findings under its lens. Planning gives an audit task one sieve, and a closing review up to three whose triggers match what the punch list builds.

| Sieve | Applies when | Proof | Scopes | Lens |
| --- | --- | --- | --- | --- |
| [`CASE_TABLE`](CASE_TABLE.md) | A fix or a change to a condition or a rule whose result depends on two or more inputs, each with a known set of values. | `test` | `diff`, `app` | `EXECUTION_PATH` |
| [`CHANGE_AMPLIFICATION`](CHANGE_AMPLIFICATION.md) | A design review of coupling across contexts and layers. | `argument` | `app` | `ARCHITECTURE` |
| [`CLOCK_READS`](CLOCK_READS.md) | Deadlines, schedules, expiry, time zones, and date ranges. | `test` | `spec`, `diff`, `app` | `EXECUTION_PATH` |
| [`CONFLICTING_TRUTH`](CONFLICTING_TRUTH.md) | The same information stored, cached, or computed in more than one place. | `test` | `diff`, `app` | `ARCHITECTURE` |
| [`DUPLICATED_DECISIONS`](DUPLICATED_DECISIONS.md) | A business decision that more than one class, query, or template makes. | `argument` | `diff`, `app` | `DDD` |
| [`ENVIRONMENT_BEHAVIOR`](ENVIRONMENT_BEHAVIOR.md) | Code and configuration that branch on the environment, a debug flag, or a missing setting. | `test` | `diff`, `app` | `SECURITY` |
| [`ESCAPED_SIDE_EFFECTS`](ESCAPED_SIDE_EFFECTS.md) | Jobs, mail, events, notifications, and HTTP calls started inside a database transaction. | `test` | `diff`, `app` | `EXECUTION_PATH` |
| [`EXTERNAL_ASSUMPTIONS`](EXTERNAL_ASSUMPTIONS.md) | Calls to external APIs, received webhooks, and imported files. | `test` | `spec`, `diff`, `app` | `EXECUTION_PATH` |
| [`HOLLOW_TESTS`](HOLLOW_TESTS.md) | Tests that a task relies on as proof. | `mutation` | `diff`, `app` | `TEST_PROOF` |
| [`IMPLICIT_ENUMS`](IMPLICIT_ENUMS.md) | Strings or integers that hold one of a fixed set of values. | `test` | `diff`, `app` | `DDD` |
| [`IMPLICIT_INVARIANTS`](IMPLICIT_INVARIANTS.md) | Rules that must always hold for an aggregate, a record, or a relation between records. | `test` | `spec`, `diff`, `app` | `DDD` |
| [`IMPLICIT_PROTOCOLS`](IMPLICIT_PROTOCOLS.md) | Components that must be called in a fixed order or in a fixed state. | `test` | `diff`, `app` | `ARCHITECTURE` |
| [`IMPLICIT_STATE_MACHINES`](IMPLICIT_STATE_MACHINES.md) | Records with a status, flags, or nullable timestamps that change over a lifecycle. | `test` | `spec`, `diff`, `app` | `DDD` |
| [`IMPLICIT_TRANSACTIONS`](IMPLICIT_TRANSACTIONS.md) | Operations that write more than once, or that write and then call, dispatch, or send. | `seam` | `spec`, `diff`, `app` | `EXECUTION_PATH` |
| [`IMPOSSIBLE_STATES`](IMPOSSIBLE_STATES.md) | Tables, models, and value objects whose fields can combine into a state the domain forbids. | `test` | `diff`, `app` | `DDD` |
| [`INCONSISTENT_RULES`](INCONSISTENT_RULES.md) | A rule that more than one entry point applies: a page, an API route, a command, a job, or an import. | `test` | `diff`, `app` | `DDD` |
| [`LOST_UPDATES`](LOST_UPDATES.md) | Forms, counters, and jobs that read a value, compute, and write it back. | `seam` | `diff`, `app` | `EXECUTION_PATH` |
| [`MEANINGFUL_NULLS`](MEANINGFUL_NULLS.md) | Nullable columns and optional fields. | `test` | `diff`, `app` | `SCHEMA_MIGRATION` |
| [`MISSING_SPECIFICATIONS`](MISSING_SPECIFICATIONS.md) | A review of which important behaviors have a test that states them. | `argument` | `app` | `TEST_PROOF` |
| [`PARTIAL_SUCCESS`](PARTIAL_SUCCESS.md) | Operations that report success after more than one write or side effect. | `test` | `diff`, `app` | `EXECUTION_PATH` |
| [`REQUEST_LIFETIME`](REQUEST_LIFETIME.md) | Static properties, singletons, and memoized values under Octane or in queue workers. | `test` | `diff`, `app` | `RESOURCE_LIFECYCLE` |
| [`RETRY_SAFETY`](RETRY_SAFETY.md) | Jobs, listeners, webhooks, commands, and form submissions that can run twice. | `test` | `spec`, `diff`, `app` | `RESOURCE_LIFECYCLE` |
| [`SIBLING_PATHS`](SIBLING_PATHS.md) | A fix made in one path when other callers, entry points, or variants have the same shape. | `test` | `diff`, `app` | `EXECUTION_PATH` |
| [`STALE_DERIVED_DATA`](STALE_DERIVED_DATA.md) | Caches, counters, totals, denormalized columns, search indexes, and exported files. | `test` | `spec`, `diff`, `app` | `RESOURCE_LIFECYCLE` |
| [`STUCK_WORKFLOWS`](STUCK_WORKFLOWS.md) | Workflows with pending, processing, or waiting states. | `argument` | `spec`, `diff`, `app` | `EXECUTION_PATH` |
| [`TEMPORAL_COUPLING`](TEMPORAL_COUPLING.md) | Jobs, listeners, scheduled commands, and requests that can run at the same time or in a different order. | `seam` | `spec`, `diff`, `app` | `RESOURCE_LIFECYCLE` |
| [`TRUST_BOUNDARIES`](TRUST_BOUNDARIES.md) | Data or identity that crosses from a user, a request, a job payload, or an external system into code that acts on it. | `test` | `spec`, `diff`, `app` | `SECURITY` |
| [`UNBOUNDED_WAITS`](UNBOUNDED_WAITS.md) | Locks, pending states, queued jobs, and external calls. | `argument` | `diff`, `app` | `RESOURCE_LIFECYCLE` |
| [`UNCHECKED_CODE`](UNCHECKED_CODE.md) | Code that static analysis, the architecture tests, or the suite might not reach. | `mutation` | `app` | `TEST_PROOF` |
| [`UNSCOPED_QUERIES`](UNSCOPED_QUERIES.md) | Queries on records that belong to a user, a team, or a tenant. | `test` | `diff`, `app` | `SECURITY` |
| [`UNVERIFIED_CONTRACTS`](UNVERIFIED_CONTRACTS.md) | Functions, ports, and DTOs that assume a shape, a range, or a state of their input or output. | `test` | `diff`, `app` | `ARCHITECTURE` |

Generated from each sieve's frontmatter by `scripts/check-guidance.mjs --write`. Edit the sieve files, not this table.
