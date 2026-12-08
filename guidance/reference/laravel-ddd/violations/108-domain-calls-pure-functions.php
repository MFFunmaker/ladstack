<?php

// plant: app/Domain/Billing/Planted/PlantedCallsPureFunctions.php
// check: phpstan
// expect: pass
// rule: Domain may call pure functions whose names resemble forbidden ones

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsPureFunctions
{
    public function run(string $path, string $email): bool
    {
        return dirname($path) !== '' && filter_var($email, FILTER_VALIDATE_EMAIL) !== false && checkdate(2, 29, 2028) && date_parse('2026-01-15')['year'] === 2026;
    }
}
