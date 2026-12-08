<?php

// plant: app/Http/Controllers/Billing/PlantedReadsUserEmail.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: A controller assigns $request->user() to a variable and reads a property other than uuid

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\Request;

final class PlantedReadsUserEmail
{
    public function __invoke(Request $request): string
    {
        $user = $request->user();

        return $user->email;
    }
}
