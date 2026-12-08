<?php

// plant: app/Http/Controllers/Billing/PlantedReadsUserThroughCopy.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: A controller assigns $request->user() ?: abort(401) to a variable, copies the variable, and reads a property other than uuid from the copy

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\Request;

final class PlantedReadsUserThroughCopy
{
    public function __invoke(Request $request): string
    {
        $user = $request->user() ?: abort(401);
        $same = $user;

        return $same->email;
    }
}
