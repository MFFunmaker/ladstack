<?php

// plant: app/Http/Controllers/Billing/PlantedSelfReassignUserController.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist
// detail: ->email
// rule: Self-reassignment ($user = $user->email) still reports the disallowed User property read (ENT-06)

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\Request;

final readonly class PlantedSelfReassignUserController
{
    public function __invoke(Request $request): mixed
    {
        $user = $request->user();
        $user = $user->email;

        return $user;
    }
}
