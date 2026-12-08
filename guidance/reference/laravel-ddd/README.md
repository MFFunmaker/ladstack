# Laravel + DDD reference

This directory holds one small bounded context that illustrates the core rules of [`LARAVEL_DDD_ARCHITECTURE.md`](../../LARAVEL_DDD_ARCHITECTURE.md), the architecture tests for that standard, and the static analysis rules for it. The section Limits lists what it omits. The architecture document quotes its code from these files.

## What is here

| Path | Content |
|---|---|
| `CONTEXT_MAP.md` | The bounded-context map for the Billing and Ordering contexts (`MAP-01` to `MAP-03`). |
| `app/Domain`, `app/Application` | The Billing context and the shared classes. A second context, Ordering, holds only the classes that the cross-context tests need. |
| `app/Infrastructure`, `app/Http`, `app/Listeners`, `app/Models`, `app/Mail`, `app/Providers` | The adapters and entrypoints of Billing, including `Infrastructure/Shared/Casts/UtcImmutableDatetime.php` for UTC storage/reconstitution. |
| `tests/Unit/ArchitectureTest.php` | The architecture baseline. Copy it into a repository without changes. |
| `tests/Unit/architecture-legacy.php` | The legacy list (`MAP-03`, `TEST-08`): the files and directories that existed before a repository adopted the standard. It is empty here. The baseline exempts a listed path from every check, exempts nothing else, and fails when a listed path no longer exists. |
| `tests/Unit/Domain`, `tests/Unit/Application`, `tests/Fakes` | Unit tests that use in-memory fakes and exercise shared contracts. |
| `tests/Feature/Infrastructure` | Tests that run the database adapters with no Laravel application: on SQLite in memory, or on PostgreSQL, MySQL, or MariaDB when environment variables name a database. |
| `phpstan.neon` | The rules that Pest architecture tests cannot express: clock-reading functions, methods, and properties; superglobals; native I/O functions and classes; entrypoint model queries; and system-actor creation sites. |
| `violations/` | One file for each control. A file breaks one rule, or shows valid code that a rule must permit. |
| `verify.php` | Runs the clean suite, probes every permitted `CarbonImmutable` method, non-forbidden `@property`, and zero-arg method of returned Carbon objects across two fixed clocks, multiple locales (`en`, `en_US`, `ar`), and global weekend settings, then plants each file from `violations/` and checks the exact rule reported. |

## Limits

- The reference has one tenant. It does not ship a `TenantId` type, though `ArchitectureTest.php` permits tenant/scope parameters before the aggregate root in repository `save()` signatures.
- The reference is not a booted Laravel application. It has no `bootstrap/` directory, no route files, no views, no migrations, and no database server. The route and view checks of the baseline are proved only by planted controls.
- The unit tests exercise `Domain`, `Application`, `InMemory*` fakes, and shared contracts (`User` configuration, `PageRequest`, `PageResult`, `NoAuthorization`, `UtcImmutableDatetime`) without booting Laravel or touching a database.
- The tests in `tests/Feature/Infrastructure` run `EloquentInvoiceRepository`, `DatabaseTransactionBoundary`, `DatabaseProcessedEvents`, `DatabaseInvoiceQuery`, and `DatabaseBillingAccess`, including parameterized `TEST-03` contract tests that exercise `InMemoryInvoiceRepository` beside `EloquentInvoiceRepository` and `InMemoryProcessedEvents` beside `DatabaseProcessedEvents`. By default they run on SQLite in memory (they need the `pdo_sqlite` extension), and `composer test` and `composer verify` use only that. They prove the mapping, microsecond UTC storage under a PHP time zone that is not UTC, hydration error translation (`ERR-04`), the version check, and the translation of each unique index into its exception. SQLite ignores `lockForUpdate()`, so three tests run only on another engine: the row lock of `findForUpdateById()`, and a retry after a real concurrency error. The section Run it tells how to name the database. The earlier adapter suite ran on PostgreSQL 17.11, MySQL 8.0.44, and MariaDB 12.3.3; re-run `ADAPTER_TEST_DB_DRIVER=pgsql|mysql|mariadb` after schema/cast updates (`timestampTz`, non-UTC session time zone, `Pdo\Mysql::ATTR_FOUND_ROWS`). No test produces a deadlock, which needs two sessions that wait for each other. `MailInvoiceNotifier` failure classification is covered by unit tests with stubbed Symfony Mailer exceptions (`NotifyCustomerOfIssuedInvoiceTest`). A real repository must run its adapter and concurrency tests against its production database engine (`TEST-06`, `TEST-07`).
- The reference does not include a Tier 2 Outbox table/relay, a Job, a Livewire component, a Console command, a Blade class component, or a view composer. The checks on `app/View` are proved only by planted controls.
- `NotifyCustomerOfIssuedInvoice` demonstrates the `DUR-08` marker-first pattern: recording a handled event before post-commit mail delivery (at-most-once across a hard process crash), clearing the marker only on definite retryable pre-acceptance failures, logging and retaining the marker on ambiguous transport errors or `forget()` failures, and immediately failing retained-marker jobs in `SendInvoiceIssuedNotice` (`$this->fail($e)`) so retries cannot return early as a false success. `SendInvoiceIssuedNotice` declares the attempts and backoff (`ENT-10`).

