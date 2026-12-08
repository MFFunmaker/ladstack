<?php

// plant: app/Http/Controllers/Billing/PlantedQueriesUserModel.php
// check: phpstan
// by: ddd.entrypoint.userQuery
// rule: A controller queries App\Models\User directly

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use App\Models\User;

final class PlantedQueriesUserModel
{
    public function __invoke(): int
    {
        return User::query()->count();
    }
}
