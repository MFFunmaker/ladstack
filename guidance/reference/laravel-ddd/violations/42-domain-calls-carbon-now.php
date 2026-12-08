<?php

// plant: app/Domain/Billing/Planted/PlantedCallsCarbonNow.php
// check: phpstan
// by: ddd.clock.static
// rule: Domain calls CarbonImmutable::now()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsCarbonNow
{
    public function isOverdue(CarbonImmutable $dueAt): bool
    {
        return $dueAt->lessThan(CarbonImmutable::now());
    }
}
