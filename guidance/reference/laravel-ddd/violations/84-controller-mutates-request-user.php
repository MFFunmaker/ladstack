<?php

// plant: app/Http/Controllers/Billing/PlantedMutatesRequestUser.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: A controller calls update() on $request->user()

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\Request;

final class PlantedMutatesRequestUser
{
    public function __invoke(Request $request): void
    {
        $request->user()->update(['name' => $request->string('name')->toString()]);
    }
}
