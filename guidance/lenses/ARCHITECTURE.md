---
name: ARCHITECTURE
applies: Code in the domain, application, or infrastructure layers, ports and contracts, or anything that crosses a bounded context.
paths: [app/Domain/**, app/Application/**, app/Infrastructure/**, app/Providers/**, app/Models/**, app/Http/**, app/Livewire/**, app/View/**, app/Console/**, app/Jobs/**, app/Listeners/**, app/Rules/**, app/Policies/**, app/Events/**, routes/**, resources/views/**, LARAVEL_DDD_OVERRIDES.md]
pairsWith: [AUDIT, REVIEW_AND_FIX, FEATURE_IMPLEMENTATION]
---

# Architecture boundaries

LAD Stack's bundled [`LARAVEL_DDD_ARCHITECTURE.md`](../LARAVEL_DDD_ARCHITECTURE.md) is the authority. It states each rule once, with an ID. A repository changes a rule only through `LARAVEL_DDD_OVERRIDES.md` at its root; read that file when it exists. A repository that still has its own full `LARAVEL_DDD_ARCHITECTURE.md` follows that copy in place of the bundled document.

The points below name the rules to check. Where a point and a rule differ, the rule applies.

- `Domain` and `Application` import only what their allowlists permit (`IMP-01` to `IMP-04`): no `Illuminate\*` class, no Laravel helper function, no facade or root alias, no other vendor package, no model, and no entrypoint class.
- `Domain` never imports `Application`, a dispatcher, a logger, or a clock (`IMP-01`, `TIME-01`). Dependencies point inward.
- Neither layer reads the system clock or uses a date-time type other than `CarbonImmutable` (`TIME-03`, `TIME-04`).
- Port and contract signatures name no framework type and stay stable (`PORT-02` to `PORT-06`).
- A context imports nothing of another context except its Published Language, and only in `Infrastructure/{Consumer}/Integrations` and `app/Listeners/{Consumer}` (`CTX-01`, `CTX-02`, `IMP-05`, `IMP-06`). `Infrastructure\Shared` imports no context (`IMP-05`, `DUR-04`). A context's Published Language holds no Domain type of its own context (`PUB-04`). It never imports another context's models and never writes another context's tables (`CTX-05`, `CTX-07`).
- Driving handlers (controllers — preferring class handlers over route closures, Livewire components, business console commands, jobs, reaction listeners) build an `Actor`, map validated input to a Request DTO, and call a use case, for reads and for writes (`ENT-01`, `ENT-04`, `ENT-07`). Multi-context screen composition lives in root controllers or Livewire screens; context-scoped `Http/Controllers/{Context}` and `Http/Requests/{Context}` stay within one context (`ENT-01`, `IMP-08`). The files that support them (Blade views, form requests, validation rules in `app/Rules`, transport-only middleware) add no use-case call of their own (`ENT-01`). A class component or a view composer in `app/View` that needs data calls a read use case (`ENT-14`).
- No entrypoint file of either kind calls a port or a repository. A projection listener is no exception: it dispatches one broadcast event that it builds only from the event's payload, and it reads no data (`ENT-08`). Entrypoints import `App\Models\User` only to read `$request->user()->uuid`, and take nothing else from the authenticated user except a gate method as a coarse guard (`ENT-06`, never reading `auth()->id()`, querying, or mutating `User`). They import no other model, and from `Domain` import only what `ENT-03` permits (`ENT-02`, `IMP-08`). The architecture tests apply these rules to `app/` (including `app/View`, `app/Policies`, `app/Events`, `app/Mail`, and `app/Notifications`), to route files, and to Blade views.
- Every use case authorizes (`AUTH-03`). Route middleware and Policies are coarse guards (`AUTH-10`). Only `TransactionBoundary` opens a database transaction (`TXN-01`).
- Adapters translate and decide nothing (`INF-02`).
- `Shared` holds only the foundational shared types named in `CTX-08` (exempt from the two-context threshold) plus repository-specific business types that two contexts already share (`CTX-08`).

When checking:

- Read the imports and helper calls of every in-scope file in those layers against the Dependency Rules, and the method signatures of every port. Don't skip files that "probably follow the pattern."
- Confirm that `Domain` never reaches upward into `Application`, that each cross-context dependency goes through `Shared`, a consumer-owned port, or the provider's Published Language, and that no `Domain` or `Application` class imports another context's Published Language.
- For deleted classes, search for references that remain.
- Cite the ID of the rule that each violation breaks. A real concern with no rule is "drift without codified rule," not a violation.
- Treat a temporary bridge or migration shim as a violation unless the repository's `LARAVEL_DDD_OVERRIDES.md`, its shrinking `tests/Unit/architecture-legacy.php` allowlist, or a repository-owned full `LARAVEL_DDD_ARCHITECTURE.md` explicitly authorizes it (an inline code comment alone never excuses a violation).
