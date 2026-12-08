<?php

// plant: app/Application/Billing/UseCases/RecordAuditTrail.php
// check: pest
// expect: pass
// rule: Unrelated ->record($entry) calls and dispatching a variable holding releaseEvents() are permitted by EVT-01

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use App\Domain\Billing\Entities\Invoice;
use Psr\EventDispatcher\EventDispatcherInterface;

final readonly class RecordAuditTrail
{
    public function __construct(
        private BillingAccess $access,
        private EventDispatcherInterface $events,
    ) {}

    public function execute(object $audit, Invoice $invoice, string $entry): void
    {
        $audit->record($entry);
        $released = $invoice->releaseEvents();

        foreach ($released as $event) {
            $this->events->dispatch($event);
        }
    }
}
