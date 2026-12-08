<?php

// plant: app/Jobs/Billing/PlantedReadsUserProperty.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: A job holds a property of type App\Models\User and reads a property other than uuid from it

declare(strict_types=1);

namespace App\Jobs\Billing;

use App\Models\User;

final class PlantedReadsUserProperty
{
    public function __construct(private readonly User $user) {}

    public function handle(): string
    {
        return $this->user->email;
    }
}
