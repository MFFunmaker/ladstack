<?php

// plant: app/Http/Controllers/Billing/PlantedAssignsUserUuid.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: Entrypoints never assign to $request->user()->uuid (ENT-06)

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\Request;

final class PlantedAssignsUserUuid
{
    public function __invoke(Request $request): void
    {
        $request->user()->uuid = '01900000-0000-7000-8000-000000000001';
    }
}
