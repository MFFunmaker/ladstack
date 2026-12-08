# Laravel + DDD Companion Tooling

## Purpose

This document describes the optional starter-kit tooling that accompanies [`LARAVEL_DDD_ARCHITECTURE.md`](LARAVEL_DDD_ARCHITECTURE.md) in Laravel repositories that ship `config/ddd.php`, `ddd:make:*` generators, the config-driven architecture test harness, and the `#[Flow]` / `ddd:flows:*` flow-map pipeline.

If the target repository does not provide these commands or files, ignore this document and follow [`LARAVEL_DDD_ARCHITECTURE.md`](LARAVEL_DDD_ARCHITECTURE.md) directly, with the checks in [`reference/laravel-ddd/`](reference/laravel-ddd/README.md).

The architecture document states the rules, each with an ID. This document describes tools. Where a tool and a rule differ, the rule applies; report the difference as a defect in the tool.

## Scaffolding (`ddd:make:*`)

When the target repository provides `ddd:make:*` generator commands (blueprints in `config/ddd.php`, stubs in `stubs/ddd/`), generate DDD building blocks with them (using `--no-interaction` in automated runs) instead of hand-writing boilerplate. They place classes and paired tests where the architecture tests and flow scanners expect them.

| Command | Generates |
|---|---|
| `ddd:make:context {Name}` | Bounded-context skeleton: layer directories, `{Name}ServiceProvider` (registered in `bootstrap/providers.php`), and — on first use — the shared `AggregateRoot`, `TransactionBoundary` port/adapter/binding/test, and companion shared foundation (`SharedServiceProvider`, `ClockInterface`/`EventDispatcherInterface` bridges, `EventIdGenerator`, `ProcessedEvents`, `AccessPort`, `Actor`, `ActorKind`, `NoAuthorization`, and shared exceptions) where absent |
| `ddd:make:value-object {Name} --context=` | Value object in `Domain/{Context}/ValueObjects` |
| `ddd:make:entity {Name} --context=` | Pure-PHP entity in `Domain/{Context}/Entities` (aggregate roots extend `AggregateRoot`; child entities do not) |
| `ddd:make:domain-service {Name} --context=` | Domain service in `Domain/{Context}/Services` |
| `ddd:make:domain-event {Name} --context=` | Domain event in `Domain/{Context}/Events` |
| `ddd:make:repository {Name} --context=` | Repository port in `Domain/{Context}/Repositories`, with the fixed method names (`nextIdentity()`, `findById()`, `findForUpdateById()`, `save()`) |
| `ddd:make:dto {Name} --context=` | DTO in `Application/{Context}/DTOs` |
| `ddd:make:use-case {Name} --context=` | Use case plus its request/result DTOs (`--no-request` only for `#[NoAuthorization]` tenant-independent use cases under `APP-03`/`AUTH-08`, `--no-result`; `--flow= --step= --label=` adds the `#[FlowStep]` annotation) |
| `ddd:make:flow {Name} --context=` | Flow definition carrying the `#[Flow]` narrative in `Application/{Context}/Flows` (`--title=`, `--summary=`, optional `--trigger=`, `--outcome=`; `Flow` suffix enforced) |
| `ddd:make:contract {Name} --context=` | Application port in `Application/{Context}/Contracts` |
| `ddd:make:integration-event {Name} --context=` | Integration event in `Application/{Context}/Published/Events` |
| `ddd:make:eloquent-repository {Name} --context= --implements=` | Eloquent adapter in `Infrastructure/{Context}/Repositories` |
| `ddd:make:listener {Name} --context= --event=` | Reaction listener in `app/Listeners/{Context}` (`ENT-08`) |

Generator conventions:

