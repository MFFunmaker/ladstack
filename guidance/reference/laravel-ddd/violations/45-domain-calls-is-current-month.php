<?php

// plant: app/Domain/Billing/Planted/PlantedCallsIsCurrentMonth.php
// check: phpstan
// by: ddd.clock.method
// rule: Domain calls ->isCurrentMonth(), a magic method of the isCurrent family

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsIsCurrentMonth
{
    public function isIssuedThisMonth(CarbonImmutable $issuedAt): bool
    {
        return $issuedAt->isCurrentMonth();
    }
}
