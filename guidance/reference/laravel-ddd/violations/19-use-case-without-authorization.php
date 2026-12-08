<?php

// plant: app/Application/Billing/UseCases/PlantedWithoutAuthorization.php
// check: pest
// by: every use case injects an access port or carries #[NoAuthorization]
// rule: A use case has no access port and no #[NoAuthorization] attribute

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\InvoiceNotifier;

final class PlantedWithoutAuthorization
{
    public function __construct(private readonly InvoiceNotifier $notifier) {}

    public function execute(string $invoiceId): void
    {
        $this->notifier->invoiceIssued($invoiceId);
    }
}
