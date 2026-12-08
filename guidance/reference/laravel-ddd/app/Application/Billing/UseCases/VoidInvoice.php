<?php

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Billing\DTOs\VoidInvoiceRequest;
use App\Application\Billing\DTOs\VoidInvoiceResult;
use App\Application\Shared\Contracts\TransactionBoundary;
use App\Application\Shared\Exceptions\ResourceNotFound;
use App\Application\Shared\Exceptions\UnauthorizedAction;
use App\Domain\Billing\Repositories\InvoiceRepository;
use App\Domain\Billing\Services\InvoiceAccessPolicy;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Shared\Exceptions\StaleRevision;
use Carbon\CarbonImmutable;
use Psr\Clock\ClockInterface;
use Psr\EventDispatcher\EventDispatcherInterface;

/**
 * Write use case: voids an invoice that the actor loaded at a known version.
 */
final readonly class VoidInvoice
{
    public function __construct(
        private InvoiceRepository $invoices,
        private BillingAccess $access,
        private InvoiceAccessPolicy $policy,
        private TransactionBoundary $transaction,
        private EventDispatcherInterface $events,
        private ClockInterface $clock,
    ) {}

    public function execute(VoidInvoiceRequest $request): VoidInvoiceResult
    {
        // Actor-level authorization runs before the transaction and before any lock.
        if (! $this->policy->mayVoid($this->access->roleOf($request->actor))) {
            throw new UnauthorizedAction('The actor may not void invoices.');
        }

        $invoiceId = InvoiceId::fromString($request->invoiceId);
        $voidedAt = CarbonImmutable::instance($this->clock->now());

        [$invoice, $version] = $this->transaction->run(function () use ($request, $invoiceId, $voidedAt): array {
            // Load inside the transaction, with the lock, before any other read.
            $invoice = $this->invoices->findForUpdateById($invoiceId)
                ?? throw new ResourceNotFound('The invoice does not exist.');

            // Refuse an edit that was made from an older version (AUTH-09, LOCK-04).
            if ($invoice->version() !== $request->expectedVersion) {
                throw StaleRevision::fromExpectedVersion('The invoice changed after it was loaded.');
            }

            $invoice->void($voidedAt);

            return [$invoice, $this->invoices->save($invoice)];
        });

        foreach ($invoice->releaseEvents() as $event) {
            $this->events->dispatch($event);
        }

        // The result carries the version that save() returned, not $invoice->version().
        return new VoidInvoiceResult($invoice->id()->value, $version);
    }
}
