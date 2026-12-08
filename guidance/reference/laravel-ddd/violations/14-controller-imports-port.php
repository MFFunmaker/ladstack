<?php

// plant: app/Http/Controllers/Billing/PlantedImportsPort.php
// check: pest
// by: Http imports no port
// rule: A controller injects a query port instead of a use case

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use App\Application\Billing\Contracts\InvoiceQuery;
use Illuminate\Http\JsonResponse;

final class PlantedImportsPort
{
    public function __invoke(InvoiceQuery $invoices, string $invoiceId): JsonResponse
    {
        return new JsonResponse(['number' => $invoices->findRow($invoiceId)?->number]);
    }
}