- Every generator pairs a Pest test stub (`--no-test` to opt out), except the two port generators (interfaces have no testable behavior; the Eloquent adapter's feature/contract test covers the port) and `ddd:make:flow` (pure metadata verified by `tests/Unit/FlowNarrativeArchitectureTest.php`).
- `ddd:make:context` is idempotent and never overwrites the shared `AggregateRoot` or `TransactionBoundary` files, even with `--force`.
- Where a repository does not ship dedicated generators for `Published/Contracts` or `Published/DTOs`, create those files manually following [`LARAVEL_DDD_ARCHITECTURE.md`](LARAVEL_DDD_ARCHITECTURE.md).

## Config-Driven Architecture Test Harness (`config/ddd.php`)

The harness must enforce every rule that the architecture document tags `arch`, as the reference tests do (`TEST-08`). Those rules include the directory allowlist (`DIR-03`), `declare(strict_types=1)` (`DOM-16`), the allowlists `IMP-01` to `IMP-04`, the Published Language allowlist (`PUB-04`), the denylists `IMP-05` to `IMP-08` (including `Infrastructure\Shared`, `app/`, route files, and Blade views), the limit on what an entrypoint takes from the authenticated user (`ENT-06`, for the same files), the use-case rules `APP-02`, `APP-06`, `APP-07`, `APP-10`, and `AUTH-03`, transaction ownership (`TXN-01`), inline event construction (`EVT-01`), the entrypoint/form rules (`ENT-07`, `ENT-10`, `ENT-12`, `ENT-13`, `ENT-14`), the class shapes of `DOM-09` to `DOM-12`, `DOM-15`, `APP-05`, `PUB-01`, and `PUB-02`, and the placement rule `DATA-05`. Where the harness enforces less, add the missing reference tests. The PHPStan rules of `TEST-09` are separate from the harness.

When the repository includes the companion architecture test suite, [`LARAVEL_DDD_ARCHITECTURE.md`](LARAVEL_DDD_ARCHITECTURE.md) and the repository's `LARAVEL_DDD_OVERRIDES.md` remain the architectural authority. `config/ddd.php` is the machine-readable mirror that Pest reads for generator blueprints and harness settings — record any rule adjustment in `LARAVEL_DDD_OVERRIDES.md` first, then mirror it in `config/ddd.php` (never relax rules silently in `config/ddd.php` or the test files alone). Pre-existing brownfield files belong in the shrinking `tests/Unit/architecture-legacy.php` list (`MAP-03`, `TEST-08`). Repositories either copy the single self-contained baseline file from [`reference/laravel-ddd/tests/Unit/ArchitectureTest.php`](reference/laravel-ddd/README.md) directly, or split the equivalent checks across the config-driven companion suite below:

- `tests/Unit/ArchitectureTest.php`: enforces `architecture.forbidden_imports` and `architecture.forbidden_functions` (ambient helpers such as `now()`, `today()`, `auth()`, `config()`, `collect()`, `app()`, `resolve()`, `event()`, `dispatch()`) across `Domain` and `Application`, plus cross-context isolation.
- `tests/Unit/DddStubConformanceTest.php`: holds the generator stub templates in `stubs/ddd/` to the same matrix.
- `tests/Unit/EntrypointArchitectureTest.php`: enforces `architecture.entrypoints`, barring `Http`, `Livewire`, `View`, `Console`, `Listeners`, `Jobs`, `Rules`, `Policies`, `Events`, `Mail`, `Notifications`, `routes/`, and `resources/views/` from the database layer, the `DB` facade, `Infrastructure`, `Repositories`, `Contracts`, `Published/Contracts`, every `Domain` namespace that `ENT-03` does not permit, and every Eloquent model except `App\Models\User`.
- `tests/Unit/TransactionBoundaryArchitectureTest.php`: ensures only the `TransactionBoundary` adapter opens a database transaction.
- `tests/Unit/LivewireComponentPlacementTest.php`: keeps Livewire components as PHP classes in `app/Livewire` so PHPStan and the arch suite can inspect them.
- `tests/Unit/ContextMapTest.php`: holds `CONTEXT_MAP.md` at the repository root consistent with the `app/` bounded-context tree.

## Flow Narrative Annotations (`#[Flow]` and `#[FlowStep]`)

In repositories using the code-derived flow map (`app/Application/Shared/Flows`), application flows are declared directly in PHP attributes rather than separate diagrams:

- **Shared vocabulary (`app/Application/Shared/Flows`):** `#[Flow]` (flow identity and summary), `#[FlowStep]` (ordered membership), and the `Transport` enum (edge styling: internal, https, event, queue).
- **Flow definitions (`Application/{Context}/Flows/`):** Carry `#[Flow]` as the single code home for flow-level narrative (sidebar title and summary). Scaffold with `ddd:make:flow {Name} --context= --title= --summary=`; omitted narrative options render as placeholder markers that the architecture suite rejects until authored.
- **Optional boundaries:** `#[Flow]` accepts optional `trigger` (what starts the flow) and `outcome` (what it guarantees when done), rendered as "Starts when ..." / "Done when ..." lines. When passed they must be authored; when omitted `ddd:make:flow` leaves the arguments out cleanly.
- **Step annotations:** Every Application use case declares its place in at least one flow via repeatable `#[FlowStep(flow: SomeFlow::class, order: n, label: '...')]`. Always reference the flow definition class via `::class`, never a string slug, so typos fail at reflection time.
- **Authored narrative:** Attribute constructors reject blank text and placeholder markers (TODO / FIXME / CHANGEME) so scaffolding cannot masquerade as documentation. Put long-form step prose in the class docblock next to the attribute; attribute arguments carry only validated identity fields and short labels.
- **Enforcement:** `tests/Unit/FlowNarrativeArchitectureTest.php` verifies attribute presence on use cases, valid flow references, unique step ordering per flow, and unique flow names.

## Flow Map Export, Viewer, and Pull-Request Diff

### Exporting (`ddd:flows:export`)

- `php artisan ddd:flows:export` derives the committed flow map at `resources/flows/flows.json`:
  - flows and steps from `#[Flow]` / `#[FlowStep]` attributes (including docblock prose),
  - constructor-injection edges (Reflection),
  - port-to-adapter binding edges (service-provider scan of `::class` bindings, covering both `public array $bindings = [...]` and `->bind()` / `->singleton()` calls),
  - event-to-listener edges (listener `handle()` parameter types),
  - event-recording and event-dispatch edges (php-parser scan of aggregate root methods and use-case / entrypoint bodies, including aggregate root classes reached from use cases even though aggregates are not constructor-injected),
  - route-to-handler edges for class-handled routes whose constructor closure reaches the graph.
- Output is fully sorted and byte-stable. Commit both `resources/flows/flows.json` and `resources/flows/index.html`, never hand-edit them, and guard freshness in CI with `php artisan ddd:flows:export --check`.

### Scanner Visibility Rules

To ensure the static scanner captures every edge cleanly:

- **In aggregate roots (`Domain/{Context}/Entities`):** Always record domain events inline with `new` — both in instance methods (`$this->record(new SomethingHappened(...))`) and in static creation factories (`$invoice->record(new SomethingHappened(...))`). Never build the event in a variable first. The scanner must traverse aggregate roots reached from use cases and recognize `->record(new ...)` calls so domain-event edges stay connected in `flows.json`.
- **In Application use cases:** Emit integration events inline with `new` — post-commit through `Psr\EventDispatcher\EventDispatcherInterface` (`$this->events->dispatch(new SomethingHappened(...))`) for Tier 1, or inside `TransactionBoundary` through `Outbox` (`$this->outbox->record(new SomethingHappened(...))`) for Tier 2 durable delivery. Release recorded domain events with the loop in [`LARAVEL_DDD_ARCHITECTURE.md`](LARAVEL_DDD_ARCHITECTURE.md); the event class of each one is visible at its `record()` call, not at the loop. Never call `event()` or `Thing::dispatch()` inside `Domain` or `Application`.
- **In entrypoints (`Jobs`, `Http`, `Console`) and Infrastructure (plus broadcast events in projection `Listeners`):** When dispatching permitted jobs (`ENT-09`) or broadcast/framework events (`ENT-08` — note that listeners **never** dispatch jobs; only projection listeners dispatch one broadcast event), keep instantiations inline (`dispatch(new Thing(...))`, `Thing::dispatch(...)`, or `event(new Thing(...))` — recognized call names live in `config('ddd.flows.dispatch_methods')`) rather than passing through a variable.
- **Routes and bindings:** Register mapped routes against class handlers (`Handler::class`), not view names or closures, and bind ports in service providers as `Interface::class => Adapter::class` pairs (either in `public array $bindings = [...]` or via `->bind()` / `->singleton()`). When Tier 2 outbox serialization is enabled, register each context's integration-event codec in `{Context}ServiceProvider` so `Infrastructure/Shared/Outbox` imports only `IntegrationEvent` (`DUR-04`).

### Viewer (`resources/flows/index.html`)

- Rendered from `stubs/ddd/flow-viewer.html.stub` with the map embedded as an inline JSON island — zero server, build step, external dependency, or network request (opens directly via `file://`).
- Graph nodes surface derived semantics with vendored inline Lucide iconography (never emojis, never external assets): `kind` (PHP `interface` drawn dashed — note this covers both architectural ports and event marker interfaces such as `IntegrationEvent`, `enum`, and `class`), `transactional` (constructor-injects `TransactionBoundary`), and `queued` (listener implements `ShouldQueue`).
- Every graph node exports its class docblock as `prose` for the clickable inspector (identity, semantics, prose, and clickable "uses" / "used by" edges). Write clear, concise class docblocks on ports, adapters, and events accordingly.
- Each step exports its paired-test linkage by inverting the generator blueprint conventions in `config/ddd.php`, showing a badge when the test exists and a quiet "no test found" marker otherwise.
- Deep-linkable via URL hash (`#<flow-name>`, `#<flow-name>/<step-order>`, `#node/<encoded-id>`), e.g. `resources/flows/index.html#billing-invoice/2`.

### Structural Diff (`ddd:flows:diff`)

- `php artisan ddd:flows:diff {baseline} [--json=] [--html=]` compares the current tree against an older `flows.json` (such as the base branch's copy) and reports flows, steps, nodes, and edges added, removed, or changed.
- Identity is stable (flows by flow identity, steps by `(flow, use-case class)` so a use case participating in multiple flows never collides, and nodes by id), so a relabel, transport change, or reorder reports as one change rather than an add+remove pair.
- `--html` renders a self-contained union-graph diff viewer (added green, removed red, changed amber, unchanged dimmed) from `stubs/ddd/flow-diff.html.stub`.
- Diff output is per-comparison: never commit it, keep it outside `--check`, and upload it as a `flow-diff` CI artifact on pull requests.
