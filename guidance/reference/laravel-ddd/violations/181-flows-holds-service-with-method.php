<?php

// plant: app/Application/Billing/Flows/PlantedFlow.php
// check: pest
// by: Contracts directories hold interfaces only
// detail: Flows hold metadata only
// rule: Flows directories hold metadata only and cannot reference repositories or declare public methods (DIR-03, AUTH-03)

declare(strict_types=1);

namespace App\Application\Billing\Flows;

use App\Domain\Billing\Repositories\InvoiceRepository;

final readonly class PlantedFlow
{
    public function __construct(private InvoiceRepository $invoices) {}

    public function run(): void {}
}
