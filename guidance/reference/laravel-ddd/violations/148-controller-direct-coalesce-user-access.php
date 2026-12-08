<?php

// plant: app/Http/Controllers/Billing/PlantedDirectCoalesceUser.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: Direct dereference after coalesce ($request->user() ?? abort(401))->email is forbidden (ENT-06)

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\Request;

final class PlantedDirectCoalesceUser
{
    public function __invoke(Request $request): string
    {
        return ($request->user() ?? abort(401))->email;
    }
}
