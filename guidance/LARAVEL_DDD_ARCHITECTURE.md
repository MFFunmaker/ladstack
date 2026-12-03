# Laravel + DDD Architecture

## Purpose

This document defines LAD Stack's opinionated standard for applying Domain-Driven Design (DDD) in a Laravel codebase without fighting Laravel conventions.

Primary goals:

- keep business logic explicit and testable,
- keep boundaries clear between domain rules and framework/infrastructure code,
- scale by bounded context, not by monolithic service classes.

## Lineage and Stance

The architecture is deliberately opinionated. Its sources, in order of authority:

- Eric Evans, *Domain-Driven Design* — the strategic patterns: bounded contexts, aggregates, ubiquitous language, domain events.
- Vaughn Vernon, *Implementing Domain-Driven Design* — the pragmatic, implementation-first reading we follow where Evans is abstract: small aggregates, domain events for cross-aggregate consistency, application services as thin orchestrators.
- Robert C. Martin, *Clean Architecture* — the Dependency Rule. Our layers map directly onto his rings: `Domain` = Entities, `Application` = Use Cases (interactors), `Infrastructure` and entrypoints = Interface Adapters / Frameworks & Drivers. Source-code dependencies point inward only; the Forbidden Import Matrix below is the Dependency Rule made mechanical.

Stance on Laravel: rigidity applies to **dependency direction**, not to tool choice. Where Laravel offers a high-leverage feature, we wrap it at the boundary (a port, an adapter, a listener) rather than ban it from the codebase. The Laravel Feature Reconciliation Map below is the definitive ruling per feature — cold adherence that forces developers to hand-roll what Laravel already does well is itself an architecture failure.

## Core Approach

We use a layered, context-first architecture:

- `Domain`: business rules and core model semantics,
- `Application`: use-case orchestration and input/output contracts,
- `Infrastructure`: concrete adapters (Eloquent, cache, APIs, queues, etc.),
- Laravel entrypoints remain where Laravel expects them (`Http`, `Livewire`, `Console`, `Providers`).

## Directory Structure

```text
app/
├── Domain/
│   └── {Context}/
│       ├── Entities/
│       ├── ValueObjects/
│       ├── Services/
│       ├── Events/              # domain events: business facts inside the context
│       └── Repositories/        # interfaces/ports when domain-owned
├── Application/
│   └── {Context}/
│       ├── UseCases/
│       ├── DTOs/
│       ├── Events/              # integration events: the context's published contract
│       └── Contracts/           # application-owned ports (often read/query)
├── Infrastructure/
│   └── {Context}/
│       ├── Repositories/        # Eloquent/DB-backed implementations
│       ├── Caching/
│       └── Integrations/
├── Http/
├── Livewire/
├── Console/
├── Jobs/                        # queue adapters: deserialize, call a use case
├── Listeners/                   # event adapters: react to an event, call a use case or dispatch a job
├── Models/                      # Eloquent models — conceptually Infrastructure (see Pragmatism Rules)
└── Providers/
```

`{Context}` uses real domain names (for example `Billing`, `Ordering`, `NotificationDelivery`, `UserContact`), not generic labels.

## Layer Responsibilities

### Domain

