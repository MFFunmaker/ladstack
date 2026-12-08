<?php

// plant: app/Application/Billing/UseCases/ShowPlantedNotifyingRead.php
// check: pest
// by: a read use case injects no transaction, no dispatcher, and no repository
// rule: A read use case injects a side-effect notifier port

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Billing\Contracts\InvoiceNotifier;

final class ShowPlantedNotifyingRead
{
    public function __construct(
        private readonly BillingAccess $access,
        private readonly InvoiceNotifier $notifier,
    ) {}

    public function execute(): void
    {
        $this->notifier->invoiceIssued('01900000-0000-7000-8000-000000000001');
    }
}