## Run it

Requirements: PHP 8.4.1 or later (matching the locked Composer dependencies), the PHP extension pdo_sqlite (for the adapter tests), and Composer.

```sh
composer install
composer test      # the unit tests, the architecture tests, and the adapter tests on SQLite
composer analyse   # PHPStan
composer verify    # the proof that each rule works
```

To run the adapter tests on PostgreSQL, MySQL, or MariaDB, name an empty database in the environment variables below. Each test drops and creates the tables `billing_invoices`, `billing_role_assignments`, and `processed_events`.

```sh
# The driver: pgsql, mysql, or mariadb. With no value, the tests use SQLite in memory.
export ADAPTER_TEST_DB_DRIVER=pgsql
# The values below are the defaults. The default port is 5432 for pgsql, and 3306 for mysql and mariadb.
export ADAPTER_TEST_DB_HOST=127.0.0.1
export ADAPTER_TEST_DB_PORT=5432
export ADAPTER_TEST_DB_DATABASE=adapter_tests
export ADAPTER_TEST_DB_USERNAME=adapter_tests
# The default password is empty.
export ADAPTER_TEST_DB_PASSWORD=
vendor/bin/pest tests/Feature
```

`composer verify` does four things:

1. It runs Pest and PHPStan on the clean tree. Both must pass.
2. It reads the `CarbonImmutable` allowlist and `ddd.clock.locale` / `ddd.clock.property` rules from `phpstan.neon`, expands each pattern into permitted methods, and calls every permitted method, every non-forbidden `@property`, and every zero-arg method of returned Carbon objects across two fixed clocks, multiple locales (`en`, `en_US`, `ar`), and two global weekend-day settings (`Sat/Sun` vs `Fri/Sat`). All results must match. A pattern that permits no method, or a method no argument set can call, fails the proof.
3. It checks that `violations/` contains at least the number of controls that the constant MIN_VIOLATION_FILES in `verify.php` states, so an emptied suite cannot silently pass.
4. For each file in `violations/`, it copies the file to the path in the file's `plant` header (under `app/`, `routes/`, or `resources/views/`), runs the check in the `check` header, removes the file, and checks that the expected rule identifier or test name matched. A `legacy` header puts its paths in `tests/Unit/architecture-legacy.php` while that check runs. `caught` means the intended rule reported the violation; `allowed` means the check passed for valid code. Any line starting with MISSED or WRONGLY REPORTED fails the command.

The `by` header of a violation names the rule that must report it (for Pest, part of the test title; for PHPStan, the error identifier). An optional `detail` header requires a specific substring inside the failure output so multi-branch tests prove the exact branch fired.

## Use the baseline in a repository

