<?php

// plant: app/Http/Controllers/Billing/PlantedImportsLegacyModel.php
// check: pest
// by: Http imports no context model
// legacy: app/Models/Billing/Invoice.php
// rule: A controller that is not in architecture-legacy.php imports a model that is in it

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use App\Models\Billing\Invoice;

final class PlantedImportsLegacyModel
{
    public function __invoke(): int
    {
        return Invoice::query()->count();
    }
}
