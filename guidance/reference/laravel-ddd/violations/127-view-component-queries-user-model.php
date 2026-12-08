<?php

// plant: app/View/Components/Billing/PlantedUserCount.php
// check: phpstan
// by: ddd.entrypoint.userQuery
// rule: A class component in app/View queries App\Models\User

declare(strict_types=1);

namespace App\View\Components\Billing;

use App\Models\User;

final class PlantedUserCount
{
    public function count(): int
    {
        return User::query()->count();
    }
}
