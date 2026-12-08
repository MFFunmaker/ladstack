<?php

// plant: app/Http/Controllers/Billing/PlantedRequestFacadeUser.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: Reading a property other than uuid via Request::user() is forbidden (ENT-06)

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Support\Facades\Request;

final class PlantedRequestFacadeUser
{
    public function __invoke(): string
    {
        return Request::user()->email;
    }
}