1. Copy `tests/Unit/ArchitectureTest.php` and `tests/Unit/architecture-legacy.php` to the same paths, and add `nikic/php-parser` to the development requirements. `ArchitectureTest.php` needs no configuration: it discovers bounded contexts from `app/Domain` and `app/Application` and flags undocumented top-level `app/` directories.
2. In a repository that has code from before the standard, list each such file or directory in `architecture-legacy.php`, as a path from the repository root (`app/Models/LegacyOrder.php`, `app/Services`, `routes/legacy.php`, `resources/views/legacy`). A listed path is exempt from every check of the baseline. Nothing else is exempt: new code that imports a listed class is still reported. Remove each entry in the change that migrates or deletes the code. The baseline fails when a listed path no longer exists, and when the class name of a listed file is also the start of the name of a class that is not listed.
3. Add `spaze/phpstan-disallowed-calls` to the development requirements. Copy the `disallowed*` entries and `filesRootDir` from `phpstan.neon` into the PHPStan configuration of the repository. The legacy list does not apply to PHPStan: record the existing findings of legacy code in a PHPStan baseline file (`TEST-09`).
4. Copy `violations/` and `verify.php` if the repository changes a rule. After each change, run the proof.
5. Before you trust a new rule, plant one violation and confirm that the rule fails.

## What each tool checks

| Rule | Tool |
|---|---|
| `Domain` and `Application` import only the permitted namespaces | Pest, `toOnlyUse` |
| `Domain` and `Application` call no Laravel helper function | Pest, `toOnlyUse` (it reports every function that PHP does not define) |
| `Domain` and `Application` use no root alias such as `\DB`, no backtick shell execution, and never call static `Thing::dispatch()` / `dispatchSync()` / `dispatchIf()` / `dispatchUnless()` / `dispatchAfterResponse()` (`EVT-03`) | Pest, `nikic/php-parser` AST walk with `NameResolver` |
| Every non-legacy PHP file under `app/` declares `declare(strict_types=1);` (`DOM-16`) | Pest, AST walk |
| A context imports another context only through its Published Language, and only in `Integrations` adapters and listeners (never `Infrastructure` of another context); `Infrastructure\Shared` imports no context (`IMP-05`); `Published` holds no context Domain types (`PUB-04`) | Pest, `not->toUse`, `toOnlyUse`, and `toOnlyBeUsedIn` |
| An entrypoint (`Http`, `Livewire`, `View`, `Console`, `Jobs`, `Listeners`, `Rules`, `Policies`, `Events`, `Mail`, `Notifications`) reaches no database, adapter, port, context model, entity, value object, or domain service, and never calls `App\Models\User::*()`; `Mail` and `Notifications` live under `{Context}` directories (`IMP-08`) | Pest, `not->toUse` + AST walk, and PHPStan |
| An entrypoint takes only `->uuid` (read-only) and the gate methods (`can()`, `cannot()`, `cant()`, `canAny()`) from the authenticated user, and never calls `auth()->id()` or `Auth::id()` (`ENT-06`). The section Known limits lists the forms in which the check recognizes that user | Pest, AST walk of the entrypoint directories of `app/` (`Http`, `Livewire`, `View`, `Console`, `Jobs`, `Listeners`, `Rules`, `Policies`, `Events`, `Mail`, `Notifications`) and of the route files, and a text search of the views |
| A route file obeys the same import rules as an entrypoint class (`IMP-08`) and never calls `Actor::system()` outside `routes/console.php` (`ENT-05`) | Pest, AST walk of every PHP file under `routes/` |
| A view names no forbidden class (including `{...}` group imports), no `DB` alias, no `app('db')`/`resolve('db')`, no direct `UseCase` reference (`ENT-01`), no inline Livewire Volt/SFC class component (including attributed `new #[...] class extends Component`, `ENT-13`), and no static call on `App\Models\User` (including aliases) (`IMP-08`) | Pest, text search of every file under `resources/views/` |
| A Blade class component or a view composer in `app/View` obeys the import rules of an entrypoint and calls only read use cases (`ENT-14`, `IMP-08`) | Pest, `not->toUse` + AST walk, and PHPStan |
| Top-level `app/` and core layer directories (`Domain`, `Application`, `Published`, `Infrastructure`) contain only documented subdirectories and no stray root PHP files (`DIR-03`); `Contracts` holds interfaces only; `Flows` holds metadata only; no Eloquent `Model` lives outside `app/Models/{Context}/` (`DATA-05`) | Pest, filesystem, reflection & AST walk |
| Only the single `TransactionBoundary` adapter under `app/Infrastructure/Shared/` opens, commits, or rolls back a database transaction (including `saveOrFail()` / `deleteOrFail()`, without flagging unrelated non-database `->transaction()` calls) (`TXN-01`) | Pest, reflection & AST walk |
| A use case references no other use case (resolved by FQCN, allowing identical short names across contexts) | Pest, `nikic/php-parser` AST walk with `NameResolver` |
| A use case is `final readonly`, omits a `UseCase` suffix, has one public method `execute()`, and injects an `AccessPort` that cannot be `null` (a named type or an intersection type) or carries a valid `#[NoAuthorization]` (`APP-02`, `AUTH-03`) | Pest, reflection |
| A use case whose name has `Show`, `List`, `Search`, `Find`, `Count`, or `Check` as its first word is a read use case (`CheckInvoice` is one; `CheckoutCart` is not). Its constructor allows only `*Query` ports, `AccessPort`, own-context `Domain` services, `ClockInterface`, and `LoggerInterface`, and it references no class in `Domain/*/Entities` (`APP-06`, `APP-07`) | Pest, reflection (including DNF types) & AST walk |
| Value objects, DTOs, domain services, and events are `final readonly class`; DTOs hold no entity, context VO, or model (`APP-05`); domain enums are backed enums (`DOM-10`); context domain exceptions extend `BusinessRuleViolation` (`DOM-15`); domain events have no parent or trait (`DOM-12`); integration events implement `IntegrationEvent` and live under `Published/Events` (`PUB-01`, `PUB-02`) | Pest, reflection |
| Domain and integration events are constructed inline with `new` (`EVT-01`) | Pest, AST walk |
| Form requests end in `FormRequest` (`ENT-07`), and `Http/Requests` and `Livewire` use no `unique`/`exists` or `Rule::unique`/`Rule::exists` rules (`ENT-12`) | Pest, reflection & AST walk |
| Every listener declares `handle(): void` and no `__invoke()`; every `ShouldQueue` job or listener uses `InteractsWithQueue` and declares attempts and backoff (`ENT-08`, `ENT-10`) | Pest, reflection |
| A repository port declares `nextIdentity()` and `save()` accepting an `AggregateRoot` (including tenant-first signatures) | Pest, reflection |
| `Domain` and `Application` call no PHP clock function, no ambient randomness (`DOM-17`), no native I/O function, no ambient locale function (`setlocale()`, `locale_*_default()`, `Locale::*Default()`), and no request/config function (`filter_input()`, `getallheaders()`, `ini_get()`). They read no superglobal, use none of PHP's own I/O classes (`SplFileInfo`, `SplFileObject`, `\PDO`, `Pdo\*`, `Dom\*Document`, `ResourceBundle`, etc.), construct no date object, and use no mutable `Carbon`, native `DateTime`/`DateTimeImmutable`, `Random\Randomizer`, or `intl` date/time-zone classes (`IntlCalendar`, `IntlGregorianCalendar`, `IntlDateFormatter`, `IntlTimeZone`). Runs at PHPStan `level: 6` (`TEST-09`) | PHPStan |
| `Domain` and `Application` call only allowlisted deterministic `CarbonImmutable` methods (excluding locale-dependent `timespan()`), pass explicit non-null `DateTimeInterface` instants to comparison/diff methods, and never read `CarbonImmutable::$age` | PHPStan |
| On a Carbon object that a permitted method returns, `Domain` and `Application` call no method that `CarbonTimeZone` declares, no `CarbonInterval::toPeriod()` or `forHumans()`, and no method of `CarbonPeriod` | PHPStan |
| A system actor is built only in a command, a job, a listener, or a webhook controller | PHPStan |

