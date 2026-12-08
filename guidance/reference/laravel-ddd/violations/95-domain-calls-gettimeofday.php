<?php

// plant: app/Domain/Billing/Planted/PlantedCallsGetTimeOfDay.php
// check: phpstan
// by: ddd.clock.function
// rule: Domain calls gettimeofday()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsGetTimeOfDay
{
    public function run(): float
    {
        return gettimeofday(true);
    }
}
