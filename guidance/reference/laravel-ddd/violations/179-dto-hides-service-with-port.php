<?php

// plant: app/Application/Billing/DTOs/PlantedInvoiceManager.php
// check: pest
// by: DTOs hold no entity, context value object, or Eloquent model
// detail: must be public
// rule: A service class with private injected ports cannot hide in DTOs/ to bypass AUTH-03 (APP-05)

declare(strict_types=1);

namespace App\Application\Billing\DTOs;

use App\Application\Shared\Contracts\TransactionBoundary;
use App\Domain\Billing\Repositories\InvoiceRepository;

final readonly class PlantedInvoiceManager
{
    public function __construct(
        private InvoiceRepository $invoices,
        private TransactionBoundary $transactions,
    ) {}
}