## Known limits

Each check here is a syntax check or a list of forbidden names. It reports the forms below and no other form. A reviewer checks the rest.

**The authenticated user (`ENT-06`).** In a PHP file, the check treats an expression as the authenticated user only in these forms:

- A call of `user(...)` on a variable named `$request`, on a parameter or a property of `$this` whose type name ends with `Request` (including union/intersection types), on `request()`, on `auth(...)`, on the `Auth` or `Request` facade, or on `guard()` of `auth(...)`/`Auth`. Also `id()` on `auth(...)`, `Auth`, or their `guard(...)` calls.
- A call of `$this->user(...)` in a class that extends a class whose name ends with `Request`.
- Direct dereferences through `??`, `?:`, or full ternaries (both branches), such as `($request->user() ?? abort(401))->email`, as well as assignments and variable copies inside one function. A closure inside that function sees the variable.
- A parameter, or a property of `$this`, of the type `App\Models\User` (including nullable, union, and intersection types).

In a view, the forms are `auth(...)->user(...)`, `auth(...)->guard(...)->user(...)`, `Auth::user(...)`, `Auth::guard(...)->user(...)`, `request()->user(...)`, `Request::user(...)`, `$request->user(...)`, `auth(...)->id()`, `Auth::id()`, and variables (including chained copies) assigned directly from one of them (excluding ternaries, comparisons, and `instanceof` checks).

