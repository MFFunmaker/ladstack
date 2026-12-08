<?php

// plant: app/Domain/Billing/Planted/PlantedCallsIsPast.php
// check: phpstan
// by: ddd.clock.method
// rule: Domain calls ->isPast() on a CarbonImmutable

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsIsPast
{
    public function isOverdue(CarbonImmutable $dueAt): bool
    {
        return $dueAt->isPast();
    }
}
