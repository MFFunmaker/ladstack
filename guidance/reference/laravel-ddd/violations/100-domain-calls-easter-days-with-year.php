<?php

// plant: app/Domain/Billing/Planted/PlantedCallsEasterDaysWithYear.php
// check: phpstan
// expect: pass
// rule: Domain may call easter_days() with an explicit year

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsEasterDaysWithYear
{
    public function run(int $year): int
    {
        return easter_days($year);
    }
}
