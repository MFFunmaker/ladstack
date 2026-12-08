<?php

// plant: app/Domain/Billing/Planted/PlantedCallsEasterDaysWithoutYear.php
// check: phpstan
// by: ddd.clock.implicitNow
// rule: Domain calls easter_days() with no year, which uses the current year

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsEasterDaysWithoutYear
{
    public function run(): int
    {
        return easter_days();
    }
}
