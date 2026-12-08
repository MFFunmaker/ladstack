# Context Map

Registry of bounded contexts for the Laravel + DDD reference implementation (`MAP-01`, `MAP-02`, `MAP-03`).

## Billing

- **Status:** `active`
- **Subdomain class:** `core`
- **Aggregates:** `Invoice` (`App\Domain\Billing\Entities\Invoice`)
- **Published Language:**
  - Integration events: `App\Application\Billing\Published\Events\InvoiceIssued`
  - Open Host Service: none
- **Consumed dependencies:** none. `DatabaseBillingAccess` reads the context's own table `billing_role_assignments` (`user_uuid`, `role`). `user_uuid` holds the value of `users.uuid` as an identity; Billing reads no row of `users`.
- **Next:** Add `ListInvoices` with `PageRequest` / `PageResult`.

## Ordering

- **Status:** `active`
- **Subdomain class:** `core`
- **Aggregates:** none yet (minimal fixture context for cross-context enforcement controls)
- **Published Language:**
  - Integration events: `App\Application\Ordering\Published\Events\OrderPlaced`
  - Open Host Service: none
- **Consumed dependencies:** none
- **Next:** Model `Order` aggregate when Ordering features are implemented.
