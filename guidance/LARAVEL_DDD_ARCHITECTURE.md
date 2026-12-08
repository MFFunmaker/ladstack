# Laravel + DDD Architecture

## Purpose

This document defines LAD Stack's standard for Domain-Driven Design (DDD) in a Laravel codebase. It keeps Laravel's conventions wherever they do not conflict with a rule.

Primary goals:

- keep business logic explicit, deterministic, and testable,
- enforce unambiguous boundaries between domain rules and framework or infrastructure code,
- scale by bounded context rather than monolithic service classes or fat Eloquent models.

## How to Read This Document

- **Rules.** Each rule has an ID, for example `DOM-03`. An ID never changes and is never reused. A rule is mandatory unless its text says "may". Cite the ID in a finding, a review, or an override.
- **Enforcement.** The tag after an ID names what detects a violation:
  - `arch` — the architecture tests in [`reference/laravel-ddd/tests/Unit/ArchitectureTest.php`](reference/laravel-ddd/tests/Unit/ArchitectureTest.php).
  - `phpstan` — the PHPStan rules in [`reference/laravel-ddd/phpstan.neon`](reference/laravel-ddd/phpstan.neon).
  - `test` — a behavior test that the repository must contain.
  - `review` — no tool detects it. A reviewer or an audit checks it.
- **One statement per rule.** Each rule is stated once, in this document. The lenses and the Laravel Feature Index cite rule IDs. If another file disagrees with a rule, the rule applies; report the difference as a defect.
- **Fixed names.** The names in the Fixed Names table are part of the standard. Every other class or method name in an example is an illustration.
- **Versions.** The rules are verified against PHP 8.4 and Laravel 13.2+ (`PUB-02` requires PHP 8.4 for an interface property hook; the locked reference verification suite in [`reference/laravel-ddd/composer.lock`](reference/laravel-ddd/composer.lock) requires PHP 8.4.1+; `DATA-08` requires Laravel 12 or later so `HasUuids` generates RFC 9562 UUIDv7; `ERR-04` and the reference repository adapter require Laravel 13.2 or later, where `UniqueConstraintViolationException` names the violated index and its columns).
- **Reference code.** [`reference/laravel-ddd/`](reference/laravel-ddd/README.md) holds one small context that illustrates the core rules, the architecture baseline, the PHPStan rules, and planted violations that prove each check fails. Its README lists the intentionally omitted surfaces (multi-tenancy, outbox relay, mounted HTTP/Livewire routes, two-session deadlock suites). The code in this document comes from it.
- **Overrides.** A repository does not copy this document. To change a rule, the repository adds `LARAVEL_DDD_OVERRIDES.md` at its root. Each entry uses a heading with the rule ID (`## RULE-ID`), followed by **Replacement:**, **Scope:**, **Reason:**, and **Approved by:**. Safety-critical rules (`AUTH-03`, `AUTH-08`, `ENT-05`, `TXN-07`) require explicit owner approval before override. Every rule that the file does not list stays in force. Freeze `LARAVEL_DDD_OVERRIDES.md`, `phpstan.neon`, the PHPStan baseline (`phpstan-baseline.neon`, when present), `tests/Unit/ArchitectureTest.php`, `tests/Unit/architecture-legacy.php`, and (when present) `config/ddd.php` in `ladstack.json`'s `frozen` list so automated runs cannot silently weaken a rule, hide a new finding in the baseline, or exempt new files without explicit `unfreeze`. A repository that already has its own full `LARAVEL_DDD_ARCHITECTURE.md` follows that copy until it replaces the copy with an overrides file. Do not create a new copy.

## Lineage and Stance

The architecture is deliberately opinionated. This document is the authority. Where it is silent, answer a tactical question (how to build a class) from Vernon and a strategic question (how contexts relate) from Evans. Its sources:

- Vaughn Vernon, *Implementing Domain-Driven Design* — the tactical rules: small aggregates that reference each other by identity, one aggregate per transaction, aggregates that record their own domain events, repositories that supply identity, application services as thin orchestrators, and a read side that does not load the domain model.
- Eric Evans, *Domain-Driven Design* — the strategic rules: bounded contexts, ubiquitous language, the named relationships between contexts, and the division of a system into core, supporting, and generic subdomains. The Domain Event pattern comes from his later *Domain-Driven Design Reference*.
- Alistair Cockburn, "Hexagonal Architecture" (Ports and Adapters) — the layer vocabulary. A **port** is an interface that `Domain` or `Application` owns. An **entrypoint** is a driving adapter: it receives input and calls a use case. An **adapter** is a driven adapter: an `Infrastructure` class that implements a port. This document uses "adapter" only for the second kind.
- Robert C. Martin, *Clean Architecture* — the Dependency Rule only: source-code dependencies point inward. The Dependency Rules below make it mechanical.

**Deliberate deviations:** The document departs from its sources on these points. Do not change code back to the source.

- **No static event publisher.** Vernon's aggregates publish through a static `DomainEventPublisher`, which is ambient state. Here an aggregate records its events, and the use case dispatches them through `Psr\EventDispatcher\EventDispatcherInterface` after the transaction commits.
- **No event store by default.** Vernon stores every event in the transaction that changes the aggregate. Here a transactional outbox is used only where `DUR-02` requires it.
- **Eloquent stays.** Vernon assumes a mapper that persists domain objects directly. Here Eloquent models are the persistence model, and repositories map between them and pure aggregates.
- **External types in the core.** `Carbon\CarbonImmutable` and three PSR interfaces may be imported in `Domain` and `Application`, as `IMP-01` to `IMP-04` state.

**Stance on Laravel:** Strictness applies to **dependency direction**, not to tool choice. Where Laravel offers a strong capability (routing, authentication, queues, jobs, schedules, Eloquent, validation, caching), use it fully in entrypoints and Infrastructure instead of writing a replacement. The Laravel Feature Index lists the rules for each feature.

## Directory Structure

We use a layered, context-first architecture and keep Laravel's default entrypoint and model directories:

- `Domain`: pure-PHP business rules, aggregates, value objects, domain events, and repository ports.
- `Application`: use cases, authorization, input and output DTOs, ports, and the context's Published Language (the only types that other contexts may import).
- `Infrastructure`: adapters (Eloquent, Query Builder, cache, HTTP clients, mail, casts, cross-context integrations).
- Entrypoints: Laravel's default locations (`Http`, `Livewire`, `View`, `Console`, `Jobs`, `Listeners`).

```text
app/
├── Domain/
│   ├── Shared/
│   │   ├── AggregateRoot.php        # base class for all aggregate roots
│   │   ├── ValueObjects/            # small, ubiquitous primitives (e.g. UserId, TenantId, Money)
│   │   ├── Enums/                   # ubiquitous backed enums
│   │   └── Exceptions/              # BusinessRuleViolation, StaleRevision
│   └── {Context}/
│       ├── Entities/                # aggregate roots (extend AggregateRoot) and child entities
│       ├── ValueObjects/            # immutable, self-validating value types
│       ├── Enums/                   # backed domain enums
│       ├── Services/                # stateless domain logic and access policies
│       ├── Events/                  # domain events: business facts that aggregate roots record
│       ├── Exceptions/              # typed exceptions that extend BusinessRuleViolation
│       └── Repositories/            # aggregate persistence and identity ports (interfaces)
├── Application/
│   ├── Shared/
│   │   ├── Attributes/              # NoAuthorization
│   │   ├── Contracts/               # TransactionBoundary, EventIdGenerator, IntegrationEvent, ProcessedEvents, AccessPort, Outbox
│   │   ├── DTOs/                    # Actor, ActorKind, PageRequest, PageResult
│   │   ├── Exceptions/              # UnauthorizedAction, ResourceNotFound, PersistenceFailure, DuplicateIdentity
│   │   └── Flows/                   # optional: #[Flow], #[FlowStep], Transport (see LARAVEL_DDD_TOOLING.md)
│   └── {Context}/
│       ├── UseCases/                # one class per business action or query
│       ├── DTOs/                    # request, result, row, and read DTOs
│       ├── Contracts/               # application-owned ports (query, access, notifier, external)
│       ├── Published/               # Published Language: the only types that other contexts may import
│       │   ├── Events/              # integration events
│       │   ├── Contracts/           # Open Host Service: read interfaces offered to other contexts
│       │   └── DTOs/                # DTOs that the Open Host Service returns
│       ├── Exceptions/              # typed application exceptions
│       └── Flows/                   # optional: #[Flow] definition classes (see LARAVEL_DDD_TOOLING.md)
├── Infrastructure/
│   ├── Shared/                      # transaction boundary, event dispatcher bridge, clock, ID generators, casts, Outbox/
│   └── {Context}/
│       ├── Repositories/            # Eloquent-backed aggregate repository adapters
│       ├── Queries/                 # query port and Open Host Service adapters
│       ├── Access/                  # access port adapters
│       ├── Notifications/           # notifier port adapters (mail and notifications)
│       ├── Casts/                   # Eloquent CastsAttributes classes for Domain value objects
│       ├── Caching/                 # cache-backed adapters
│       └── Integrations/            # external APIs and consumer-owned cross-context adapters
├── Http/                            # controllers, form requests, middleware, resources, Webhooks/
├── Livewire/                        # Livewire component classes
├── View/                            # Blade class components and view composers
├── Console/                         # Artisan commands that call a use case
├── Jobs/
│   └── {Context}/                   # queue entrypoints: deserialize, call one use case
├── Listeners/
│   └── {Context}/                   # event entrypoints: reaction listeners and projection listeners
├── Events/                          # broadcast events only
├── Mail/                            # mailables, used only by notifier adapters
├── Notifications/                   # notification classes, used only by notifier adapters
├── Rules/                           # validation rule classes
├── Policies/                        # coarse entrypoint guards only
├── Actions/                         # package-owned actions (e.g. Fortify), left as provided
├── Models/                          # Eloquent models: part of Infrastructure, kept here for Laravel
│   ├── User.php                     # stock user model (fills users.uuid through HasUuids)
│   └── {Context}/                   # context-owned Eloquent models
└── Providers/
    ├── SharedServiceProvider.php    # bindings for the shared ports
    └── {Context}ServiceProvider.php # port-to-adapter bindings for one context
database/
└── migrations/                      # default Laravel location; each table has one owning context
tests/
└── Fakes/
    └── {Context}/                   # in-memory fakes of the context's ports
CONTEXT_MAP.md                       # registry of bounded contexts at the repository root
```

- **DIR-01** (review) Business rules live only in `Domain`. Use cases live only in `Application`. Every other `app/` directory holds entrypoints, adapters, or Laravel classes.
- **DIR-02** (review) `{Context}` is a real domain name (for example `Billing`, `Ordering`, `NotificationDelivery`), never a generic label (`Core`, `Common`, `Misc`, `Manager`).
- **DIR-03** (arch) Only documented subdirectories (and no stray PHP files directly inside them, except `app/Domain/Shared/AggregateRoot.php`) exist inside the core layers so code cannot sit outside reflection-based checks (such as putting a god-service in `Application/{Context}/Services` or directly at `Application/{Context}/InvoiceManager.php`): `Domain/Shared` allows `Enums`, `Exceptions`, `ValueObjects`; `Domain/{Context}` allows `Entities`, `Enums`, `Events`, `Exceptions`, `Repositories`, `Services`, `ValueObjects`; `Application/Shared` allows `Attributes`, `Contracts`, `DTOs`, `Exceptions`, `Flows`; `Application/{Context}` allows `Contracts`, `DTOs`, `Exceptions`, `Flows`, `Published`, `UseCases`; `Application/{Context}/Published` allows `Contracts`, `DTOs`, `Events`; and `Infrastructure` allows `Shared` plus discovered bounded contexts. `Contracts` directories hold interfaces only, and `Flows` directories hold metadata definitions only (no ports, repositories, or public behavior methods).

## Fixed Names

