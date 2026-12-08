<?php

// plant: app/Http/Controllers/Billing/PlantedReadsProviderUser.php
// check: pest
// expect: pass
// rule: A call named user() on a facade other than Auth does not return the authenticated user

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Laravel\Socialite\Facades\Socialite;

final class PlantedReadsProviderUser
{
    public function __invoke(): string
    {
        return Socialite::driver('github')->user()->getEmail();
    }
}
