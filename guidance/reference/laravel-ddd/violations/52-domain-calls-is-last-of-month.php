<?php

// plant: app/Domain/Billing/Planted/PlantedCallsIsLastOfMonth.php
// check: phpstan
// expect: pass
// rule: Domain may call ->isLastOfMonth(), which does not read the clock

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsIsLastOfMonth
{
    public function closesTheMonth(CarbonImmutable $issuedAt): bool
    {
        return $issuedAt->isLastOfMonth();
    }
}
