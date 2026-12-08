<?php

// plant: app/Http/Controllers/Billing/PlantedOwnUserMethod.php
// check: pest
// expect: pass
// rule: A method named user() that a controller declares does not return the authenticated user

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

final class PlantedOwnUserMethod
{
    public function __invoke(): string
    {
        return $this->user()->name;
    }

    private function user(): object
    {
        return (object) ['name' => 'A fixed name'];
    }
}
