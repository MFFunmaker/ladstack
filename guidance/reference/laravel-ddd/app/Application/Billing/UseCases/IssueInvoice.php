<?php

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Billing\DTOs\IssueInvoiceRequest;
use App\Application\Billing\DTOs\IssueInvoiceResult;
use App\Application\Billing\Published\Events\InvoiceIssued;
use App\Application\Shared\Contracts\EventIdGenerator;
use App\Application\Shared\Contracts\TransactionBoundary;
use App\Application\Shared\Exceptions\UnauthorizedAction;
use App\Domain\Billing\Entities\Invoice;
use App\Domain\Billing\Repositories\InvoiceRepository;
use App\Domain\Billing\Services\InvoiceAccessPolicy;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use Carbon\CarbonImmutable;
use Psr\Clock\ClockInterface;
use Psr\EventDispatcher\EventDispatcherInterface;

/**
 * Write use case: issues a new invoice.
 */
final readonly class IssueInvoice
{
    public function __construct(
        private InvoiceRepository $invoices,
        private BillingAccess $access,
        private InvoiceAccessPolicy $policy,
        private TransactionBoundary $transaction,
        private EventDispatcherInterface $events,
        private EventIdGenerator $eventIds,
        private ClockInterface $clock,
    ) {}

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
}