| Name | Where | Meaning |
|---|---|---|
| `execute()` | use case | The one public method. |
| `{Name}Request`, `{Name}Result` | `Application/{Context}/DTOs` | Input DTO of `{Name}`, and output DTO when `{Name}` returns a named result (`APP-03`). |
| `{Name}Row` | `Application/{Context}/DTOs` | What a query port returns when the Read DTO has capability flags (`AUTH-07`). |
| `{Name}FormRequest` | `Http/Requests` | A Laravel form request. The suffix prevents a name clash with `{Name}Request`. |
| `record()`, `releaseEvents()` | `AggregateRoot` | Record a domain event; hand the recorded events to the use case. |
| `reconstitute()` | aggregate root | Static factory that rebuilds a persisted aggregate. |
| `version()` | versioned aggregate root | The version that the aggregate was loaded at. `0` means not persisted. |
| `nextIdentity()` | repository port | Returns the ID for a new aggregate. |
| `findById()` | repository port | Returns the aggregate, or `null`. |
| `findForUpdateById()` | repository port | The same, with a row lock. |
| `save()` | repository port | Persists the aggregate. For a versioned aggregate it returns the new version. |
| `delete()` | repository port | Hard-deletes an aggregate when deletion is a real requirement (for example draft removal or GDPR erasure), checking `version` for versioned aggregates (`LOCK-04`). |
| `Actor::user()`, `Actor::system()`, `Actor::guest()` | `Application/Shared/DTOs` | The three kinds of actor. |

## Domain

- **DOM-01** (arch) `Domain` is pure PHP. It imports only what `IMP-01` and `IMP-02` permit. It owns the business rules and the decisions.
- **DOM-02** (arch) Every aggregate root extends `App\Domain\Shared\AggregateRoot` (shape under Events). Child entities do not. The base class shows which entities are roots.
- **DOM-03** (review) Only aggregate roots have repositories. A child entity lives inside its aggregate and changes only through the root. For multi-table aggregates, supply child entity UUIDv7 IDs from the repository port (never minted inside `Domain`, `DOM-08`) or use an aggregate-local sequence/natural key; persist child changes via explicit diff/upsert/delete rather than blind delete-all-and-reinsert whenever child IDs are referenced or audited; and always run the parent row's conditional `version = version + 1` update first even when only a child row changed (`LOCK-04`).
- **DOM-04** (review) Entities and value objects receive no injected dependency and never resolve from the container. Pass a domain service or an instant as a method argument.
- **DOM-05** (review) Create an aggregate through a static factory with a domain name (for example `Invoice::issue(...)`, `Order::place(...)`). The factory enforces the creation rules.
- **DOM-06** (review) Rebuild a persisted aggregate through `reconstitute()`. It runs no creation check, records no event, and has no side effect. For versioned aggregates it rejects any persisted version below `1` (`LOCK-04`). Never add a public setter for persistence. When a value-object format rule tightens later, backfill grandfathered rows in a migration or provide a dedicated `fromPersisted()` factory; corrupt stored values caught during reconstitution become `PersistenceFailure` (`500`), never `BusinessRuleViolation` (`422`) (`ERR-04`).
- **DOM-07** (review) Every aggregate has a typed ID value object (for example `InvoiceId`). The value is an RFC 9562 UUIDv7 validated with whole-string anchors (`\A...\z`, version nibble `7`, variant nibble `[89ab]`) and normalized to lowercase. An aggregate's ID is never nullable.
- **DOM-08** (review) `Domain` never mints an ID, because a UUIDv7 contains the current time. The repository port supplies it through `nextIdentity()`. The write use case passes it to the creation factory. The adapter mints the value. An in-memory fake returns fixed valid UUIDv7 test values.
- **DOM-09** (arch) A value object is a `final readonly class` (enforced by tests). A reviewer checks that it validates itself on construction (using whole-string regex anchors `\A...\z`, never `^...$` which accepts a trailing newline), defines whether it normalizes (as `InvoiceId` lowercases) or rejects unnormalized input, exposes a typed `equals(self $other): bool` method rather than relying on PHP loose `==`, throws a `BusinessRuleViolation` subclass for an invalid business value (for example `InvoiceNumber`), and throws `InvalidArgumentException` for a malformed ID (the entrypoint validates ID shape per `ENT-07`, so a malformed ID inside `Application` is a defect).
- **DOM-10** (arch) A domain backed `enum` lives in `Domain/{Context}/Enums`, or in `Domain/Shared/Enums` when `CTX-08` permits. Every enum under `Domain` is a backed enum (`string` or `int`), never a pure unit enum. Application protocol enums (such as `ActorKind`) live beside the DTOs that use them in `Application/Shared/DTOs` or `Application/{Context}/DTOs`.
- **DOM-11** (arch) A domain service is a `final readonly class` with no mutable state (safe under queue workers and Laravel Octane). It holds logic that spans several entities or that belongs to no single entity.
- **DOM-12** (arch) A domain event is a concrete `final readonly class` with no base class and no trait. Laravel's dispatcher accepts plain objects.
- **DOM-13** (review) The aggregate root records a domain event in the method that changes its state, as `EVT-01` shows. The aggregate decides that the fact occurred. A use case never constructs a domain event.
- **DOM-14** (review) Only aggregate roots record events. Child entities, value objects, and domain services do not record or dispatch events.
- **DOM-15** (arch) A violated business rule throws a typed exception in `Domain/{Context}/Exceptions` that extends `App\Domain\Shared\Exceptions\BusinessRuleViolation` and returns a stable machine-readable `errorCode()` (for example `billing.invoice_already_voided`).
- **DOM-16** (arch) Every non-legacy PHP file under `app/` begins with `declare(strict_types=1);`. If vendor-generated Fortify stubs under `app/Actions/Fortify` ship without `declare(strict_types=1);`, list those untouched stub paths in `tests/Unit/architecture-legacy.php` rather than exempting all of `app/Actions`.
- **DOM-17** (phpstan) `Domain` and `Application` never call ambient or unseeded randomness (`random_int()`, `random_bytes()`, `openssl_random_pseudo_bytes()`, `password_hash()`, `rand()`, `mt_rand()`, `srand()`, `mt_srand()`, `lcg_value()`, `array_rand()`, `shuffle()`, `str_shuffle()`, `Random\Randomizer`, or `Random\Engine` implementations). Inject an `Application/{Context}/Contracts` port when a workflow needs tokens, password hashes, codes, or entropy.

## Application

- **APP-01** (arch) `Application` imports only what `IMP-03` and `IMP-04` permit. It has no HTTP, Livewire, console, or Eloquent code.
- **APP-02** (arch) A use case is a `final readonly class` in `Application/{Context}/UseCases` with one public method, `execute()` (no mutable instance state under queue workers or Laravel Octane). Its name is a verb phrase with no `UseCase` suffix (for example `PlaceOrder`, `IssueInvoice`, `ShowInvoice`, `ListOverdueInvoices`).
- **APP-03** (review) `execute()` takes one `{Name}Request`, or no parameter **only** when the use case is explicitly public (`#[NoAuthorization]`) and tenant-independent (`AUTH-08`). It returns a `{Name}Result`, a Read DTO, a `PageResult<T>`, or `void`.
- **APP-04** (review) Every Request DTO carries an `Actor` (`AUTH-01`). In a multi-tenant repository it also carries a `TenantId` (`AUTH-08`).
- **APP-05** (arch) A DTO is a `final readonly class` holding **public**, typed properties only — never injected private dependencies, ports, repositories, services, entities, context value objects, or Eloquent models. Permitted property types are an allowlist: scalars, `bool`, `array` (`list<T>` in PHPDoc), backed enums (including application protocol enums such as `ActorKind`), `CarbonImmutable` (already parsed and normalized to UTC at the entrypoint, rejecting timezone-free instants per [`domains/TIME.md`](domains/TIME.md)), other DTOs, and `Domain/Shared` types (such as `UserId`, `TenantId`, and `Money`). The use case builds context value objects from the scalars, so one place rejects invalid input. A reviewer checks that `array` fields are typed `list<T>` rather than untyped associative arrays and that instants were normalized to UTC.
- **APP-06** (arch) Every use case belongs to one of three closed kinds:
  - **Read use case:** the first word of its name is `Show`, `List`, `Search`, `Find`, `Count`, or `Check` (`APP-07`). These six words are reserved: a use case of another kind never has one of them as the first word of its name. `CheckoutCart` is permitted, because its first word is `Checkout`. `CheckInGuest` is not permitted for a write; name it `RegisterGuestArrival`.
  - **Aggregate write use case:** every state-changing use case, following `APP-08` (or `SUB-03` in a `supporting` context).
  - **External-output reaction use case:** a deduplicated delivery use case (for example `Notify*` or `Send*`) whose only persistence is `ProcessedEvents` and whose effect is an outbound port call (`DUR-08`).

  The architecture tests find a read use case by the first word of its name and enforce the strict constructor allowlist of `APP-07`. They cannot find a read use case that has another name, and they do not tell the other two kinds apart. A reviewer checks those points.
- **APP-07** (arch) A read use case authorizes the actor, calls query ports in `Application/{Context}/Contracts`, and returns Read DTOs. Its constructor may inject **only** `*Query` ports in `Application/{Context}/Contracts`, ports extending `AccessPort`, stateless domain services (`Domain/{Context}/Services`), `Psr\Clock\ClockInterface`, and `Psr\Log\LoggerInterface` (never `TransactionBoundary`, repositories, dispatchers, `Outbox`, `ProcessedEvents`, or write/side-effect ports). It never builds or references any class in `Domain/{Context}/Entities` (aggregate roots or child entities).
- **APP-08** (review) An aggregate write use case does these steps in this order:
  1. Authorize the actor (`TXN-06`, first part).
  2. Build value objects from scalars (rejecting syntactically invalid input or malformed IDs that bypassed entrypoint checks), and read the clock once if the operation needs an instant (`TIME-02`). For semantic business-rule checks on an existing record, evaluate them after loading the record so missing or out-of-scope records return `404` before domain `422` (`AUTH-09`).
  3. Inside one `TransactionBoundary`: load or construct at most one aggregate through its repository port, run the checks that need the loaded state, change it through its own methods, save it, and record any Tier 2 outbox event (`DUR-02`).
  4. After the transaction returns: release and dispatch the recorded domain events (`EVT-02`).
  5. Dispatch any Tier 1 integration event inline with `new` (`PUB-05`, `DUR-01`).

  The only exceptions to `APP-08` are external-output reaction use cases (`DUR-08`) and simple writes in a `supporting` context (`SUB-03`).
- **APP-09** (review) A rule that two use cases need lives once, on the aggregate or in a domain service. It is never repeated in use cases.
- **APP-10** (arch) A use case never references another use case. Put a shared rule in a domain service. Make a second step a reaction to an event (`ENT-08`).
- **APP-11** (review) Throw a typed exception when the transaction must roll back: access denied, not found, stale version, broken business rule. Return a Result DTO with a backed enum outcome when the change commits (or completes an intentional idempotent no-op) and the caller must know which of several valid end states occurred.
- **APP-12** (review) No logic compares exception message text. Presentation turns exception types and outcome codes into the text that a person reads.
- **APP-13** (review) Enforce cross-aggregate invariants without mutating two aggregates in one transaction (`TXN-03`): enforce set-based uniqueness and non-overlapping intervals with database UNIQUE or PostgreSQL `EXCLUDE USING gist` constraints (or a locked parent-row / serialized query port when no constraint fits). Coordinate multi-step workflows that require failure compensation through an explicit Process Manager / Saga aggregate whose queued reaction listeners emit compensating commands on failure events (showing an explicit pending state in the UI until downstream contexts settle). If eventual consistency is genuinely unacceptable (for example, an atomic double-entry transfer across two ledger accounts), record an explicit `TXN-03` entry in `LARAVEL_DDD_OVERRIDES.md`.
- **APP-14** (review) For retryable HTTP/API write mutations where duplicate submits can duplicate a resource or charge (see [`domains/MONEY.md`](domains/MONEY.md)), accept a client-supplied idempotency key (distinct from consumer `ProcessedEvents`). Store `(actor_or_tenant, operation, key, payload_hash, outcome)` inside the same `TransactionBoundary` as the aggregate write: return the original outcome when the key replays with an identical payload hash, and return `409 Conflict` when reused with a different payload.

## Published Language

The Published Language of a context is `Application/{Context}/Published`. `CTX-01` to `CTX-05` state which code may import it.

- **PUB-01** (arch) An integration event is a `final readonly class` in `Published/Events` that implements `App\Application\Shared\Contracts\IntegrationEvent`. It tells another context or an external system that a fact occurred, or it carries a reaction inside its own context that must survive a crash (`PUB-05`, `DUR-02`).
- **PUB-02** (arch) Every integration event has a `public string $eventId`:

  ```php
  namespace App\Application\Shared\Contracts;

  interface IntegrationEvent
  {
      public string $eventId { get; }
  }
  ```

