<?php

// plant: app/Application/Billing/Planted/PlantedImportsDbFacade.php
// check: pest
// by: Application\Billing uses only its own context
// rule: Application imports Illuminate\Support\Facades\DB

declare(strict_types=1);

namespace App\Application\Billing\Planted;

use Illuminate\Support\Facades\DB;

final class PlantedImportsDbFacade
{
    public function count(): int
    {
        return DB::table('billing_invoices')->count();
    }
}