- No framework assumptions.
- Owns business invariants and policy semantics.
- Time Handling: Do not use `now()` or `Carbon::now()` to resolve the current time inside the domain. Pass the current time (e.g., as a `CarbonImmutable` instance) into methods that need it, or inject a `Psr\Clock\ClockInterface`. Using `Carbon` for explicit date math and timezone conversions is fully allowed, provided it doesn't implicitly rely on the global system clock. When using `ClockInterface`, it is safe and encouraged to wrap the returned `DateTimeImmutable` in a `CarbonImmutable` instance (`CarbonImmutable::instance($clock->now())`) to regain Carbon's robust API without compromising testability.
- Typical building blocks:
  - `Entities`: identity + lifecycle behavior. MUST be pure PHP objects (no `extends Model`).
  - Entities must not use Dependency Injection or resolve from the container; pass required services as method arguments.
  - `ValueObjects`: immutable value semantics,
  - `Services`: domain logic that does not naturally belong to one entity,
  - `Events`: domain facts inside the same bounded context — plain PHP objects (Laravel's dispatcher accepts plain objects, so no `Dispatchable` trait is needed),
  - `Repositories` (interfaces): domain-owned persistence ports.

### Application

- Owns use-case orchestration.
- `UseCases` are business verbs (for example `PlaceOrder`, `IssueInvoice`, `SendPaymentReminder`).
- Accept request DTOs, call domain behavior, use repository ports, return result DTOs.
- No HTTP/Livewire/UI concerns.

### Infrastructure

- Implements ports using Laravel/Eloquent/cache/external APIs.
- Handles serialization, persistence, and integration details.
- May use framework facades and adapters.

### Presentation / Entrypoints

- `Livewire`, controllers, jobs, and commands are adapters.
- They map incoming request/UI state to application DTOs and call use cases.
- They do not implement business rules directly.

## Contracts and Repository Placement

Use this rule of thumb:

- Domain aggregate persistence interfaces -> `Domain/{Context}/Repositories`.
- Read-model/query/search interfaces -> `Application/{Context}/Contracts`.
- Concrete implementations -> `Infrastructure/{Context}/...`.

## Contract Design Rules (Critical)

Treat these as mandatory, not suggestions:

- Contracts in `Domain` and `Application` must use framework-agnostic signatures.
- Do not expose framework types in Domain/Application public APIs (for example `Illuminate\\Support\\Collection`, `Illuminate\\Http\\Request`, `App\\Models\\*`, `UploadedFile`, `Eloquent` builders).
- Use native PHP types (`array`, `iterable`, scalar/value objects) or explicit DTOs in signatures.
- Contracts define stable behavior only. Do not encode temporary implementation notes in interfaces (for example "stub returns false").
- Time-based contract methods should prefer explicit cutoff instants over relative windows. Prefer `...OlderThan(CarbonImmutable $cutoff)` over `...($daysOld)` so "now" is resolved in a use case/adapter, not hidden in infrastructure.
- Keep one concern per port. Do not mix foreign context concerns into another context's repository contract.

Example (bad -> good):

```php
// Bad: framework type in Application contract + implicit "now" in implementation
interface AccountLifecycleRepository
{
    public function findPurgableUserIds(int $gracePeriodDays): Collection;
}

// Good: framework-agnostic and deterministic
interface AccountLifecycleRepository
{
    /** @return iterable<int> */
    public function findPurgableUserIdsOlderThan(CarbonImmutable $cutoff): iterable;
}
```

## UseCases Convention

Each use case should:

- represent one intentional action,
- be named as a verb phrase,
- be small and deterministic,
- accept a typed request DTO,
- return a typed result DTO or value object,
- delegate rule logic to domain objects/services.

## Laravel Pragmatism Rules

- Keep `app/Http`, `app/Livewire`, `app/Console`, `app/Providers` in default Laravel locations.
- Do not move framework entrypoints under `Infrastructure/Http` or similar.
- Eloquent models stay in `app/Models` — factories, `make:model`, policy discovery, and starter-kit code all assume it. Models are *conceptually* Infrastructure; the Forbidden Import Matrix already enforces the boundary that matters, so relocating them under `app/Infrastructure` buys nothing.
- Bind interfaces to infrastructure implementations in service providers.
- Adopt this structure incrementally for new contexts; avoid large refactors without product value.

## Scaffolding

When the target repository provides `ddd:make:*` generator commands (blueprints in `config/ddd.php`, stubs in `stubs/ddd/`), generate DDD building blocks with them instead of hand-writing boilerplate. In repositories without those generators, create files manually following the same directory structure, namespaces, and conventions below.

| Command | Generates |
|---|---|
| `ddd:make:context {Name}` | Bounded-context skeleton: layer directories, `{Name}ServiceProvider` (registered in `bootstrap/providers.php`), and — on first use — the shared `TransactionBoundary` port, adapter, binding, and feature test |
| `ddd:make:value-object {Name} --context=` | Value object in `Domain/{Context}/ValueObjects` |
| `ddd:make:entity {Name} --context=` | Pure-PHP entity in `Domain/{Context}/Entities` |
| `ddd:make:domain-service {Name} --context=` | Domain service in `Domain/{Context}/Services` |
| `ddd:make:domain-event {Name} --context=` | Domain event in `Domain/{Context}/Events` |
| `ddd:make:repository {Name} --context=` | Domain persistence port in `Domain/{Context}/Repositories` |
| `ddd:make:dto {Name} --context=` | DTO in `Application/{Context}/DTOs` |
| `ddd:make:use-case {Name} --context=` | Use case plus its request/result DTOs (`--no-request`, `--no-result`; `--flow= --step= --label=` adds the `#[FlowStep]` annotation) |
| `ddd:make:flow {Name} --context=` | Flow definition carrying the `#[Flow]` narrative in `Application/{Context}/Flows` (`--title=`, `--summary=`; `Flow` suffix enforced) |
| `ddd:make:contract {Name} --context=` | Application port in `Application/{Context}/Contracts` |
| `ddd:make:integration-event {Name} --context=` | Integration event in `Application/{Context}/Events` |
| `ddd:make:eloquent-repository {Name} --context= --implements=` | Eloquent adapter in `Infrastructure/{Context}/Repositories` |
| `ddd:make:listener {Name} --context= --event=` | Event adapter in `app/Listeners/{Context}` |

Every generator pairs a Pest test stub (`--no-test` to opt out). The two port generators emit no test — interfaces have no testable behavior; the Eloquent adapter's feature test doubles as the contract test. `ddd:make:flow` also emits no test — flow definitions are pure metadata, held by `tests/Unit/FlowNarrativeArchitectureTest.php`. `ddd:make:context` is idempotent and never overwrites the shared `TransactionBoundary` files, even with `--force`.

When the repository includes the companion architecture test suite, the operative, machine-readable Forbidden Import Matrix lives in `config/ddd.php` (`architecture.forbidden_imports`) and is enforced by `tests/Unit/ArchitectureTest.php`; this document remains the rationale. Change the matrix in config, not by editing the test. The same test enforces `architecture.forbidden_functions`, which bars the ambient helpers `now()`, `today()`, `auth()`, `config()`, and `collect()` from Domain and Application code. `tests/Unit/DddStubConformanceTest.php` holds the stub templates to the same matrix.

Where present, the entrypoint rules live beside the matrix in `architecture.entrypoints`. `tests/Unit/EntrypointArchitectureTest.php` bars `Http`, `Livewire`, `Console`, `Listeners`, and `Jobs` from the database layer, the `DB` facade, `Infrastructure`, and every Eloquent model except `User`, so state changes go through a use case. `tests/Unit/TransactionBoundaryArchitectureTest.php` lets only the `TransactionBoundary` adapter open a transaction. `tests/Unit/LivewireComponentPlacementTest.php` keeps Livewire components as classes in `app/Livewire`, where PHPStan and these tests can see them. In repositories without these starter tests, enforce the same matrix with Pest `arch()` tests as shown under Testing Strategy.

`CONTEXT_MAP.md` at a target repository's root is the live registry of bounded contexts: status, aggregates, published integration events, consumed ports, and the next dependency-ordered slice. Where present, it is held consistent with the `app/` tree by `tests/Unit/ContextMapTest.php` — read it before planning context work, and update it in the same change that alters a context.

## Operational Guardrails

### Dependency Direction (hard boundaries)

- Non-negotiable rule: if a change requires violating these boundaries, stop and introduce a port/DTO/adapter instead.
- `Domain` may depend only on domain code (same context) and shared primitives.
- `Application` may depend on `Domain` and application contracts/DTOs.
- `Infrastructure` may depend on `Domain`/`Application` contracts and framework code.
- Entrypoints (`Http`, `Livewire`, `Console`, jobs, commands) call `Application` use cases.
- Forbidden: `Domain -> Infrastructure/Laravel`, `Application -> Http/Livewire`, and direct cross-context concrete coupling.
- Domain/Application code must not import concrete classes from another bounded context.
- Eloquent models belong to the `Infrastructure` layer conceptually (they physically remain in `app/Models` — see Laravel Pragmatism Rules). Domain repositories must return pure Domain entities, requiring a mapping step in the Infrastructure layer. This ensures the Domain remains framework-agnostic.
- The entity-mapping tax is mandatory only where invariants live: aggregate **write** paths. Read-model/query ports in `Application/{Context}/Contracts` may return DTOs or arrays hydrated directly from the query builder, skipping the entity round-trip — pay the mapping cost where business rules are enforced, not on every list screen.

### Forbidden Import Matrix (Explicit)

The following imports must fail code review unless explicitly approved for a migration bridge:

- Any file under `app/Domain/**` must not import:
  - `Illuminate\\*`
  - `Livewire\\*`
  - `App\\Http\\*`
  - `App\\Infrastructure\\*`
  - `App\\Models\\*`
- Any file under `app/Application/**` must not import:
  - `Illuminate\\*`
  - `Livewire\\*`
  - `App\\Http\\*`
  - `App\\Infrastructure\\*`
  - `App\\Models\\*`

If you think you need one of these imports in Domain/Application, the correct move is almost always:

1. Define/extend a port in `Application/{Context}/Contracts` or `Domain/{Context}/Repositories`.
2. Add/extend DTOs in `Application/{Context}/DTOs`.
3. Implement the adapter in `Infrastructure/{Context}/...`.
4. Bind in a service provider.

Example (bad -> good):

```php
// Bad: Application use case directly depends on Eloquent model
use App\Models\Invoice;

final class IssueInvoice
{
    public function execute(Invoice $invoice): void {}
}

// Good: Application use case depends on port + DTO
use App\Application\Billing\DTOs\IssueInvoiceRequest;
use App\Domain\Billing\Repositories\InvoiceRepository;

final class IssueInvoice
{
    public function execute(IssueInvoiceRequest $request): void {}
}
```

### Permitted Framework Seam (PSR Allow-List)

The matrix has one deliberate seam: `Domain` and `Application` may import interface-only PSR namespaces. Laravel provides or adapts the implementations, bound in providers:

- `Psr\Clock\ClockInterface` — current time (see Time Handling above).
- `Psr\EventDispatcher\EventDispatcherInterface` — dispatching events from use cases.
- `Psr\Log\LoggerInterface` — logging from use cases (Domain objects should not log).

Nothing under `Illuminate\*` is grandfathered in — not even `Illuminate\Contracts\*`. If a use case needs a framework capability with no PSR interface, define a port. The PSR interface packages are zero-cost, interface-only dependencies; require them when a context first needs them.

### Framework Bridge Ports (Sanctioned Mechanisms)

The matrix bans the imports; this section is the approved way a use case reaches the framework capabilities every real feature needs. Do not re-derive these per feature — use these exact shapes.

**Transactions.** A use case owns its transaction boundary through a port, never `DB::`:

```php
namespace App\Application\Shared\Contracts;

interface TransactionBoundary
{
    /**
     * @template T
     *
     * @param  callable(): T  $callback
     * @return T
     */
    public function run(callable $callback): mixed;
}
```

Infrastructure implements it over `DB::transaction()` and binds it in a provider. Adapters must not wrap use-case calls in their own transactions — one boundary, owned by the use case.

**Event dispatch.** Use cases take `Psr\EventDispatcher\EventDispatcherInterface`. Laravel's event dispatcher accepts plain PHP objects, so event classes in `Domain`/`Application` stay pure, and the Infrastructure adapter is a few lines delegating to Laravel's dispatcher. Listeners subscribe to the pure event classes exactly as they would to any Laravel event.

**Queueing follow-up work — the event-first rule.** Use cases do not enqueue jobs. They record that something happened (an event); a queued listener in the adapter layer decides how to react — inline, queued job, notification. This keeps "what happened" (a domain fact) separate from "how we react" (delivery policy: sync vs queued, retries, backoff). Define an explicit queueing port in `Application/{Context}/Contracts` only when deferred execution is itself the business intent (for example "send the payment reminder at 09:00"), which is rare.

**Locking.**

- Row-level (pessimistic) locks are expressed on repository ports (`findForUpdateById(InvoiceId $id)`) and implemented with `lockForUpdate()` in Infrastructure, so they compose with the use case's transaction.
- Mutex-style exclusion defaults to the adapter layer: unique jobs (`ShouldBeUnique`), `WithoutOverlapping` job middleware, or `Cache::lock()` around the use-case call. Introduce a `LockManager` port only when acquiring the lock is itself a business decision.

### Cross-Context Interaction Policy

- No direct domain-to-domain or use-case-to-use-case calls across contexts.
- Cross-context communication happens via `Integration` events or `Application/{Context}/Contracts` ports.
- Apply anti-corruption mapping at boundaries in `Infrastructure/{Context}/Integrations`.
- Never pass Eloquent models or foreign context entities across context boundaries.

### Shared Primitives Scope

- Shared primitives live in `app/Domain/Shared` and must stay small and stable (IDs, common enums, simple value primitives).
- Shared primitives must not depend on any specific bounded context.
- Prefer duplication over premature sharing when a concept is not clearly ubiquitous.

### Transaction and Consistency Boundaries

- Each write use case defines an explicit transaction boundary via the `TransactionBoundary` port (see Framework Bridge Ports) — adapters do not wrap use-case calls in transactions of their own.
- Default: keep one aggregate consistency boundary per transaction.
- Cross-aggregate or cross-context follow-up actions should happen via events/handlers, not direct orchestration coupling.
- Async delivery is graduated — use the cheapest tier that meets the required guarantee:
  1. Default: a queued listener or job with after-commit dispatch (`ShouldDispatchAfterCommit` / `afterCommit`), which prevents reacting to events from rolled-back transactions.
  2. Outbox pattern (persist integration events, dispatch after commit via a relay) only when delivery must survive a queue-broker or process loss — durable at-least-once semantics. Do not build an outbox for a welcome email.

### Validation and Authorization Split

- Adapters (`FormRequest`, Livewire actions, commands) validate input shape and authorize access.
- Application use cases enforce orchestration-level preconditions.
- Domain entities/value objects/services enforce business invariants.
- Invariants must hold even if adapter validation is bypassed.

### Event Taxonomy

- `Domain` events capture business facts inside a bounded context. They live in `Domain/{Context}/Events` as plain PHP objects.
- `Integration` events communicate across contexts or external systems. They live in `Application/{Context}/Events`: they are part of the context's published contract, so payloads must be stable, explicit, and framework-agnostic.
- Listeners are adapters, exactly like jobs: they live in `app/Listeners/{Context}/`, receive an event, and either call a use case or dispatch a job. Business rules never live in listeners.
- Eloquent model events (`created`, `updated`, observers) are framework lifecycle notifications, not domain events — see the Laravel Feature Reconciliation Map.
- Keep event payloads stable and explicit; never put Eloquent models in event contracts.

### Flow Narrative Annotations

- Application flows are described in code, not in external documents. The vocabulary lives in `app/Application/Shared/Flows`: `#[Flow]` (flow identity + summary), `#[FlowStep]` (ordered membership), and the `Transport` enum (edge styling: internal, https, event, queue).
- A flow definition class carries `#[Flow]` and is the single code home for flow-level narrative (the viewer's sidebar title and summary). Definition classes live in `Application/{Context}/Flows/` and are scaffolded with `ddd:make:flow {Name} --context= --title= --summary=`; omitted narrative options render as TODO placeholders that the arch suite rejects, forcing authorship before the suite goes green.
- `#[Flow]` also accepts optional `trigger` (what starts the flow) and `outcome` (what it guarantees when done) — the viewer renders them as "Starts when …" / "Done when …" boundary lines. When given they must be authored like every narrative field; when omitted the attribute simply leaves them out (`ddd:make:flow --trigger= --outcome=` scaffolds them, and omits the arguments entirely rather than emitting TODOs).
- Every Application use case must declare its place in at least one flow via `#[FlowStep(flow: SomeFlow::class, order: n, label: '…')]`. The attribute is repeatable for use cases participating in several flows.
- Steps reference the definition class by `::class`, never by string slug — a mistyped flow fails at reflection time instead of silently orphaning a step.
- Narrative text must be authored: attribute constructors reject blank text and placeholder markers (TODO/FIXME/CHANGEME), so scaffolding can never masquerade as documentation. Long-form step prose belongs in the class docblock next to the attribute; attribute arguments carry only validated identity fields and short labels.
- Enforced by `tests/Unit/FlowNarrativeArchitectureTest.php`: attribute presence on use cases, valid flow references, unique step order per flow, unique flow names.
- `ddd:flows:export` derives the committed flow map at `resources/flows/flows.json`: flows and steps from the attributes (including docblock prose), plus constructor-injection edges (Reflection), port→adapter binding edges (service-provider scan), event→listener edges (listener `handle()` types), event-dispatch edges (php-parser scan of method bodies), and route→handler edges for class-handled routes whose constructor closure reaches the graph. Output is fully sorted, so identical trees export byte-identical JSON — commit the file and let CI guard freshness with `ddd:flows:export --check`.
- Dispatch call-sites must be inline to be seen: `dispatch(new Thing(...))`, `Thing::dispatch(...)`, or `event(new Thing(...))` (recognized call names live in `config('ddd.flows.dispatch_methods')`). An event passed through a variable — and a route registered against a view name or closure instead of `Handler::class` — is invisible to the map, so prefer the literal forms.
- Graph nodes carry derived semantics the viewer surfaces as iconography (vendored inline Lucide SVGs — never emojis, never CDN assets): `kind` (interface = port, drawn dashed; enum; class), `transactional` (constructor-injects the shared `TransactionBoundary` port), and `queued` (listener implements `ShouldQueue`).
- Narrative-in-code extends beyond steps: every graph node exports its class docblock as `prose`, and clicking a node in the viewer opens an inspector (identity, semantics, prose, and clickable "uses"/"used by" edges for walking the graph). A well-written docblock on a port, adapter, or event is therefore viewer-surfaced documentation — author it accordingly.
- Each step also exports its paired-test linkage, derived by inverting the generator blueprint conventions in `config/ddd.php` (never hardcoded paths): the viewer shows a badge-check chip with the test file when it exists, and a quiet "no test found" marker when it doesn't. The marker is a to-do signal, not an error — hard coverage rules stay with the arch suite.
- The same command renders the committed single-file viewer at `resources/flows/index.html` from `stubs/ddd/flow-viewer.html.stub` with the map embedded as a JSON island — no server, build step, dependency, or external request; opening the file directly (file://) gives the sidebar/canvas/stepper walkthrough. `--check` covers the viewer too, so a stub or map change without a re-export fails CI.
- The viewer is deep-linkable: the URL hash mirrors the selection (`#<flow-name>`, `#<flow-name>/<step-order>`, `#node/<encoded-id>`) and is parsed on load, so reviews and PRs can reference an exact step or node, e.g. `resources/flows/index.html#billing-invoice/2`.
- `ddd:flows:diff {baseline} [--json=] [--html=]` compares the current tree against an older `flows.json` (e.g. the base branch's copy) and reports a structural diff: flows, steps, nodes, and edges added/removed/changed. Identity is stable — flows match by name, steps by class, nodes by id — so a relabel, re-transport, or reorder is one *change*, never an add+remove pair. The diff document is sorted and byte-stable; `--html` renders a self-contained diff viewer (union graph: added green, removed red, changed amber, unchanged dimmed) from `stubs/ddd/flow-diff.html.stub`. Diff output is per-comparison — never commit it, and it sits outside the `--check` freshness gate. On every pull request, CI runs the diff against the base branch's `flows.json` and uploads the rendered page as a `flow-diff` build artifact, so each PR carries a reviewable "what did this change do to the architecture" view.

### Error Translation

- Domain/Application should expose explicit failures (typed exceptions or result objects).
- Adapters map failures to transport semantics (HTTP codes, Livewire UI messages, CLI output).
- Do not let framework-specific exceptions leak inward across the boundary.

## Laravel Feature Reconciliation Map

The definitive per-feature ruling. The stance: ergonomics at the edges, purity in the core — a feature is banned from `Domain`/`Application`, not from the codebase. "Adapters" means `Http`, `Livewire`, `Console`, `Jobs`, `Listeners`.

| Laravel feature | Ruling | How |
|---|---|---|
| Service container / DI | Embrace everywhere | Constructor-inject ports into use cases — zero `Illuminate` imports required in the use case itself. Bind in providers. This is the sanctioned magic that makes the whole architecture cheap. |
| Facades and global helpers (`now()`, `auth()`, `config()`, `collect()`) | Adapters and Infrastructure only | Use cases receive values through DTOs (acting user id, clock instant) or ports — never resolve them ambiently. |
| Eloquent custom casts and accessors | Embrace — encouraged bridge | A cast implementing `CastsAttributes` may hydrate a Domain value object from a column. High leverage: value objects flow through Eloquent with no hand-written mapping. |
| Eloquent local scopes | Embrace in Infrastructure | Query-builder ergonomics inside repository adapters. The business concept must not live only in the scope: it surfaces on a port as a named method (`findOverdueSince(CarbonImmutable $cutoff)`), and the rule defining it (the date math, the status list) belongs to the Domain, which the scope mirrors. |
| Eloquent global scopes | Constrained | Invisible filtering is acceptable only for cross-cutting infrastructure concerns (tenancy, soft deletes). Never business filtering — a use case that wants "only active subscriptions" asks a port for them explicitly. |
| Route model binding | Embrace in adapters | The controller/Livewire component receives the model, extracts an id or DTO, and calls the use case. The model never crosses inward. |
| Model events and observers | Constrained | Infrastructure reactions only (cache busting, search indexing). Business facts must be explicit domain events emitted by use cases/entities — observer control flow is invisible and untestable as policy. |
| Form Requests / validation rules | Embrace in adapters | Shape validation at the edge; invariants still enforced in Domain (see Validation and Authorization Split). |
| Validation `Rule` objects | Embrace in adapters | Shape rules are plain adapter code in `app/Rules`. A rule that encodes a business invariant delegates to the value object's own constructor (`EmailAddress::fromString($value)` in a try/catch) so the invariant lives once, in Domain. |
| Policies and Gates | Embrace in adapters | Access authorization at the edge, models allowed. Deeper business permissions are domain rules that hold even when the adapter is bypassed. |
| Queues and jobs | Adapters, both directions | Inbound: a job is a thin adapter that calls a use case. Outbound: the event-first rule (see Framework Bridge Ports). Retries, backoff, uniqueness, and batching are configured on the job class — delivery policy, not business logic. |
| Notifications and Mail | Infrastructure, event-triggered | Listeners send them. `Notifiable` on a model is fine — models are Infrastructure. |
| Task scheduler | Adapter | The schedule invokes commands; commands compute cutoff instants and call use cases. |
| Broadcasting (Reverb/Echo) | Infrastructure projection | A listener translates a domain event into a broadcast event; broadcast payloads are presentation contracts, free to diverge from the domain event. |
| `Collection`, `Str`, `Arr` | Adapters and Infrastructure only | Domain/Application use native arrays, iterables, and PHP functions. Reaching for `Str::` inside Domain usually signals a missing value-object method. |
| HTTP client, Storage, Cache | Infrastructure behind ports | If a use case needs the capability, that is a port in `Contracts`; the facade lives in the implementing adapter. |
| `Concurrency` facade / `Bus::batch()` | Adapters and Infrastructure only | Fan-out and batching are delivery mechanics; use cases express intent through events or ports. |
| Starter-kit and package actions (`app/Actions/Fortify`) | Leave as-is | Package-owned adapter code; do not retrofit bounded contexts onto authentication plumbing. |

## Testing Strategy

- Domain services/value objects: unit tests.
- Application use cases: unit tests with in-memory/fake ports.
- Infrastructure adapters: integration tests where needed.
- Livewire/controller adapters: focused feature/component tests.
- Architecture tests: enforce dependency direction and layer boundaries.
- Contract tests: verify each infrastructure adapter satisfies its port behavior.
- Architecture tests are required for boundary protection in active contexts; at minimum, enforce that `app/Domain` and `app/Application` do not import forbidden namespaces from the matrix above. Use Pest's built-in arch testing so the matrix is executable, not aspirational. The project's live test (`tests/Unit/ArchitectureTest.php`) reads the matrix from `config/ddd.php` rather than hardcoding it; the shape it enforces is equivalent to:

```php
arch('domain layer is framework-free')
    ->expect('App\Domain')
    ->not->toUse(['Illuminate', 'Livewire', 'App\Http', 'App\Infrastructure', 'App\Models']);

arch('application layer is framework-free')
    ->expect('App\Application')
    ->not->toUse(['Illuminate', 'Livewire', 'App\Http', 'App\Infrastructure', 'App\Models']);
```

## Incremental Adoption Plan

1. For each new feature, define its bounded context first and record it in `CONTEXT_MAP.md` (status `planned`).
2. Create application use cases + DTOs.
3. Add domain services/value objects/entities only where needed.
4. Implement infrastructure adapters and bind ports.
5. Add adapter tests and use-case tests.
6. Keep legacy code working; migrate opportunistically.

## Current Alignment

When adopting this architecture in a new or existing Laravel repository, build the first bounded context end to end in this shape and treat it as the reference pattern for every context that follows; record it in `CONTEXT_MAP.md` when the work starts. A target repository may place its own `LARAVEL_DDD_ARCHITECTURE.md` at the repo root to extend or override project-specific rules.
