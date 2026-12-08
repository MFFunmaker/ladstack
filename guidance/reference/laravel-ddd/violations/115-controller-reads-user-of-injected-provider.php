<?php

// plant: app/Http/Controllers/Billing/PlantedReadsInjectedProviderUser.php
// check: pest
// expect: pass
// rule: A call named user() on an injected object that is not the request does not return the authenticated user

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Laravel\Socialite\Contracts\Factory;

final class PlantedReadsInjectedProviderUser
{
    public function __invoke(Factory $socialite): string
    {
        return $socialite->driver('github')->user()->getEmail();
    }
}
