<?php

// plant: app/Http/Controllers/Billing/PlantedImportsDomainEvent.php
// check: pest
// by: Http imports no domain event
// rule: A controller imports a domain event

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use App\Domain\Billing\Events\InvoiceIssued;

final class PlantedImportsDomainEvent
{
    public function describe(InvoiceIssued $event): string
    {
        return $event->issuedAt->toIso8601String();
    }
}
