# Lenses

Read each lens the task names, plus any whose trigger matches the files or concerns the task touches.

| Lens | Applies when | Paths | Pairs with |
| --- | --- | --- | --- |
| [`ARCHITECTURE`](ARCHITECTURE.md) | Code in the domain, application, or infrastructure layers, ports and contracts, or anything that crosses a bounded context. | `app/Domain/**`, `app/Application/**`, `app/Infrastructure/**`, `app/Providers/**`, `app/Models/**`, `app/Http/**`, `app/Livewire/**`, `app/View/**`, `app/Console/**`, `app/Jobs/**`, `app/Listeners/**`, `app/Rules/**`, `app/Policies/**`, `app/Events/**`, `routes/**`, `resources/views/**`, `LARAVEL_DDD_OVERRIDES.md` | `AUDIT`, `REVIEW_AND_FIX`, `FEATURE_IMPLEMENTATION` |
| [`DDD`](DDD.md) | Building or changing bounded contexts, aggregates, use cases, flows, or listeners in a DDD Laravel codebase. | `app/Domain/**`, `app/Application/**`, `app/Infrastructure/**`, `app/Providers/**`, `app/Models/**`, `app/Http/**`, `app/Livewire/**`, `app/View/**`, `app/Console/**`, `app/Jobs/**`, `app/Listeners/**`, `app/Rules/**`, `resources/flows/**`, `CONTEXT_MAP.md`, `LARAVEL_DDD_OVERRIDES.md` | `FEATURE_IMPLEMENTATION`, `SPEC_TO_PUNCHLIST`, `MIGRATION_SCHEMA_CHANGE` |
| [`DEPENDENCIES`](DEPENDENCIES.md) | Adding, upgrading, or removing a Composer or npm package. | `composer.json`, `composer.lock`, `package.json`, `package-lock.json` | `FEATURE_IMPLEMENTATION`, `FEATURE_HARDENING` |
| [`EXECUTION_PATH`](EXECUTION_PATH.md) | Multi-step workflows, error handling, transactions, or any code where ordering and failure paths matter. |  | `AUDIT`, `REVIEW_AND_FIX`, `BUG_FIX` |
| [`INTERFACE_USABILITY`](INTERFACE_USABILITY.md) | Pages, components, forms, and flows that a person uses. | `resources/views/**`, `app/Livewire/**`, `resources/js/**`, `resources/css/**` | `FEATURE_IMPLEMENTATION`, `FEATURE_HARDENING`, `REVIEW_AND_FIX` |
| [`NAMING`](NAMING.md) | Naming or renaming classes, methods, routes, tables, or domain terms, or auditing terminology. |  | `AUDIT`, `SPEC_WRITING`, `FEATURE_IMPLEMENTATION` |
| [`PERFORMANCE`](PERFORMANCE.md) | Hot paths, list pages, queries, loops over data, file or image processing, queues, caching, or logging on error paths. | `app/Livewire/**`, `app/Infrastructure/**`, `app/Jobs/**` | `AUDIT`, `FEATURE_HARDENING` |
| [`RESOURCE_LIFECYCLE`](RESOURCE_LIFECYCLE.md) | Files, uploads, streams, locks, connections, queued work, or state that two requests or workers can touch at once. | `app/Jobs/**`, `app/Infrastructure/**`, `config/queue.php`, `config/filesystems.php` | `AUDIT`, `FEATURE_HARDENING` |
| [`SCHEMA_MIGRATION`](SCHEMA_MIGRATION.md) | Adding or changing migrations, columns, indexes, constraints, or backfills. | `database/migrations/**`, `app/Models/**`, `database/factories/**`, `database/seeders/**` | `MIGRATION_SCHEMA_CHANGE`, `FEATURE_IMPLEMENTATION`, `SPEC_TO_PUNCHLIST` |
| [`SECURITY`](SECURITY.md) | Authentication, authorization, user input, uploads and file paths, secrets, personal data, rate limits, seeded accounts, or security settings that vary by environment. | `app/Application/**`, `app/Http/**`, `app/Livewire/**`, `app/Policies/**`, `routes/**`, `config/auth.php`, `config/session.php`, `database/seeders/**` | `AUDIT`, `FEATURE_HARDENING`, `REVIEW_AND_FIX` |
| [`TEST_PROOF`](TEST_PROOF.md) | Writing, reviewing, or relying on tests, CI, or any check as proof. | `tests/**`, `phpunit.xml`, `.github/workflows/**` | `AUDIT`, `REVIEW_AND_FIX`, `FEATURE_HARDENING`, `BUG_FIX` |

Generated from each lens's frontmatter by `scripts/check-guidance.mjs --write`. Edit the lens files, not this table.