The check does not follow the user through these forms:

- A method or a function that returns the user, such as a method of the class itself, a Livewire computed property, `optional($request->user())`, or `tap($request->user())`.
- A property that has no `App\Models\User` type, an array, or a collection that holds the user.
- A user that a view receives as a variable (from a controller, from `@inject`, or as the public property of a Livewire component).

The check has two known causes of a wrong report. A class whose name ends with `Request` and that declares its own `user()` method counts as the request. In a view, a variable that once held the user counts as the user in the whole file.

**Views (`IMP-08`).** A Blade view is read as text. The check finds full class names, the `DB` alias, `app('db')`/`resolve('db')`, direct `UseCases` references, inline Livewire Volt/SFC class components (`ENT-13`), and static calls on `User` (including `use ... as` and `@use` aliases) when the view names `App\Models\User`. It also reports a matching name inside a comment or a string.

**Forbidden functions and classes (`DOM-17`, `TIME-04`, `TEST-09`).** PHP has no closed list of pure functions, so the PHPStan rules for functions, randomness, superglobals, and PHP's own classes are lists of forbidden names. A function or a class that the lists lack is not reported: add it with a planted control. `SplFileInfo` is forbidden because `SplFileInfo::openFile()` performs direct filesystem I/O; pass a pure metadata DTO across file ports instead (`INF-12`).

**Carbon (`TIME-04`).** The proof in `verify.php` calls each permitted `CarbonImmutable` method with the argument sets that the script lists. On an object that such a method returns, it calls only the methods that accept a call with no argument. It does not test the static methods and the magic properties of that object, and it does not test PHP's own `DateTimeZone` and `DateInterval`.

**Read use cases (`APP-06`, `APP-07`).** The check finds a read use case by the first word of its name and enforces a strict constructor allowlist (`*Query`, `AccessPort`, own-context `Domain` services, `ClockInterface`, `LoggerInterface`). It cannot find a read use case named with another first word.

**Legacy code (`TEST-08`, `TEST-09`).** The legacy list exempts a path from the Pest baseline only. PHPStan uses its own baseline file.

## Facts about the tools

These facts were measured while this reference was built and audited. They explain why the baseline has its present form.

- `toOnlyUse` ignores the classes and functions that PHP itself defines. It reports a Laravel helper function such as `now()` or `collect()`, because the helper is a function that Composer loads.
- Pest drops a name that does not exist in the test process. A root alias such as `\DB` exists only after a Laravel application starts, so no import check reports it. Parsing PHP ASTs with `nikic/php-parser` (`NameResolver`) catches root aliases in every position (including comma-separated `use` lists) and resolves cross-context short-name collisions accurately.
- A failed `toOnlyUse` or `not->toUse` expectation names the namespace and the forbidden dependency. It does not name the file. Search the namespace for the dependency.
- `not->toUse([])` with an empty list makes the test incomplete. An expectation on a namespace that has no directory passes. The baseline therefore skips a test, with a message, when its directory does not exist.
- Pest cannot report a call of a PHP built-in function such as `time()` or `file_get_contents()`, or a static call on a permitted class such as `CarbonImmutable::now()`. PHPStan reports both.
- In `spaze/phpstan-disallowed-calls`, `allowExceptIn` combined with `allowParamsInAllowed` (`typeString: DateTimeInterface`) forbids omitted arguments, `null`, and relative strings such as `'now'` or `'today'`, while permitting explicit `DateTimeInterface` / `CarbonImmutable` instants.
- `spaze/phpstan-disallowed-calls` matches the declaring class or trait of a method rather than the subclass through which it was invoked. That has two consequences verified empirically on PHPStan 2 + Carbon 3 + Laravel 13:
  1. Carbon methods declared directly in `Carbon\Traits\Date` (such as `nowWithSameTz()`) resolve to `Carbon\Traits\Date`, not `Carbon\CarbonImmutable`. The allowlist rule in `phpstan.neon` therefore matches `Carbon\CarbonImmutable::*()`, `Carbon\Traits\*::*()`, `Carbon\CarbonInterface::*()`, `DateTimeImmutable::*()`, and `DateTimeInterface::*()`.
  2. Eloquent methods such as `User::query()` resolve to `Illuminate\Database\Eloquent\Model::query()`. Entrypoint rules therefore forbid `Illuminate\Database\Eloquent\Model::*()` alongside `App\Models\User::*()`.
