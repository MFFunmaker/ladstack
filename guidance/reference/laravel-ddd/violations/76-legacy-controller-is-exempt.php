<?php

// plant: app/Http/Controllers/Billing/PlantedLegacyController.php
// check: pest
// expect: pass
// legacy: app/Http/Controllers/Billing/PlantedLegacyController.php
// rule: A controller in architecture-legacy.php may still query the database and import a context model

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use App\Models\Billing\Invoice;
use Illuminate\Support\Facades\DB;

final class PlantedLegacyController
{
    public function __invoke(): int
    {
        return DB::table('billing_invoices')->count() + Invoice::query()->count();
    }
}
