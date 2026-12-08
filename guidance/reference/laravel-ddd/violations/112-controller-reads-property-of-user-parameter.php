<?php

// plant: app/Http/Controllers/Billing/PlantedReadsUserParameter.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: A controller reads a property other than uuid from a parameter of type App\Models\User

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use App\Models\User;

final class PlantedReadsUserParameter
{
    public function __invoke(?User $user): ?string
    {
        return $user?->email;
    }
}
