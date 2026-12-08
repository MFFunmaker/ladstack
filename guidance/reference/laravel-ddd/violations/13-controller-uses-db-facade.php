<?php

// plant: app/Http/Controllers/Billing/PlantedUsesDbFacade.php
// check: pest
// by: Http reaches no database and no Infrastructure class
// rule: A controller uses the DB facade

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\JsonResponse;
use Illuminate\Support\Facades\DB;

final class PlantedUsesDbFacade
{
    public function __invoke(): JsonResponse
    {
        return new JsonResponse(['count' => DB::table('billing_invoices')->count()]);
    }
}