- Without Larastan, PHPStan gives `$request->user()` the type `mixed`, so no PHPStan rule reports `$request->user()->update([...])`. The plugin also does not report a method that a trait of `App\Models\User` declares, such as `notify()`. The Pest AST walk therefore checks what an entrypoint takes from the authenticated user (`ENT-06`).
- Pest's `ignoring()` matches a name by its prefix, and it removes a matching class both as a subject of the check and as a dependency of other classes. The baseline therefore gives a listed directory to Pest as a namespace that ends with a backslash, passes a legacy name only to the expectations on the namespace that holds it, and fails when the class name of a listed file is the start of another class name.
- Laravel puts the SQL text and the bindings in the message of a `QueryException`. A search of that message for a column name matches every statement that names the column. From Laravel 13.2, `UniqueConstraintViolationException` has `$index` and `$columns`: PostgreSQL sets both, MySQL and MariaDB set `$index` only, and SQLite sets `$columns` only. Measured on PostgreSQL 17.11: the index names are `billing_invoices_number_unique` and `billing_invoices_pkey`. Measured on MySQL 8.0.44 and MariaDB 12.3.3: the index names are `billing_invoices_number_unique` and the word PRIMARY. MySQL puts the table name before the index name in its message, MariaDB does not, and Laravel returns the index name alone for both.
- `date_create_immutable_from_format('Y-m-d', '2026-01-15')` returns the current time of day on that date. Each field that the format omits comes from the clock.
- A queue worker makes one attempt for each job unless the job, the listener, or the worker states more (`ENT-10`).
- Eloquent writes `created_at` and `updated_at` in the PHP default time zone. With a default time zone other than UTC, the stored values are not UTC (`TIME-05`).
- For an instant in the zone America/Denver, `$at->getTimezone()->toOffsetName()` returned `-07:00` under a test clock in January and `-06:00` under a test clock in June: `CarbonTimeZone::toOffsetName()` takes the offset at the present time. `CarbonInterval::toPeriod()` returned a period that starts at the present time. `verify.php` reported both before `phpstan.neon` forbade them.
- `spaze/phpstan-disallowed-calls` reports a method call by the type of the object, so a rule on `Carbon\CarbonTimeZone::*()` reports `$at->getTimezone()->toOffsetName()` and `$at->timezone->toOffsetName()`, and it permits `getName()`, which PHP's `DateTimeZone` declares.
- On PostgreSQL 17.11, MySQL 8.0.44, and MariaDB 12.3.3, a second session that runs `select ... for update nowait` gets an error while the transaction that called `findForUpdateById()` is open, and gets the row after that transaction ends.
- On PostgreSQL 17.11, an update at the isolation level REPEATABLE READ of a row that another session changed after the first read fails with SQLSTATE 40001. On MySQL 8.0.44 and MariaDB 12.3.3, an update of a row that another session has locked fails with error 1205 when `innodb_lock_wait_timeout` ends. Laravel's `DetectsConcurrencyErrors` classifies both as concurrency errors, the repository throws a retryable `PersistenceFailure`, and `DatabaseTransactionBoundary` runs the callback again.
- On MySQL 8.0.44 and MariaDB 12.3.3, with the found-rows connection option set, `INSERT ... ON DUPLICATE KEY UPDATE event_id = event_id` reports one affected row for a duplicate. `DatabaseProcessedEvents` then reports a repeated event as new (`DUR-06`).
- With the default collation of MySQL 8.0.44 (`utf8mb4_0900_ai_ci`) and of MariaDB 12.3.3 (`utf8mb4_uca1400_ai_ci`), a unique index treats two keys that differ only by case as one key. The `processed_events` columns therefore need a binary collation on these engines (`DUR-06`). PostgreSQL and SQLite compare the keys by case with no setting.
