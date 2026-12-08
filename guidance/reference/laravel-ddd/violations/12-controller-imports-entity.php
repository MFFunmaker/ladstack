<?php

// plant: app/Http/Controllers/Billing/PlantedImportsEntity.php
// check: pest
// by: Http imports no entity, value object, or domain service
// rule: A controller imports App\Domain\Billing\Entities\Invoice

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use App\Domain\Billing\Entities\Invoice;
use Illuminate\Http\JsonResponse;

final class PlantedImportsEntity
{
    public function show(Invoice $invoice): JsonResponse
    {
        return new JsonResponse(['number' => $invoice->number()->value]);
    }
}