- **PUB-03** (review) The publisher always sets `eventId`. The value is a UUIDv7 from the shared `EventIdGenerator` port (`next(): string`), or a fixed key such as `"invoice-issued:{$invoiceId}"` when the fact can occur only once for an aggregate.
- **PUB-04** (arch) A Published type holds only scalars, `CarbonImmutable`, `Domain/Shared` types, other Published types of the same context, and lists of these (`Published/Contracts` may also use `PageRequest` and `PageResult` from `Application/Shared/DTOs`). It never holds an Eloquent model, a Domain type of its own context, or a type of another context (enforced by tests). A reviewer checks payload content and evolution: carry point-in-time snapshot facts on events (recipient, eligibility, amount as of commit) rather than forcing delayed workers to re-read mutable state unless current state is explicitly wanted; never put secrets, credentials, payment card numbers, or unnecessary personal data in event or outbox payloads stored at rest; and keep wire shapes stable — additive optional fields (with defaults) stay on version `vN`, while removing, renaming, or changing a field's type or meaning requires `vN+1` (or a new event type) rolled out via expand-and-contract (deploy decoders first, switch publisher, drain pending queue/outbox rows, then retire the old version) with prior-version payload fixtures and consumer contract tests.
- **PUB-05** (review) A write use case emits an integration event only when another context or an external system needs the fact, or when a reaction inside its own context must survive a crash (`DUR-02`). It constructs the event inline with `new`, after the domain events (`DUR-01`) or inside the transaction through the outbox (`DUR-02`). Every record in the outbox is an integration event in `Published/Events`: there is no private outbox record.
- **PUB-06** (review) A domain event and the integration event for the same fact may have the same class name. The namespace shows which one it is.
- **PUB-07** (review) The Open Host Service of a context is its set of read interfaces in `Published/Contracts`, with the `final readonly class` DTOs in `Published/DTOs` (and `PageRequest` / `PageResult` when paginated) that they return (presentation DTOs for the context's own entrypoints stay in `Application/{Context}/DTOs`). The provider implements them in `Infrastructure/{Provider}/Queries`. They take no `Actor`: the consumer's use case authorizes before it calls its own port and supplies the already-authorized selector. In a multi-tenant repository each method takes an explicit `TenantId` and enforces it in the provider query.

## Infrastructure

- **INF-01** (review) An adapter implements one port with Laravel features (Eloquent, Query Builder, cache, HTTP client, mail, notifications, storage).
- **INF-02** (review) An adapter makes no business decision. It translates between the port's types and the framework.
- **INF-03** (review) A repository adapter maps between Eloquent models and aggregates, producing explicit storage-ready attributes so inserts and conditional updates write identical column values and verifying Eloquent's boolean `save()` return value before reporting success. A query adapter reads rows directly into DTOs and does not build an aggregate.
- **INF-04** (review) A `CastsAttributes` class lives in `Infrastructure/{Context}/Casts` or `Infrastructure/Shared/Casts` (for example `UtcImmutableDatetime` for timezone-safe UTC timestamps). A Domain value object never implements `Castable`. Because mass `Builder::update()` skips model casts, conditional updates pass already-mapped storage values explicitly (`INF-03`).
- **INF-05** (review) A service provider binds each port to its adapter as an `Interface::class => Adapter::class` pair in `public array $bindings = [...]` (using `register()` only for contextual, decorator, or factory bindings, and validating required config values loudly): `SharedServiceProvider` for the shared ports, `{Context}ServiceProvider` for a context. Never bind a stateful adapter as `singleton()` and never cache per-actor or per-tenant state in static properties: long-lived queue workers and Laravel Octane reuse instances across jobs and requests. Register providers in `bootstrap/providers.php`.
- **INF-06** (review) A console command with no business rule (the outbox relay, a cache refresh, development tooling) lives in `Infrastructure`, and a provider registers it with `$this->commands([...])`. `app/Console` holds only commands that call a use case.
- **INF-07** (review) A queue or mail feature that a port needs stays in the adapter. Retry and delivery settings are the adapter's or the entrypoint's concern, never the use case's.
- **INF-08** (review) A local Eloquent scope is a query convenience inside an adapter. The business concept appears as a named port method (for example `findOverdueSince(CarbonImmutable $cutoff)`), and the rule that defines it lives in `Domain`.
- **INF-09** (review) A global Eloquent scope is only for mechanics that need no ambient input, such as `SoftDeletes`. It is never used for tenancy (`AUTH-08`) or for a business filter. A use case that needs "active subscriptions" asks a port for them explicitly.
- **INF-10** (review) Model events and observers are for Infrastructure reactions only, such as a cache refresh or a search index update. A business fact is a domain event or an integration event.
- **INF-11** (review) Cache read ports with a decorator adapter in `Infrastructure/{Context}/Caching` implementing the same query or access port (wired in `{Context}ServiceProvider::register()`). Include explicit schema/format version and `TenantId` prefixes in every cache key (`AUTH-08`), invalidate via an Infrastructure-owned post-commit listener registered in `{Context}ServiceProvider` (distinct from entrypoint listeners in `app/Listeners`, `ENT-08`, and never invalidating inside `TransactionBoundary`), and never cache raw Eloquent models or unversioned PHP-serialized domain objects across deploys.
- **INF-12** (review) Handle file uploads and large exports without framework or filesystem types in the core (`PORT-02`): pass a pure `final readonly class` DTO (`storageKey` or `path`, `originalName`, content-detected `mimeType`, `sizeBytes`) — never `UploadedFile` or `SplFileInfo` (whose `openFile()` accesses the filesystem directly). Because `TXN-05` forbids external I/O inside `TransactionBoundary`, upload blobs to a staging key before committing, persist the key in the transaction, clean up on failure, and sweep orphaned staging blobs on a schedule. Stream large exports and imports through chunked cursors or `iterable<DTO>` generators instead of materializing unbounded arrays in memory.

## Entrypoints

"Entrypoints" means driving handlers (`Http` controllers, `Livewire` components, `Console` commands under `app/Console`, `Jobs`, and `Listeners`) plus their supporting presentation/validation files (`FormRequest`s, `Rules`, `Middleware`, `Resources`, route files, Blade views, and the class components and view composers in `app/View`).

- **ENT-01** (review) Every driving business handler — controllers, Livewire components, business console commands, jobs, and reaction listeners — maps its validated input and an `Actor` into a Request DTO (except explicitly public, tenant-independent parameterless use cases under `APP-03`), calls a use case through `execute()`, and translates the result or the typed exception into its own output (an HTTP status, Livewire state, a console exit code). Single-context controllers live in `app/Http/Controllers/{Context}` and import only that context (`IMP-08`); multi-context dashboard or screen-composition handlers live directly under `app/Http/Controllers` or `app/Livewire` and compose read use cases from multiple contexts. Supporting views, form requests, transport-only middleware, payload-only projection listeners (`ENT-08`), and operational commands in `Infrastructure` (`INF-06`) do not make duplicate use-case calls.
- **ENT-02** (arch) No entrypoint (including `app/Rules`, `app/View`, route files, and Blade views) injects a repository, an `Application/*/Contracts` port, or a `Published/Contracts` interface, queries the database, imports an Eloquent model other than `App\Models\User`, calls static query/mutation methods on `App\Models\User`, or holds a business rule.
- **ENT-03** (arch) From `Domain`, an entrypoint imports only `Enums`, `Exceptions`, and `Domain\Shared`. A listener also imports the `Events` of its own context. A validation rule in `app/Rules` may also import context `ValueObjects` (`ENT-07`).
- **ENT-04** (review) The driving handler builds the `Actor`:
  - `Actor::user(UserId::fromString($request->user()->uuid))` for an authenticated request. A job that acts for a user carries the `UserId` and builds the same actor.
  - `Actor::guest()` for a request with no authenticated user.
  - `Actor::system($source)` in a console command, a scheduled task, a listener, or a job that acts for no user. `$source` names the entrypoint, for example `cli:billing:issue-recurring`.
- **ENT-05** (phpstan) `Actor::system()` is constructed only in `app/Console`, `routes/console.php`, `app/Jobs`, `app/Listeners`, and `app/Http/Webhooks` (enforced by PHPStan under `app/` and by `ArchitectureTest.php` across `routes/*.php`). A webhook controller constructs it only after verifying the raw-body HMAC/signature (preferring route middleware) and enforcing a replay-timestamp tolerance where the provider supplies one — proved by a dedicated HTTP behavior test asserting that an invalid signature never invokes the use case. The invoked **use case** (never the webhook controller, which cannot import `ProcessedEvents` under `ENT-02` and `IMP-08`) deduplicates the provider's event ID through `ProcessedEvents` (`DUR-05`). No other HTTP, route, or Livewire code constructs a system actor.
- **ENT-06** (arch) `App\Models\User` is read in an entrypoint only to take `$request->user()->uuid`. The one other permitted use of the authenticated user is a call of a gate method (`can()`, `cannot()`, `cant()`, `canAny()`) as a coarse guard (`AUTH-10`). Entrypoints read no other property of the user, never assign to `->uuid`, never read `auth()->id()` or `Auth::id()` (which expose auto-increment `users.id`, `DATA-08`), call no other method on the user, read it with no array access, never invoke `User::query()` or other static Eloquent methods on `User`, and never pass `App\Models\User` into a use case. The rule applies to every entrypoint file, including route files, `app/View`, `app/Policies`, `app/Events`, and Blade views: a view that shows the name of the signed-in user receives it in a DTO that a read use case returned (for example from a view composer in `app/View`). The architecture tests enforce the rule, because PHPStan gives `$request->user()` no type without Larastan. They recognize the authenticated user by the forms that the [reference README](reference/laravel-ddd/README.md) lists, and it also lists the forms that they cannot follow.
- **ENT-07** (arch) Every form request in `app/Http/Requests` is named `{Name}FormRequest` (enforced by tests). A reviewer checks validation behavior: form requests, Livewire rules, and route constraints check input shape only, and handlers read validated values (`$request->validated(...)`), never raw unvalidated input; UUIDv7 identities use `'uuid:7'` in validation rules and a custom UUIDv7 `Route::pattern(...)` regex (`[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}`) rather than Laravel's generic `->whereUuid()` or `'uuid'` (which accept UUIDv4 and trigger HTTP `500` inside `Id::fromString()`, `DOM-07`, `DOM-09`); and a validation rule class in `app/Rules` that repeats a domain rule calls the value object's constructor or static factory in a `try`/`catch`, so the rule is written once. No other entrypoint code imports a context value object (`ENT-03`).
- **ENT-08** (review) An entrypoint listener in `app/Listeners/{Context}` is one of two kinds (pure Infrastructure cache/index invalidators live in `Infrastructure/{Context}`, `INF-10`, `INF-11`):
  - A **reaction listener** maps the event into a Request DTO and calls exactly one use case.
  - A **projection listener** dispatches exactly one broadcast event that it builds only from the event's payload.

  A listener lives in `app/Listeners/{Context}`, declares `handle(): void` and no `__invoke()` (so it never returns `false`, which would stop the later listeners), never sends mail or a notification directly, never dispatches a job, never reads data, and holds no condition on business state.
- **ENT-09** (review) Every **reaction listener** that runs a write use case or external I/O must be queued (`ShouldQueue`) — a queued listener is the only mechanism for work that reacts to an event. Synchronous listeners are permitted only for in-process, non-mutating payload-only broadcast projections or telemetry, never for a second database transaction. A job class is permitted in two cases: a command or the scheduler starts one unit of work per aggregate, or the adapter of a scheduling port delays work to a set time. A job lives in `app/Jobs/{Context}` and calls exactly one use case. Because Laravel queues serialize event and listener class names, keep compatibility for renamed queued events, listeners, or fields until pending and retryable jobs drain.
- **ENT-10** (arch) Every queued job or listener (`ShouldQueue`) uses `InteractsWithQueue` (so queued listeners are `final class`, not `readonly class`, because `InteractsWithQueue` declares mutable `$job`), and declares both its attempts (`$tries`, `tries()`, `retryUntil()`, `#[Tries]`, or `#[RetryFor]`) and its `backoff` (`$backoff`, `backoff()`, or `#[Backoff]` — a queue worker makes one attempt by default, so without them a transient failure is never tried again, `DUR-08`) — enforced by tests. A reviewer checks exception handling: `handle()` calls `$this->fail($e)` (rethrowing when `$this->job === null` so synchronous unit tests never swallow failures) immediately for `BusinessRuleViolation`, `UnauthorizedAction`, `ResourceNotFound`, `InvalidArgumentException` (malformed payload defect), user-supplied `StaleRevision` (`$e->userSupplied === true`), and non-retryable or ambiguous `PersistenceFailure` when a `ProcessedEvents` marker remains retained (`DUR-08`). Retries and backoff are for definite retryable transient failures and internal concurrent-write `StaleRevision` conflicts that can pass on a later attempt.
- **ENT-11** (review) Mail and notifications are sent by the adapter of a notifier port (`Application/{Context}/Contracts`, implemented in `Infrastructure/{Context}/Notifications`) that a use case calls. The decision to notify a person is a business rule.
- **ENT-12** (arch) No validation rule across `app/Http`, `app/Livewire`, `app/Rules`, or `routes/` queries database tables (`unique:`, `exists:`, `Rule::unique`, `Rule::exists` — enforced by tests; stock Fortify registration rules remain inside `app/Actions/Fortify` per `DATA-08`). The use case reports a missing record. A unique index and a typed exception enforce uniqueness, and the entrypoint maps that exception to a field error.
- **ENT-13** (arch) Every Livewire component is a PHP class under `app/Livewire` — no single-file Volt or Livewire 4 SFC Blade components inside `resources/views`, which escape PHPStan and `app/Livewire` architecture tests (enforced by tests, including attributed `new #[...] class extends Component` forms). A reviewer checks component state hygiene: keep only scalars and arrays in public properties; mark identity and `expectedVersion` properties `#[Locked]`; never store authorization booleans (such as `$canEdit`) in mutable public properties (compute them fresh from the read use case in `render()` or a `#[Computed]` property); never store a DTO or a model in a public property; pass `expectedVersion` from the loaded screen state without reloading the latest version before save (`LOCK-04`); and build paginators from `PageResult`. Livewire `Form` objects (`app/Livewire/Forms`) hold only scalars, arrays, and shape validation rules — never models, DTOs, or use-case calls.
- **ENT-14** (arch) A Blade class component or a view composer lives in `app/View`, obeys the import rules of an entrypoint (`IMP-08`), and calls **read** use cases only (`APP-06`), never a write use case (enforced by tests). A reviewer checks presentation contracts: an API resource wraps a Read DTO (never a model, including `User`), a Blade view receives DTOs and uses their capability flags (never `@can` on a model), and translation helpers (`__()`, `trans()`) are called only in entrypoints and views.
- **ENT-15** (review) Middleware handles transport concerns: authentication, throttling, signatures, and coarse `can:` guards. Middleware that needs a business answer calls a read use case.
- **ENT-16** (review) Do not bind any Eloquent model (including `User`) to a route. `$request->user()` comes from authentication middleware, not route model binding; passing raw UUIDv7 IDs for every route parameter prevents leaking sequential auto-increment `users.id` values and ensures the use case loads, locks, and authorizes once.
- **ENT-17** (review) A broadcast event is a presentation contract and may differ from the domain event. A channel authorization callback is an entrypoint: it calls a read use case.

## Ports and Contracts

- **PORT-01** (review) Placement:
  - Aggregate persistence and identity (`nextIdentity()`, `findById()`, `findForUpdateById()`, `save()`) → `Domain/{Context}/Repositories`.
  - Query, search, access, notifier, and external capability interfaces → `Application/{Context}/Contracts`.
  - Read interfaces offered to other contexts → `Application/{Context}/Published/Contracts`.
  - Implementations → `Infrastructure/{Context}/...`.
- **PORT-02** (arch) A signature in `Domain` or `Application` never names a framework type: no `Collection`, `LengthAwarePaginator`, `Request`, `UploadedFile`, `App\Models\*`, or Eloquent builder.
- **PORT-03** (review) Context ports in `Application/{Context}/Contracts` accept typed context IDs, value objects, and enums (rather than raw strings) whenever a domain type exists. A read contract returns typed `final readonly class` DTOs (`list<InvoiceSummary>`, `PageResult<InvoiceSummary>`) — or `list<SharedId>` (such as `list<UserId>`) for narrow ID-batch queries — never an associative array. Sort columns and directions are backed enums allowlisted in the adapter, never raw user strings passed to `orderBy()`.
- **PORT-04** (review) A port has one concern. A repository port never holds another context's concern.
- **PORT-05** (review) An interface documents stable behavior only, never temporary or stub behavior.
- **PORT-06** (review) A port takes an explicit instant, never a relative window: `findInvoiceIdsVoidedBefore(CarbonImmutable $cutoff)`, not `findArchivableInvoiceIds(int $retentionDays)`. The use case decides what "now" is.
- **PORT-07** (review) Offset pagination uses two validated shared DTOs in `Application/Shared/DTOs`, never Laravel's paginator. `PageRequest` enforces `int $page >= 1` and `1 <= int $perPage <= MAX_PER_PAGE` (default cap `100`, configurable per repository). `PageResult<T>` enforces `int $total >= 0`, `int $page >= 1`, `int $perPage >= 1`, `array_is_list($items)`, and `count($items) <= $perPage`. Entrypoints turn a `PageResult` into an HTTP or Livewire pagination response. For live feeds, deep lists, or large batch scans where offset pagination drifts or degrades, add paired `CursorPageRequest` / `CursorPageResult<T>` DTOs keyed by UUIDv7 or `(sort_column, id)`.

```php
// Wrong: a framework type in the contract, and "now" hidden in Infrastructure
interface InvoiceArchiveRepository
{
    public function findArchivableInvoiceIds(int $retentionDays): Collection;
}

// Right: no framework type, a typed result, and an explicit instant
interface InvoiceArchiveQuery
{
    /** @return list<InvoiceId> */
    public function findInvoiceIdsVoidedBefore(CarbonImmutable $cutoff): array;
}
```

## Dependency Rules

If a change seems to need a forbidden import, stop and add a port, a DTO, and an adapter.

`Domain` and `Application` have allowlists: anything not listed is forbidden. That includes every `Illuminate\*` class (also `Illuminate\Contracts\*`), every Laravel helper function, every facade and its root alias (`\DB`, `\Auth`), every other vendor package, and every other `App\*` namespace. Pure PHP built-in classes and functions are permitted, except the clock, randomness, and native I/O functions that `TIME-03`, `TIME-04`, `DOM-17`, `IMP-09`, and `phpstan.neon` forbid (`file_get_contents`, `fopen`, `curl_exec`, `exec`, etc.). The forbidden functions include the ones that read the request or the configuration of PHP (`filter_input()`, `getallheaders()`, `ini_get()`, `getenv()`).

| ID | Layer | May import only |
|---|---|---|
| **IMP-01** (arch) | `App\Domain\{Context}` | `App\Domain\{Context}\*`, `App\Domain\Shared\*`, `Carbon\CarbonImmutable`, `Carbon\WeekDay` |
| **IMP-02** (arch) | `App\Domain\Shared` | `App\Domain\Shared\*`, `Carbon\CarbonImmutable`, `Carbon\WeekDay` |
| **IMP-03** (arch) | `App\Application\{Context}` | `App\Application\{Context}\*`, `App\Application\Shared\*`, `App\Domain\{Context}\*`, `App\Domain\Shared\*`, `Carbon\CarbonImmutable`, `Carbon\WeekDay`, `Psr\Clock\ClockInterface`, `Psr\EventDispatcher\EventDispatcherInterface`, `Psr\Log\LoggerInterface` |
| **IMP-04** (arch) | `App\Application\Shared` | `App\Application\Shared\*`, `App\Domain\Shared\*`, `Carbon\CarbonImmutable`, `Carbon\WeekDay`, and the three PSR interfaces of `IMP-03` |

The outer layers have denylists:

| ID | Layer | Must not import |
|---|---|---|
| **IMP-05** (arch) | `App\Infrastructure\{Context}` and `App\Infrastructure\Shared` | `Infrastructure\{Context}` must not import another context's `App\Domain\{Other}\*`, `App\Infrastructure\{Other}\*`, `App\Models\{Other}\*`, or `App\Application\{Other}\*` (except `App\Application\{Other}\Published\*`, and that only in `App\Infrastructure\{Context}\Integrations`). `Infrastructure\Shared` must not import any context's `Domain`, `Application`, `Infrastructure`, or `Models` (`DUR-04`). |
| **IMP-06** (arch) | `App\Listeners\{Context}` | Everything in `IMP-08`. Another context's `App\Domain\{Other}\*`. Another context's `App\Application\{Other}\*`, except `App\Application\{Other}\Published\Events\*`. |
| **IMP-07** (arch) | `App\Jobs\{Context}` | Everything in `IMP-08`. Another context's `App\Domain\{Other}\*` and `App\Application\{Other}\*`. |
| **IMP-08** (arch) | Entrypoints (`Http`, `Livewire`, `View`, `Console`, `Jobs`, `Listeners`, `Rules`, `Policies`, `Events`, `Mail`, `Notifications`, routes, views) and context-scoped outer directories | `Illuminate\Database\*`, `Illuminate\Support\Facades\DB`, `App\Infrastructure\*`, `App\Models\*` except `App\Models\User` (read-only `uuid` access; no `User::*()` static calls; no `auth()->id()`), `App\Application\Shared\Contracts\*`, `App\Application\*\Contracts\*`, `App\Application\*\Published\Contracts\*`, and from `Domain` everything except what `ENT-03` permits. Context-scoped directories (`Http/Controllers/{Context}`, `Http/Requests/{Context}`, `Mail/{Context}`, `Notifications/{Context}`) also must not import another context's `Domain`, `Application`, or `Models` (multi-context screens live directly under `Http/Controllers` or `Livewire`, `ENT-01`). `Mail` and `Notifications` classes live inside `{Context}` subdirectories and obey the full entrypoint denylist (no database, ports, context models, entities, value objects, domain services, or domain events). |

- **IMP-09** (phpstan) `Domain` and `Application` never perform direct native PHP I/O, sleep, process execution, ambient environment/request reads, or XML/HTML file loading (`file_get_contents()`, `fopen()`, `curl_*()`, `exec()`, `sleep()`, `getenv()`, `ini_get()`, `filter_input()`, `getallheaders()`, `\PDO`, `Pdo\*`, `SplFileInfo`, `SplFileObject`, `DOMDocument`, `SimpleXMLElement`, `XMLReader`, `Dom\HTMLDocument`, `Dom\XMLDocument`, `ResourceBundle`, and the rest of the `ddd.io.function` / `ddd.io.class` denylists in [`reference/laravel-ddd/phpstan.neon`](reference/laravel-ddd/phpstan.neon)). Introduce a port and an `Infrastructure` adapter instead.

`Psr\Log\LoggerInterface` is for structured logging in use cases. `Domain` never logs.

## Time

- **TIME-01** (arch) `Domain` never imports `Psr\Clock\ClockInterface`. A method that depends on the current time takes a `CarbonImmutable` argument.
- **TIME-02** (review) A use case reads the clock once in `execute()` when an instant is needed: `CarbonImmutable::instance($this->clock->now())`. It passes that instant to every domain method and port that needs it.
- **TIME-03** (phpstan) `CarbonImmutable` is the only date-time type in `Domain` and `Application`. They never use or construct `DateTime`, `DateTimeImmutable`, or the mutable `Carbon\Carbon`, and never call mutable conversion methods such as `toMutable()`.
- **TIME-04** (phpstan) `Domain` and `Application` never read the system clock, ambient locale, or mutable global calendar settings. The rules are in [`reference/laravel-ddd/phpstan.neon`](reference/laravel-ddd/phpstan.neon). `verify.php` probes every permitted `CarbonImmutable` method, every non-forbidden `CarbonImmutable` `@property`, and every permitted zero-arg method of returned Carbon objects across two fixed test clocks, multiple locales (`en`, `en_US`, `ar`), and differing global weekend-day settings, requiring equal results:
  - The PHP functions that read the clock or the default time zone are forbidden: `time()`, `microtime()`, `hrtime()`, `gettimeofday()`, `uniqid()`, `date()`, `gmdate()`, `idate()`, `getdate()`, `localtime()`, `mktime()`, `gmmktime()`, `strtotime()`, `strftime()`, `gmstrftime()`, every `date_create*()` function (the `*_from_format()` forms fill each field that the format omits from the clock), `date_default_timezone_get()`, and `date_default_timezone_set()`. `easter_date()`, `easter_days()`, and `unixtojd()` need an explicit integer argument. This is a denylist: add a clock-reading function that it lacks, with a planted control (`TEST-10`).
  - Every superglobal is forbidden. `$_SERVER['REQUEST_TIME']` is a clock read, and the others are ambient input that the entrypoint passes in the Request DTO.
  - Every static call on `CarbonImmutable` except `CarbonImmutable::instance()`, and every static call on `DateTime` / `DateTimeImmutable`, is forbidden.
  - Only allowlisted deterministic `CarbonImmutable` instance methods (pure formatting, UTC/timezone arithmetic, and calendar predicates such as `isLastOfMonth()` or `isSaturday()` that inspect only the instant itself) are permitted across `CarbonImmutable`, `Carbon\Traits\*`, `CarbonInterface`, `DateTimeImmutable`, and `DateTimeInterface`. Comparison and difference methods that default to "now" or accept relative strings (`diff()`, `diffInDays()`, `diffInHours()`, `diffInMinutes()`, `diffInSeconds()`, `diffInMilliseconds()`, `diffInMicroseconds()`, `diffInWeeks()`, `diffInMonths()`, `diffInQuarters()`, `diffInYears()`, `diffAsCarbonInterval()`, `diffAsDateInterval()`, `min()`, `max()`, `closest()`, `farthest()`, `average()`, `isBirthday()`, `equalTo()`/`eq()`, `notEqualTo()`/`ne()`, `greaterThan()`/`gt()`, `greaterThanOrEqualTo()`/`gte()`, `lessThan()`/`lt()`, `lessThanOrEqualTo()`/`lte()`, `isAfter()`, `isBefore()`, `between*()`, `isSame*()`) require explicit non-null `DateTimeInterface` arguments. Week-boundary methods (`startOfWeek()`, `endOfWeek()`, `floorWeek()`, `ceilWeek()`, `roundWeek()`) require an explicit non-null `int` (such as `WeekDay::Monday->value` or `1`; Carbon's `@method` stub narrows PHPStan's parameter check to `int|null` even though runtime also accepts `Carbon\WeekDay`) so results never vary by ambient `first_day_of_week` (`en` Monday vs `en_US` Sunday vs `ar` Saturday). Dynamic unit methods (`startOf()`, `endOf()`, `add()`, `sub()`, `subtract()`, `addUnit*()`, `subUnit*()`) and global-weekend-dependent helpers (`isWeekday()`, `isWeekend()`, `diffInWeekdays()`, `diffInWeekendDays()`, `addWeekday*()`, `subWeekday*()`) are forbidden; use explicit methods (`startOfDay()`, `addDays()`, `isSaturday()`, `dayOfWeekIso`). Locale-dependent presentation helpers (`timespan()`, `CarbonInterval::forHumans()`) and clock- or locale-dependent properties (`$age`, `$firstWeekDay`, `$lastWeekDay`, `$dayName`, `$monthName`, `$week`, `$locale`, and the other entries in `ddd.clock.property`) are forbidden (`ENT-14`).
  - A permitted method can return a Carbon object that is not a date: `getTimezone()` and the `timezone` property return a `CarbonTimeZone`, and `diffAsCarbonInterval()` returns a `CarbonInterval`. Every method that `CarbonTimeZone` declares is forbidden (`toOffsetName()` takes the offset that the zone has at the present time), so only the methods of PHP's own `DateTimeZone` remain, such as `getName()` and `getOffset($instant)`. `CarbonInterval::toPeriod()`, `CarbonInterval::forHumans()`, `CarbonInterval::getSettings()`, `CarbonInterval::getLocalTranslator()`, `CarbonInterval::locale()`, and every method of `CarbonPeriod` are forbidden: a period that an interval builds starts at the present time, and the others expose or format the ambient locale.
  - The clock-, time-zone-, locale-, and filesystem-reading classes of the `intl` extension (`IntlCalendar`, `IntlGregorianCalendar`, `IntlDateFormatter`, `IntlTimeZone`, `ResourceBundle`) and ambient locale calls (`setlocale()`, `locale_get_default()`, `locale_set_default()`, `Locale::getDefault()`, `Locale::setDefault()`) are forbidden.
- **TIME-05** (review) Every instant in `Domain` and `Application` is in UTC with consistent precision across clock, events, database storage, and in-memory fakes. Prefer microsecond precision: `timestampTz(..., 6)` on PostgreSQL (configure `'timezone' => 'UTC'` on the `pgsql` connection **and** write explicit `+00:00` offsets such as `'Y-m-d H:i:s.u+00:00'` so instants never shift even if a session runs in another time zone), and `dateTime(..., 6)` with offset-less `'Y-m-d H:i:s.u'` on MySQL/MariaDB and SQLite so reloaded aggregates equal emitted instants without sub-second truncation. The clock adapter returns UTC. Persistence boundaries (Eloquent casts such as `UtcImmutableDatetime`, implementing `ComparesCastableAttributes` so precision-0 columns do not report falsely dirty, and query adapters) match a strict ISO/SQL timestamp regex and validate calendar bounds before parsing (rejecting empty strings, `'today'`, `'10:30'`, and impossible calendar dates like `'2026-02-30'`), parse timezone-free stored timestamps explicitly as UTC, normalize offset-bearing values to UTC, and wrap invalid values in `PersistenceFailure` (`ERR-04`) — never relying on PHP's default process timezone. `config('app.timezone')` is `'UTC'`: Laravel sets PHP's default time zone from it, and Eloquent writes `created_at`, `updated_at`, and other framework timestamps in that zone. A context model whose aggregate maps no such columns sets `$timestamps = false`. Entrypoints convert input to UTC and output to the zone the reader needs. See [`domains/TIME.md`](domains/TIME.md).

## Framework Bridges

Use these exact shapes. Do not design them again for a feature.

### Clock and event dispatcher

Laravel does not bind the PSR clock or the PSR event dispatcher. `SharedServiceProvider` binds these adapters:

```php
namespace App\Infrastructure\Shared\Time;

final readonly class SystemClock implements ClockInterface
{
    public function now(): DateTimeImmutable
    {
        return CarbonImmutable::now('UTC');
    }
}
```

```php
namespace App\Infrastructure\Shared\Events;

final readonly class LaravelEventDispatcher implements EventDispatcherInterface
{
    public function __construct(private Dispatcher $events) {}

    public function dispatch(object $event): object
    {
        $this->events->dispatch($event);

        return $event;
    }
}
```

`Dispatcher` is `Illuminate\Contracts\Events\Dispatcher`. Laravel already binds `Psr\Log\LoggerInterface`. Require `psr/clock` and `psr/event-dispatcher` explicitly in `composer.json`. Because `LaravelEventDispatcher` delegates to Laravel's dispatcher so `ShouldQueue` listeners and `Event::fake()` work natively, domain and integration events never implement PSR-14 `StoppableEventInterface`, and every listener declares `handle(): void` so no listener can suppress later listeners by returning `false` (`ENT-08`).

### Transactions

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

- **TXN-01** (arch) Only the single `TransactionBoundary` adapter under `app/Infrastructure/Shared/` opens, commits, or rolls back a database transaction (including implicit Eloquent `saveOrFail()` / `deleteOrFail()` — enforced by tests). A write use case opens its transaction through `TransactionBoundary`, never through `DB::`. A reviewer checks connection wiring and nesting: the adapter uses one explicit connection injected into and shared by every participating adapter, never retries after the underlying database transaction has already committed (for example, when an after-commit callback throws), and wraps raw `PDOException` / `QueryException` from begin/commit in `PersistenceFailure` (`ERR-04`). In production (`forbidNesting: true`), `TransactionBoundary` rejects an already-open transaction on its connection; `TestCase` suites using `RefreshDatabase` rebind `TransactionBoundary` with `forbidNesting: false`, while lock and `afterCommit` tests use `DatabaseTruncation` per `TEST-06`.
- **TXN-02** (review) The adapter runs up to `$attempts` attempts (`$attempts >= 1`; Laravel's default is `1`). Set a higher number and bounded jittered backoff (`$baseBackoffMs`) where deadlock retries are desired. Never retry when already inside an outer transaction (`transactionLevel() > 0` with `forbidNesting: false`): PostgreSQL serialization failures (`40001`) cannot recover via savepoints. Because `ERR-04` translates database exceptions before they leave a repository, the adapter classifies retryability before translation (`PersistenceFailure::$retryable` using Laravel's `DetectsConcurrencyErrors`), and `TransactionBoundary` retries both raw concurrency errors and retryable `PersistenceFailure` exceptions.
- **TXN-03** (review) One transaction changes at most one aggregate.
- **TXN-04** (review) Load or construct the aggregate inside the callback. Never load it before `run()` and change it inside. Every read then runs inside the transaction, and a retry starts from fresh state and records no event twice.
- **TXN-05** (review) No external input or output inside the callback: no HTTP request, no mail, no notification, and no call to `EventDispatcherInterface::dispatch()`.
- **TXN-06** (review) Authorize in two parts. Check what depends only on the actor before the transaction and before any lock. Check what depends on the loaded aggregate inside the transaction, immediately after loading. Where revocable membership or tenant permission must hold at mutation time (not merely at admission), re-read the membership fact on the transaction connection with a shared row lock (`sharedLock()` / `FOR SHARE`, blocking concurrent revocation without serializing concurrent reads/mutations by the same actor) in a consistent lock order.
- **TXN-07** (review) Code inside the callback never catches a database exception and continues. PostgreSQL rejects every later statement in that transaction (`25P02`). An adapter may catch a database exception only to throw a typed exception that leaves the callback (`ERR-04`).
- **TXN-08** (review) A scheduled or batch command reads the clock once, gets the target IDs through a read use case, and calls a write use case (or dispatches a job) for each aggregate. Each aggregate then has its own transaction.

### Events

Aggregate roots record domain events. Write use cases dispatch them after the transaction commits.

```php
namespace App\Domain\Shared;

abstract class AggregateRoot
{
    /** @var list<object> */
    private array $recordedEvents = [];

    protected function record(object $event): void
    {
        $this->recordedEvents[] = $event;
    }

    /** @return list<object> */
    public function releaseEvents(): array
    {
        $events = $this->recordedEvents;
        $this->recordedEvents = [];

        return $events;
    }
}
```

The aggregate method that changes state records the event:

```php
namespace App\Domain\Billing\Entities;

final class Invoice extends AggregateRoot
{
    public static function issue(InvoiceId $id, InvoiceNumber $number, CarbonImmutable $issuedAt): self
    {
        $invoice = new self($id, $number, InvoiceStatus::Issued, $issuedAt, null, 0);
        $invoice->record(new InvoiceIssued($id, $number, $issuedAt));

        return $invoice;
    }
}
```

The write use case follows `APP-08`:

```php
// App\Application\Billing\UseCases\IssueInvoice
public function execute(IssueInvoiceRequest $request): IssueInvoiceResult
{
    // 1. Authorize before the transaction. The port returns a fact; the policy decides.
    if (! $this->policy->mayIssue($this->access->roleOf($request->actor))) {
        throw new UnauthorizedAction('The actor may not issue invoices.');
    }

    // 2. Build value objects from scalars, and read the clock once.
    $number = new InvoiceNumber($request->number);
    $issuedAt = CarbonImmutable::instance($this->clock->now());

    // 3. Construct and save inside the transaction. Take the version from save().
    [$invoice, $version] = $this->transaction->run(function () use ($number, $issuedAt): array {
        $invoice = Invoice::issue($this->invoices->nextIdentity(), $number, $issuedAt);

        return [$invoice, $this->invoices->save($invoice)];
    });

    // 4. After the transaction returns, release and dispatch the recorded domain events.
    foreach ($invoice->releaseEvents() as $event) {
        $this->events->dispatch($event);
    }

    // 5. Dispatch the integration event inline with new. Other contexts need this fact.
    $this->events->dispatch(new InvoiceIssued(
        $this->eventIds->next(),
        $invoice->id()->value,
        $number->value,
        $issuedAt,
    ));

    return new IssueInvoiceResult($invoice->id()->value, $version);
}
```

Here `InvoiceIssued` is the integration event, `App\Application\Billing\Published\Events\InvoiceIssued`. The use case never names the domain event.

- **EVT-01** (arch) Construct every event inline with `new`: a domain event inside the `record()` call (`$this->record(new ...)` in an instance method, `$aggregate->record(new ...)` in a static factory), and an integration event inside the `dispatch()` or `Outbox::record()` call. Never build an event in a variable first. A reader and a static flow scanner can then find where each event is created.
- **EVT-02** (review) A write use case that saves an aggregate always releases its events, with the loop above, immediately after `TransactionBoundary::run()` returns. Note that on Tier 1, an exception thrown by `dispatch()` mid-loop leaves the aggregate committed while later events remain undispatched and turns the request into `500`; where partial dispatch or event loss is unacceptable, emit through the Tier 2 transactional outbox (`DUR-02`).
- **EVT-03** (arch) `Domain` and `Application` never call `event()` or static `Thing::dispatch()` / `dispatchSync()` / `dispatchIf()` / `dispatchUnless()` / `dispatchAfterResponse()`. `Domain` never imports a dispatcher.
- **EVT-04** (review) A use case does not put a job on a queue. It dispatches events that state what happened, and a listener decides how the reaction is delivered (`ENT-08`, `ENT-09`). Define a scheduling port in `Application/{Context}/Contracts` only when running at a set time is itself the business requirement, for example "send the payment reminder at 09:00".

### Delivery and Duplicate Events

- **DUR-01** (review) Tier 1, the default: the use case dispatches after the transaction returns, and a queued listener reacts. Note that even with Laravel's default `database` queue connection, post-commit dispatch is a second transaction (a crash between them drops the job); use `DUR-02` when event loss is unacceptable. Add `ShouldDispatchAfterCommit` wherever entrypoint or Infrastructure code dispatches inside a transaction (be aware that under `RefreshDatabase`, an outer test transaction holds `ShouldDispatchAfterCommit` jobs until rollback, so test those flows with `DatabaseTruncation`, `TEST-06`). For retryable create operations where a post-commit Tier 1 enqueue failure would leave the caller uncertain, accept a stable intent key (`APP-14`) or business identity so retries are safe.
- **DUR-02** (review) Tier 2, the transactional outbox: use it only when delivery of an integration event must survive a crash of the process or the queue broker. The outbox carries integration events only (`PUB-05`); a reaction inside one context that needs this durability reacts to an integration event of its own context. Do not build an outbox for a welcome email. The use case calls `$this->outbox->record(new ...)` inside `TransactionBoundary::run()`, in place of the dispatch after commit. The outbox row then commits with the aggregate, on the same database connection. Domain events still release and dispatch after commit.

  ```php
  namespace App\Application\Shared\Contracts;

  interface Outbox
  {
      public function record(IntegrationEvent $event): void;
  }
  ```

- **DUR-03** (review) An outbox table (`outbox_messages`) stores at minimum: UUIDv7 `id`, unique `event_id`, stable `event_type` (never the PHP class name), integer `payload_version`, JSON/JSONB `payload`, `occurred_at`, nullable `published_at`, `attempts`, `available_at` (for exponential backoff), nullable `claimed_until` (lease timestamp), nullable `last_error`, and nullable `dead_lettered_at`. It never stores PHP `serialize()`, because a class change breaks waiting rows. Keep decoders for prior payload versions until every pending row has drained, and prune published rows after the documented audit/replay window.
- **DUR-04** (review) The generic outbox adapter, the relay, and the relay command live in `Infrastructure/Shared/Outbox` (`INF-06`) and import only `IntegrationEvent` (never any context, `IMP-05`). Each context registers its own event codecs (stable type name, version, JSON encoder/decoder) from `{Context}ServiceProvider`. Multiple relay workers claim pending rows (`published_at IS NULL AND dead_lettered_at IS NULL AND available_at <= now AND (claimed_until IS NULL OR claimed_until < now)`) with `FOR UPDATE SKIP LOCKED` and a short lease — never a high-water-mark cursor over UUIDv7 timestamps, which skips slower earlier-timestamp commits under MVCC. The relay publishes rows with exponential backoff, marks `published_at` only after the broker confirms delivery, and moves poison-pill rows that exhaust max attempts to `dead_lettered_at` with an alert instead of blocking the queue.
- **DUR-05** (review) Both tiers can deliver one event more than once, and distinct events can arrive out of order. A consumer handles a repeat in one of two ways. First choice: the reaction is naturally idempotent (for example, an already-applied state transition is a no-op, or a projection compares aggregate revision so out-of-order replays never regress state). Otherwise the consumer use case calls the shared `ProcessedEvents` port inside its `TransactionBoundary`, with the event's `eventId`, and does nothing more when the port returns `false`. Retain deduplication rows through the documented retry and replay window:

  ```php
  namespace App\Application\Shared\Contracts;

  interface ProcessedEvents
  {
      public const int MAX_CONSUMER_LENGTH = 128;

      public const int MAX_EVENT_ID_LENGTH = 191;

      /** Returns true when the event is recorded for the first time, false when it was recorded before. */
      public function recordIfUnprocessed(string $consumer, string $eventId): bool;

      /** Removes a recorded marker after a definite external-delivery failure so the queue can retry. */
      public function forget(string $consumer, string $eventId): void;
  }
  ```

- **DUR-06** (review) The `ProcessedEvents` adapter writes to `processed_events` (respecting the connection's table prefix), which stores `(consumer, event_id, processed_at)` with a case-sensitive unique index on `(consumer, event_id)` matching `ProcessedEvents::MAX_CONSUMER_LENGTH` and `ProcessedEvents::MAX_EVENT_ID_LENGTH`, an index on `processed_at` for scheduled retention pruning (`INF-06`), and up-front non-empty bounded-byte key validation so neither engine can truncate them. On MySQL and MariaDB both key columns have a binary collation (`utf8mb4_bin`): with the default collation, two keys that differ only by case are one key. On PostgreSQL it uses `insertOrIgnore()`, which Laravel compiles to `INSERT ... ON CONFLICT DO NOTHING` with no conflict target, and checks that the result `=== 1`. On MySQL it never uses `INSERT IGNORE` (which suppresses truncation and other errors); it uses strict `INSERT ... ON DUPLICATE KEY UPDATE event_id = event_id` and checks affected rows `=== 1`. The MySQL connection must not set the found-rows option (`Pdo\Mysql::ATTR_FOUND_ROWS`, before PHP 8.4 `PDO::MYSQL_ATTR_FOUND_ROWS`): with it, the engine reports one affected row for a duplicate, and the adapter then reports a repeated event as new. It never reads first and then inserts, and never catches a unique-index error inside a transaction (`TXN-07`).
- **DUR-07** (review) A domain event has no `eventId`. A queued listener that reacts to a domain event is naturally idempotent, or its use case passes a key to `ProcessedEvents`. A two-part key (`aggregateId:transition`) is valid **only** for once-per-aggregate facts (such as invoice issuance). For repeatable transitions (such as reopen or reminder sent), include a stable occurrence discriminator (such as the committed revision plus an ordinal when one revision can record several such events) preserved on redelivery.
- **DUR-08** (review) External-output reactions (mail, notifications, webhooks, remote APIs) follow one of two paths depending on the provider:
  - **Provider accepts an idempotency key:** pass the event or occurrence key as the provider's idempotency key, call the provider outside `TransactionBoundary`, and rely on provider deduplication within its TTL (for money movement or replay windows exceeding the provider TTL, also keep local state/ledger records per [`domains/MONEY.md`](domains/MONEY.md)).
  - **Provider has no idempotency key:** record `ProcessedEvents` inside `TransactionBoundary`, then send after the transaction returns (`TXN-05`). Enforce **`queue.retry_after > worker --timeout > outbound client timeout`** so the outbound call times out inside PHP (giving the `catch` block a chance to run) before the worker is terminated, and so the queue does not redeliver the job concurrently while attempt 1 is still in flight. Note that simple marker-first delivery is **at-most-once across a hard process crash** (OOM kill or SIGKILL between committing the marker and completing the send): a redelivered job sees the committed marker and returns early. When a workflow cannot accept at-most-once loss on a hard crash, store leased `pending` (`claimed_at` / `attempt_token`) -> `sent` rows with an explicit expired-lease reconciliation job instead of a boolean marker. Call `ProcessedEvents::forget()` inside a nested `try`/`catch` (never masking the original send exception) on **definite, retryable pre-acceptance failures** (`PersistenceFailure` with `$retryable === true && $ambiguous === false`) — never on terminal errors (`ResourceNotFound`, `BusinessRuleViolation`, `UnauthorizedAction`, `InvalidArgumentException`, permanent HTTP 4xx / SMTP 5xx). For **ambiguous failures** (read timeout or socket drop after request transmission): choose per operation between **at-most-once reconciliation** (default for non-idempotent actions and the reference `NotifyCustomerOfIssuedInvoice`: keep the marker, log the uncertain delivery, and fail the queued job immediately via `$this->fail($e)` so a retry cannot silently return early as a false success) and **explicit at-least-once retry** (only when duplicate delivery is safe, calling `forget()` explicitly). When `forget()` itself throws, log that failure through `Psr\Log\LoggerInterface` and throw a non-retryable/ambiguous `PersistenceFailure` so the listener moves the job straight to `failed_jobs` for operator triage rather than retrying into a silent no-op. Retries happen only when the listener or job declares its attempts and backoff (`ENT-10`).

### Concurrency and Locking

- **LOCK-01** (review) Lock behavior depends on the production database engine and its isolation level. PostgreSQL defaults to Read Committed. MySQL defaults to Repeatable Read. SQLite ignores `lockForUpdate()`. State the engine and the isolation level in the repository's own documentation.
- **LOCK-02** (review) Use a row lock when writes compete for one aggregate. Declare it on the repository port as `findForUpdateById()` and implement it with `lockForUpdate()` inside `TransactionBoundary`. Take the lock before any read in the transaction that does not lock.
- **LOCK-03** (review) When a rule covers several rows of one aggregate (a capacity, a line-item limit), lock the parent row first. Then read the child rows with a separate query on the same connection, and only then rebuild the aggregate. On PostgreSQL at Read Committed, that read sees the latest committed child rows. On MySQL at Repeatable Read, also lock the child read (`lockForUpdate()` or `sharedLock()`), or run the transaction at Read Committed.
- **LOCK-04** (review) Use a version when a person edits from a screen that was loaded earlier. A versioned aggregate has an integer version:
  - `0` means not persisted. Every persisted row has `NOT NULL CHECK (version >= 1)` (backfill existing rows to `1` when adopting).
  - `reconstitute()` sets it and rejects any value `< 1` (repositories reject stored `< 1` as `PersistenceFailure`). `version()` returns it. No domain method changes it.
  - **Human edits from a loaded screen:** the Request DTO carries `expectedVersion`; the use case compares it with `version()` after record visibility and action permission checks (`AUTH-09`) and throws `StaleRevision::fromExpectedVersion(...)` (`$userSupplied = true`) when they differ. **System/background commands targeting latest state** (for example a scheduled job or queued listener) omit `expectedVersion`, acquire `findForUpdateById()`, re-check domain invariants on the locked row, and still bump `version` on `save()` so any human editing the old revision receives `409`.
  - `save()` inserts at version `1` when `version()` is `0` (checking Eloquent's boolean return value). Otherwise it runs `UPDATE ... SET ..., version = version + 1 WHERE <identity column> = ? AND version = ?` (adding `AND tenant_id = ?` in multi-tenant repos, `AUTH-08`) with explicitly mapped storage values and the loaded version, and throws `StaleRevision::fromConcurrentWrite(...)` (`$userSupplied = false`) when `0` rows change (including when another transaction concurrently deleted the row). `delete()` on a versioned aggregate applies the same `WHERE <identity column> = ? AND version = ?` guard and throws `StaleRevision::fromConcurrentWrite(...)` when `0` rows are deleted.
  - `save()` returns the new version. The Result DTO carries that return value. Nothing reads `version()` after `save()`.
  - The code never reloads and overwrites a newer change.
- **LOCK-05** (review) Mutual exclusion that is not a row lock belongs to the entrypoint:
  - Use `ShouldBeUnique` **only** when distinct pending requests for the same key may safely coalesce (be discarded before enqueue), or key it by the identity of the exact same intent.
  - When every dispatched command must execute serially, use `WithoutOverlapping` middleware configured to release and retry (with sufficient attempts), or `Cache::lock()` around the call, while retaining database concurrency checks. Add a lock port only when taking the lock is itself a business decision.

## Authorization, Tenancy, and Errors

- **AUTH-01** (review) `App\Application\Shared\DTOs\Actor` states who acts. It has three constructors and carries no role and no permission:

  ```php
  final readonly class Actor
  {
      private function __construct(
          public ActorKind $kind,
          public ?UserId $userId = null,
          public ?string $source = null,
      ) {}

      public static function user(UserId $userId): self
      {
          return new self(ActorKind::User, userId: $userId);
      }

      public static function system(string $source): self
      {
          if (trim($source) === '') {
              throw new InvalidArgumentException('A system actor must name its source.');
          }

          return new self(ActorKind::System, source: $source);
      }

      public static function guest(): self
      {
          return new self(ActorKind::Guest);
      }
  }
  ```

- **AUTH-02** (review) A guest is denied unless the use case permits guests explicitly. A system actor passes through the same policy as a user, resolved from a closed allowlist of trusted `$actor->source` names (never one undifferentiated role when a context has multiple system principals, and unknown sources resolve to no access). No kind of actor skips authorization.
- **AUTH-03** (arch) Every use case, read or write, authorizes. Its constructor guarantees a port that extends `App\Application\Shared\Contracts\AccessPort` (named type or intersection containing one), or the class carries `#[NoAuthorization(reason: '...')]` with a non-empty reason. `#[NoAuthorization]` never waives tenant isolation (`AUTH-08`).
- **AUTH-04** (review) An access port returns facts about the actor: a role, a membership, an ownership. It never returns "allowed" or "denied". Its adapter in `Infrastructure/{Context}/Access` reads those facts and restricts stored user-role lookups to user-assignable roles (a user row can never resolve to a reserved system role). When a repository supports **scoped API tokens** (such as Sanctum abilities), **delegated impersonation** (admin acting as user), or **time-bounded historical memberships**, model those as explicit facts (intersecting token abilities with role permissions so a read-only token never escalates to full user privileges, recording both the initiating actor and effective actor for audit logs, and stating whether historical record visibility depends on current membership or membership on the record's date).
- **AUTH-05** (review) An access policy is a domain service in `Domain/{Context}/Services`. It decides from the facts and the aggregate's state that the use case passes to it. It does no input or output.
- **AUTH-06** (review) A read use case passes an explicit visibility value (for example `InvoiceVisibility::All` or tenant/owner scope) to the query port. The use case gets that value from the policy. The query adapter turns it into SQL and decides nothing.
- **AUTH-07** (review) A Read DTO carries capability flags (for example `bool $canEdit`) so that a view needs no model. The use case computes each flag with the same policy that the write use case uses. A query port never returns a capability flag; where the Read DTO has flags, the port returns a `{Name}Row` and the use case builds the Read DTO.
- **AUTH-08** (review) In a multi-tenant repository, `TenantId` (`App\Domain\Shared\ValueObjects\TenantId`) is a field of the Request DTO, and `Actor` carries no tenant. The use case checks that the actor may act in that tenant. Pass the `TenantId` explicitly to repository and query port methods, Open Host Service methods, events, and jobs. Scope unique indexes as composite `(tenant_id, ...)` so one tenant cannot enumerate another tenant's business keys via `422` conflicts, include `WHERE tenant_id = ?` on conditional `save()`/`delete()` queries as defense in depth, and prefix every cache key with `TenantId` (`INF-11`). Never read the tenant from ambient state or from an Eloquent global scope: a queue worker and a console command have no HTTP request.
- **AUTH-09** (review) Separate coarse feature admission, record visibility, and action permission, and evaluate post-admission record checks in this exact precedence so callers cannot probe hidden records or versions (entrypoint syntactic input validation, such as malformed UUIDv7 route/form shapes, runs before invoking the use case per `ENT-07`): (1) coarse feature admission (`403 UnauthorizedAction`), (2) record existence and tenant/visibility scope — missing and out-of-scope records both throw `404 ResourceNotFound`, (3) record-level action permission (`403 UnauthorizedAction`), (4) optimistic `expectedVersion` match (`409 StaleRevision`), (5) semantic domain rule violation (`422 BusinessRuleViolation`).
- **AUTH-10** (review) Route middleware, Gates, and Policies are coarse guards at the entrypoint (for example `can:access-admin`). They are never the only check.
- **AUTH-11** (review) Business rules in `Domain` hold when entrypoint validation is bypassed.

- **ERR-01** (review) One map in `bootstrap/app.php` translates the shared exception types for HTTP. Suppress reporting on expected `4xx` domain rejections (`dontReport(BusinessRuleViolation::class)`) so routine validation outcomes do not flood error logs or Sentry; always report `DuplicateIdentity` and `PersistenceFailure`. For `BusinessRuleViolation`, expose its stable `errorCode()` (`DOM-15`) and a client-safe localized presentation message (`APP-12`, `ENT-14`) with a safe fallback when a translation key is missing (never leak raw `"errors.context.code"` keys to end users; back it with a test asserting every `BusinessRuleViolation` subclass maps to a nested key in `lang/en/errors.php`). On mixed guest/authenticated routes without `auth` middleware, translate a guest's denial to `401` when authentication is required rather than `403`:

  | Exception | Status | Report? |
  |---|---|---|
  | `App\Application\Shared\Exceptions\UnauthorizedAction` | `403` (or `401` for unauthenticated guests requiring login) | No |
  | `App\Application\Shared\Exceptions\ResourceNotFound` | `404` | No |
  | `App\Domain\Shared\Exceptions\StaleRevision` | `409` | No |
  | `App\Domain\Shared\Exceptions\BusinessRuleViolation` and its subclasses | `422` (with `errorCode()`) | No |
  | `App\Application\Shared\Exceptions\DuplicateIdentity` | `500` (or `409` for client-supplied IDs) | Yes |
  | `App\Application\Shared\Exceptions\PersistenceFailure` | `500` (optional `503` + `Retry-After` if transient) | Yes |

  ```php
  ->withExceptions(function (Exceptions $exceptions): void {
      $exceptions->dontReport([BusinessRuleViolation::class]);
      $exceptions->map(UnauthorizedAction::class, fn (UnauthorizedAction $e) => new AccessDeniedHttpException(previous: $e));
      $exceptions->map(ResourceNotFound::class, fn (ResourceNotFound $e) => new NotFoundHttpException(previous: $e));
      $exceptions->map(StaleRevision::class, fn (StaleRevision $e) => new ConflictHttpException(previous: $e));
      $exceptions->render(function (BusinessRuleViolation $e, Request $request) {
          $key = "errors.{$e->errorCode()}";
          $message = Lang::has($key) ? __($key) : __('errors.generic_business_rule');

          if ($request->expectsJson()) {
              return new JsonResponse(['code' => $e->errorCode(), 'message' => $message], 422);
          }

          return redirect()->back()->withInput()->withErrors(['domain' => $message]);
      });
  })
  ```

  (Replace `redirect()->back()` with a styled `422` error view for non-form GET requests or API-only apps, and note the intentional `['code', 'message']` JSON contract where it differs from Laravel's default `['message', 'errors']` validation payload.)

- **ERR-02** (review) A controller never catches these types. A Livewire component or a form controller may catch one `BusinessRuleViolation` subclass to show it as a localized field error keyed by its `errorCode()`.
- **ERR-03** (review) A console command returns a failure exit code when the use case throws one of these types, and prints which one.
- **ERR-04** (review) No framework or persistence exception crosses a port inward. Every adapter (repository, query, access, processed-events, notifier) translates expected business conflicts into domain exceptions and unexpected persistence or delivery failures into typed exceptions (such as `PersistenceFailure`, marking concurrency errors `$retryable = true` per `TXN-02` and keeping the original exception as `$previous`). An adapter identifies a violated unique index from `UniqueConstraintViolationException::$index` and `$columns`, never from a search of the exception message: that message contains the SQL text, which names every column of the row. A unique index that the adapter does not know becomes a `PersistenceFailure`, not a guess.

## Cross-Context Boundaries, Shared Kernel, and Data Ownership

### Relationships Between Contexts

Each relationship between contexts uses a pattern that Evans names.

- **CTX-01** (arch) **Published Language** — the types that a context lets other contexts import: everything in `Application/{Context}/Published`, and nothing else. A context never imports any other class of another context.
- **CTX-02** (arch) **Conformist** — a consumer that uses the provider's model as its own. This pattern is not permitted. The `Domain` and `Application` layers of a context never import a type of another context, including its Published Language. Only `Infrastructure/{Consumer}/Integrations` and `app/Listeners/{Consumer}` import another context's Published Language.
- **CTX-03** (review) **Open Host Service** — a service that a provider offers in the same form to every consumer. Here it is the provider's read interfaces (`PUB-07`).
- **CTX-04** (review) **Anticorruption Layer, for reads** — the consumer defines the narrow port that it needs in `Application/{Consumer}/Contracts` and implements it in `Infrastructure/{Consumer}/Integrations`. The adapter calls the provider's Open Host Service and maps the result into consumer DTOs. The provider's types then do not spread into the consumer.
- **CTX-05** (review) **Open Host Service (`CTX-03`) is the mandatory default** for cross-context reads inside the modular monolith. Direct read-only Query Builder table reads (`DB::table(...)`, never the provider's Eloquent models) inside `Infrastructure/{Consumer}/Integrations` are permitted **only** for: (1) Laravel or package tables such as `users`, (2) `legacy` contexts not yet offering an Open Host Service (`MAP-03`), or (3) documented cross-context reporting/search joins where an Open Host Service would force N+1 or unbounded in-memory joins. Record the exact consumed tables and columns in `CONTEXT_MAP.md` (`MAP-02`) and guard them with a consumer contract test.
- **CTX-06** (review) **Anticorruption Layer, for reactions and writes** — the publisher emits an integration event (listed in `CONTEXT_MAP.md`). The consumer subscribes with a reaction listener in `app/Listeners/{Consumer}`, which calls a consumer use case.
- **CTX-07** (review) A context never writes another context's tables. No Eloquent model and no entity crosses a context boundary.
- **CTX-08** (review) **Shared Kernel** — the types that every context shares: `app/Domain/Shared` and `app/Application/Shared`. Both stay small and stable, and neither depends on a context (`IMP-02`, `IMP-04`). The foundational shared types named by this standard (`AggregateRoot`, `BusinessRuleViolation`, `StaleRevision`, `UserId`, `TenantId`, `Actor`, `ActorKind`, `PageRequest`, `PageResult`, `TransactionBoundary`, `EventIdGenerator`, `IntegrationEvent`, `ProcessedEvents`, `AccessPort`, `Outbox`, `NoAuthorization`, `UnauthorizedAction`, `ResourceNotFound`, `PersistenceFailure`, `DuplicateIdentity`) are exempt from the two-context threshold and are added on first need. Any repository-specific business type enters `Shared` only when two contexts already use the same definition; record its consumers and split it back into context-local types if its invariants later diverge.

### Database and Schema Ownership

- **DATA-01** (review) Migrations stay in `database/migrations`.
- **DATA-02** (review) Every context-owned table has one owning context, and only that context writes it.
- **DATA-03** (review) The name of a new context-owned table starts with its context (`billing_invoices`, `ordering_orders`). Ownership is then visible in migrations and in raw SQL, where a namespace test cannot see it.
- **DATA-04** (review) These tables keep their names: Laravel's own tables (`users`, `sessions`, `cache`, `jobs`, `failed_jobs`, `job_batches`, `password_reset_tokens`), package tables, the shared tables `outbox_messages` and `processed_events`, and tables that existed before this rule.
- **DATA-05** (arch) `App\Models\User` stays at `app/Models/User.php`. A context-owned model lives in `app/Models/{Context}` (for example `App\Models\Billing\Customer`), so two contexts can each have a model with the same name. No Eloquent model lives outside `app/Models`.
- **DATA-06** (review) No Eloquent relationship and no SQL `FOREIGN KEY` constraint crosses between bounded contexts (so contexts can migrate, archive, or split independently). Use SQL `FOREIGN KEY` constraints strictly between tables owned by the same context (for example parent and child rows of one aggregate), and for references to Laravel's shared `users.uuid` platform table when appropriate. Refer to another context's record by its UUIDv7 ID and map via `CTX-04` / `CTX-05`.
- **DATA-07** (review) A new context-owned table has a UUIDv7 primary key named `id` (`$table->uuid('id')->primary()` — native 16-byte `uuid` on PostgreSQL; on MySQL/MariaDB give `char(36)` columns `->collation('ascii_bin')` so comparisons are case-sensitive and compact). A table that already has an auto-increment `id` keeps it for the database and for packages; `Domain` and `Application` never see it. Such a table gets a unique UUIDv7 column named `uuid`, which is the aggregate's identity. Roll it out without races: (1) add `uuid` as nullable, (2) deploy UUID-populating code on every writer (including bulk/import paths), (3) backfill existing rows resumably, (4) verify zero nulls and zero duplicates after old writers drain, (5) enforce NOT NULL and UNIQUE, then (6) cut readers over to `uuid`.
- **DATA-08** (review) The `users` table follows `DATA-07`. Modify the existing `App\Models\User` by adding Laravel's `HasUuids` trait with `public function uniqueIds(): array { return ['uuid']; }` while preserving its `$fillable`, `$hidden`, `$casts`, `Notifiable`, and package traits intact so Fortify registration and JSON serialization stay safe. Because `HasUuids` hooks Eloquent's `creating` model event, bulk inserts (`DB::table('users')->insert(...)`, `User::upsert(...)`) bypass it and must supply a UUIDv7 explicitly. `App\Domain\Shared\ValueObjects\UserId` holds `users.uuid`.
- **DATA-09** (review) `SoftDeletes` is for retention and recovery only. A business state such as cancelled, archived, or voided is a status enum or a timestamp on the aggregate.
- **DATA-10** (review) Factories and seeders create test and development data only. They may write tables directly. Application code never calls them.

### Subdomain Classification

Evans divides a system into three classes of subdomain and applies the full tactical patterns only to the first.

- **SUB-01** (review) Each context entry in `CONTEXT_MAP.md` states its class. A context with no stated class is `core`. The repository owner decides the class. Do not change a class as part of other work.

| ID | Class | Meaning | What the context needs |
|---|---|---|---|
| **SUB-02** (review) | `core` | The business rules that make the product different from other products. | Every rule in this document. |
| **SUB-03** (review) | `supporting` | Work that the product needs, with few business rules of its own (for example, settings or reference data). | Every rule in this document, with one exception. Where a write has no business rule beyond input shape, the use case may persist through a write port in `Application/{Context}/Contracts` whose name ends with `Writer` (keeping it outside the `APP-07` read allowlist) taking typed DTOs, with no aggregate. Keep optimistic locking (`LOCK-04`) on screen-edited records; emit no domain events (only Tier 1/2 integration events if another context needs the fact). When that write gains a business rule, add the aggregate. |
| **SUB-04** (review) | `generic` | A problem that a package or a Laravel feature already solves (for example, authentication, payments, or search). | Do not model it, and do not create `Domain` or `Application` directories for it. Use the package. Other contexts reach it through a consumer-owned port and an adapter in `Infrastructure/{Consumer}/Integrations`. `app/Actions/Fortify` is an example; leave it as the package provides it. |

`SUB-03` (simple supporting writes) and `DUR-08` (external-output reaction use cases) are the only exceptions to `APP-08`'s aggregate-mutation flow. The Dependency Rules, `ENT-01`, `AUTH-03`, the transaction rules, and the cross-context rules apply to `core` and `supporting` contexts alike.

### Context Registry (`CONTEXT_MAP.md`)

- **MAP-01** (review) `CONTEXT_MAP.md` at the repository root is the registry of bounded contexts. Read it before planning work on a context, and update it in the same change that alters a context.
- **MAP-02** (review) Each context entry states:
  - its status and its subdomain class;
  - its aggregates;
  - its Published Language: the integration events and the Open Host Service interfaces;
  - its consumed dependencies. Each one names the provider context, the form (`Open Host Service`, `integration event`, or `table read`), and the interface, event, or specific tables **and columns** that it consumes (so expand-and-contract migrations run consumer read contracts before renaming columns);
  - the next slice of work, in dependency order.
- **MAP-03** (review) A status is one of three values. `planned`: the entry exists and no code exists. `active`: code exists, and every rule and every architecture test applies. `legacy`: the code predates this standard; list its pre-standard paths in `tests/Unit/architecture-legacy.php` (`TEST-08`), and the only permitted change is to move it toward `active` (shrinking the list).

## Laravel Feature Index

This table adds no rule. It names the rules that govern each Laravel feature.

| Laravel feature | Where it is used | Rules |
|---|---|---|
| Service container | Everywhere, by constructor injection. Ports are bound to adapters in providers. | `INF-05`, `DOM-04` |
| Routing, middleware, signed URLs, throttling, route constraints | Entrypoints | `ENT-15`, `AUTH-10` |
| Route model binding | Not used (pass raw UUIDv7 strings, including for user targets) | `ENT-16` |
| Authentication (`auth`, Sanctum, Fortify, `App\Models\User`) | Entrypoints | `ENT-04`, `ENT-06`, `DATA-08`, `SUB-04` |
| Policies and Gates | Coarse guards at entrypoints | `AUTH-10`, `AUTH-03` |
| Form requests and validation rules | Entrypoints, for input shape | `ENT-07`, `ENT-12` |
| Facades and helper functions | Entrypoints and Infrastructure | `IMP-01` to `IMP-04` |
| Eloquent models | `app/Models`, used only by Infrastructure | `DATA-05`, `ENT-02`, `INF-03` |
| Eloquent casts and accessors | Infrastructure | `INF-04` |
| Eloquent local scopes | Inside repository and query adapters | `INF-08`, `PORT-06` |
| Eloquent global scopes | Only for mechanics with no ambient input | `INF-09`, `AUTH-08`, `DATA-09` |
| Model events and observers | Infrastructure reactions only | `INF-10`, `DOM-13` |
| Queues and jobs, `Bus::batch()`, `Concurrency` | Entrypoints and Infrastructure | `ENT-09`, `ENT-10`, `EVT-04`, `INF-07`, `LOCK-05` |
| Notifications and mail | Notifier adapters in Infrastructure. `Notifiable` on `App\Models\User` is permitted. | `ENT-11`, `ENT-08` |
| Task scheduler (`routes/console.php`) | Entrypoint. It runs commands that call use cases. | `TXN-08`, `INF-06` |
| Broadcasting | Projection listeners and channel callbacks | `ENT-08`, `ENT-17` |
| `Collection`, `Str`, `Arr` | Entrypoints and Infrastructure. A need for `Str::` in `Domain` usually means that a value object lacks a method. | `IMP-01` to `IMP-04` |
| HTTP client, Storage, Cache | Infrastructure, behind a port in `Application/{Context}/Contracts` | `INF-01`, `INF-11`, `INF-12`, `PORT-01` |
| Livewire | Entrypoint | `ENT-13`, `ENT-01` |
| API resources and Blade views | Entrypoints | `ENT-14`, `ENT-06` |
| Blade class components and view composers (`app/View`) | Entrypoints. One that needs data calls a read use case. | `ENT-14`, `IMP-08` |
| Localization | Entrypoints and views | `ENT-14`, `APP-12` |
| Factories and seeders | Test and development data only | `DATA-10` |
| Package actions (`app/Actions/Fortify`) | Left as the package provides them | `SUB-04` |

## Testing Strategy

- **TEST-01** (test) Domain tests (`tests/Unit/Domain/...`) run without the framework. They cover aggregates, value objects, and domain services, and they assert recorded events through `releaseEvents()`.
- **TEST-02** (test) Application tests (`tests/Unit/Application/...`) run use cases against in-memory fakes of the ports. The fakes live in `tests/Fakes/{Context}`, never in `app/`. The tests cover authorization, business rules, outcomes, and dispatched events.
- **TEST-03** (test) Contract tests (`tests/Feature/Infrastructure/...`) run the same suite against the in-memory fake and against the Eloquent adapter on the test database, so that a fake cannot differ from production behavior.
- **TEST-04** (test) Infrastructure tests (`tests/Feature/Infrastructure/...`) cover repository adapters, query adapters, casts, and external adapters.
- **TEST-05** (test) Entrypoint tests (`tests/Feature/Http/...`, `Livewire/...`, `Console/...`) cover routing, validation, the exception map of `ERR-01`, and the wiring from entrypoint to database.
- **TEST-06** (test) A lock test runs on the production database engine, with two independent connections, against rows that are committed. `RefreshDatabase` keeps every row inside one open transaction, so a second connection cannot see them; use `DatabaseTruncation` or `DatabaseMigrations` for these tests. SQLite cannot run them.
- **TEST-07** (test) Where a rule applies, a test proves its failure case: rollback when an outbox insert fails, a repeated event handled once, a stale version refused with `409`, and authorization of a console command or a job with an explicit `Actor`. Review every context with one question: can an import, an admin screen, or a retry make the database hold a state that the business rules forbid?
- **TEST-08** (arch) Every repository runs the architecture tests in [`reference/laravel-ddd/tests/Unit/ArchitectureTest.php`](reference/laravel-ddd/tests/Unit/ArchitectureTest.php), or a harness that enforces the same rules. The tests find the contexts from the directories under `app/Domain` and `app/Application`, so a new context is covered without an edit, and fail on undocumented top-level `app/` directories. For repositories migrating incrementally (`MAP-03`), list pre-standard paths (files or directories, from the repository root) in [`tests/Unit/architecture-legacy.php`](reference/laravel-ddd/tests/Unit/architecture-legacy.php), next to the baseline. The baseline exempts a listed path from every check and exempts nothing else: code that is not listed is still reported when it imports a listed class. The baseline fails as soon as a listed path no longer exists, so the list can only shrink. The list does not apply to PHPStan (`TEST-09`).
- **TEST-09** (phpstan) Every repository runs the PHPStan rules in [`reference/laravel-ddd/phpstan.neon`](reference/laravel-ddd/phpstan.neon) across all production `app/` directories at **PHPStan level 6 minimum** (level 8 recommended for greenfield `Domain` and `Application`; never leave production code at level 1, where unused injected `AccessPort` properties go unreported and `mixed` receivers bypass `disallowedMethodCalls`), exempting `tests/` fixtures from production-only construction rules such as `ENT-05`. Pest cannot detect PHP built-in functions, native I/O calls, randomness calls, superglobals, PHP's own I/O classes (such as `SplFileInfo`, `SplFileObject`, and the PDO classes), static calls on permitted classes, or `CarbonImmutable` method/property allowlists. The legacy list of `TEST-08` does not apply to PHPStan: for `legacy` code (`MAP-03`), record the existing findings in a PHPStan baseline file and remove each entry as the code migrates. Never widen `allowIn` or `allowExceptIn` for legacy code.
- **TEST-10** (review) Before you trust a new architecture test or PHPStan rule, plant a violation and see the check fail. In Pest, give each `arch()` expectation one target namespace, and skip the test with a message when that namespace has no directory: Pest passes such a test without checking anything. A Pest failure names the namespace and the forbidden import, not the file.

## Incremental Adoption Plan

Build the first bounded context completely, as the pattern for the repository. Keep `legacy` code working by listing it in `tests/Unit/architecture-legacy.php`, and shrink that list over time (`MAP-03`, `TEST-08`). For each new context, land its first passing vertical slice in one change with `CONTEXT_MAP.md` set to `active` (keep `planned` only before any code exists):

1. Record the context in `CONTEXT_MAP.md` with status `planned` and its subdomain class before starting implementation.
2. Add the Domain (aggregates, value objects, enums, services, events, repository ports) and Domain tests.
3. Add the Application (use cases, DTOs, ports) and Application tests against fakes, including denied-actor behavior tests proving protected ports are untouched (`AUTH-03`).
4. Add the Infrastructure adapters with contract tests, bind them in `{Context}ServiceProvider`, and register the provider in `bootstrap/providers.php`.
5. Add the entrypoints with entrypoint tests.
6. Run the architecture tests and PHPStan rules, and set the `CONTEXT_MAP.md` status to `active` in the same change that introduces the context's code.

## Companion Tooling

Repositories built on a LAD Stack Laravel starter kit may include `ddd:make:*` generators, an architecture test harness driven by `config/ddd.php`, `ContextMapTest.php`, and flow maps derived from code (`#[Flow]`, `#[FlowStep]`, `ddd:flows:export`, `ddd:flows:diff`). See [`LARAVEL_DDD_TOOLING.md`](LARAVEL_DDD_TOOLING.md) when those tools are present in the target repository.
