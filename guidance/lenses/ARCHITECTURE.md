---
name: ARCHITECTURE
applies: Code in the domain, application, or infrastructure layers, ports and contracts, or anything that crosses a bounded context.
paths: [app/Domain/**, app/Application/**, app/Infrastructure/**, app/Providers/**]
pairsWith: [AUDIT, REVIEW_AND_FIX, FEATURE_IMPLEMENTATION]
---

# Architecture boundaries

The repository's `LARAVEL_DDD_ARCHITECTURE.md` — or LAD Stack's bundled [`LARAVEL_DDD_ARCHITECTURE.md`](../LARAVEL_DDD_ARCHITECTURE.md) when the repository does not provide its own — is the authority and holds the full forbidden-import matrix. These rules always hold:

- Domain and Application code never imports or exposes framework or transport types: `Illuminate\*` (including `Collection` and `Request`), `Livewire\*`, Eloquent models and `App\Models\*`, `App\Http\*`, `App\Infrastructure\*`, `UploadedFile`, Form Requests, console input, or responses, and never calls ambient framework helpers (`now()`, `today()`, `auth()`, `config()`, `event()`, `dispatch()`, `app()`, `resolve()`, `collect()`). It uses native types, value objects, DTOs, and permitted PSR interfaces (`Psr\Clock`, `Psr\EventDispatcher`, plus `Psr\Log` in Application only).
- `Domain` never imports `Application` or `Psr\Log`. Dependencies point strictly inward.
- Port and contract signatures stay framework-agnostic and stable.
- Cross-context seams are consumer-owned: contexts talk through `Domain/Shared` primitives, consumer-owned ports in `Application/{Consumer}/Contracts` (implemented read-only in `Infrastructure/{Consumer}/Integrations`), or published integration events — never through another context's `Domain` or `Application\UseCases` classes, and never by writing another context's tables.
- Entrypoints (controllers, Livewire components, route closures, jobs, commands, listeners, Blade templates) map input to a use-case DTO and call an Application use case (both read and write). They never call `Contracts/*` query ports or `Repositories/*` directly, and never hold business rules. Authorization is enforced inside the use case, with route gates and Policies as coarse edge guards.
- Infrastructure adapters adapt. They don't own policy.
- Shared kernel code holds only concepts every context shares.

When checking:

- Read the imports and helper calls of every in-scope file in those layers against the matrix, and the method signatures of every port. Don't skip files that "probably follow the pattern."
- Confirm that `Domain` never reaches upward into `Application`, and that each cross-context dependency goes through `Shared`, a consumer-owned port, or a published integration event.
- For deleted classes, search for references that remain.
- Cite the rule each violation breaks. A real concern with no codified rule is "drift without codified rule," not a violation.
- Treat a temporary bridge or migration shim as a violation unless the code or a governing doc says otherwise.
