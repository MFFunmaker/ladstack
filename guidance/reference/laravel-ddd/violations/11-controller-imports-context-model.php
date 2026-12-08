<?php

// plant: app/Http/Controllers/Billing/PlantedImportsContextModel.php
// check: pest
// by: Http imports no context model
// rule: A controller imports App\Models\Billing\Invoice

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use App\Models\Billing\Invoice;
use Illuminate\Http\JsonResponse;

final class PlantedImportsContextModel
{
    public function __invoke(Invoice $invoice): JsonResponse
    {
        return new JsonResponse(['number' => $invoice->number]);
    }
}
