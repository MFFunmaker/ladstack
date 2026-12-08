<?php

// plant: app/Http/Controllers/Billing/PlantedMutatesUserAfterCoalesce.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: A controller assigns $request->user() ?? abort(401) to a variable and calls update() on it

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\Request;

final class PlantedMutatesUserAfterCoalesce
{
    public function __invoke(Request $request): void
    {
        $user = $request->user() ?? abort(401);

        $user->update(['name' => $request->string('name')->toString()]);
    }
}
