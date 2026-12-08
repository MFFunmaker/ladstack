<?php

// plant: app/Http/Controllers/Billing/PlantedCallsAuthId.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: Entrypoints never call auth()->id(), which leaks auto-increment users.id (ENT-06, DATA-08)

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

final class PlantedCallsAuthId
{
    public function __invoke(): mixed
    {
        return auth()->id();
    }
}
