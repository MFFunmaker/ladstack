<?php

// plant: app/Http/Controllers/Billing/PlantedPlainController.php
// check: pest
// by: every path in architecture-legacy.php still exists
// legacy: app/Http/Controllers/Removed
// rule: architecture-legacy.php lists a path that no longer exists

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

final class PlantedPlainController
{
    public function __invoke(): string
    {
        return 'ok';
    }
}
