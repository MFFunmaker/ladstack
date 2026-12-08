<?php

// plant: app/Http/Controllers/Billing/PlantedReadsUserByArrayAccess.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: A controller reads an attribute of $request->user() with array access

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\Request;

final class PlantedReadsUserByArrayAccess
{
    public function __invoke(Request $request): string
    {
        return $request->user()['email'];
    }
}
