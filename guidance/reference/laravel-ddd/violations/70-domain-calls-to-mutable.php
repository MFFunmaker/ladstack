<?php

// plant: app/Domain/Billing/Planted/PlantedCallsToMutable.php
// check: phpstan
// by: ddd.clock.method
// rule: Domain converts CarbonImmutable to mutable Carbon via ->toMutable()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsToMutable
{
    public function mutable(CarbonImmutable $issuedAt): mixed
    {
        return $issuedAt->toMutable();
    }
}
