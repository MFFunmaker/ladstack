<?php

// plant: app/Http/Controllers/Billing/PlantedUsesRootDbAlias.php
// check: pest
// by: entrypoints do not use the root alias
// rule: A controller uses the root facade alias \DB

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\JsonResponse;

final class PlantedUsesRootDbAlias
{
    public function __invoke(): JsonResponse
    {
        return new JsonResponse(['count' => \DB::table('billing_invoices')->count()]);
    }
}
