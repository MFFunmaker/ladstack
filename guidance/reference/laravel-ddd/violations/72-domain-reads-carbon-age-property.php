<?php

// plant: app/Domain/Billing/Planted/PlantedReadsCarbonAge.php
// check: phpstan
// by: ddd.clock.property
// rule: Domain reads $issuedAt->age on a CarbonImmutable

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedReadsCarbonAge
{
    public function yearsOld(CarbonImmutable $issuedAt): int
    {
        return $issuedAt->age;
    }
}
