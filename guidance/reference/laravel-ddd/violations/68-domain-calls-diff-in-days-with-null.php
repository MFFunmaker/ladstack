<?php

// plant: app/Domain/Billing/Planted/PlantedCallsDiffInDaysWithNull.php
// check: phpstan
// by: ddd.clock.implicitNow
// rule: Domain calls ->diffInDays(null), which falls back to the system clock

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsDiffInDaysWithNull
{
    public function ageInDays(CarbonImmutable $issuedAt): float
    {
        return $issuedAt->diffInDays(null);
    }
}
