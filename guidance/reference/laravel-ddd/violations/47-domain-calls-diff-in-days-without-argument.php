<?php

// plant: app/Domain/Billing/Planted/PlantedCallsDiffInDaysWithoutArgument.php
// check: phpstan
// by: ddd.clock.implicitNow
// rule: Domain calls ->diffInDays() with no argument

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsDiffInDaysWithoutArgument
{
    public function ageInDays(CarbonImmutable $issuedAt): float
    {
        return $issuedAt->diffInDays();
    }
}
