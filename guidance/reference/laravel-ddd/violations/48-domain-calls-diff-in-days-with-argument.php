<?php

// plant: app/Domain/Billing/Planted/PlantedCallsDiffInDaysWithArgument.php
// check: phpstan
// expect: pass
// rule: Domain may call ->diffInDays() with an explicit instant

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsDiffInDaysWithArgument
{
    public function ageInDays(CarbonImmutable $issuedAt, CarbonImmutable $asOf): float
    {
        return $issuedAt->diffInDays($asOf);
    }
}
