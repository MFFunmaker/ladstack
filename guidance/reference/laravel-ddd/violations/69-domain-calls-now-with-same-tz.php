<?php

// plant: app/Domain/Billing/Planted/PlantedCallsNowWithSameTz.php
// check: phpstan
// by: ddd.clock.method
// rule: Domain calls ->nowWithSameTz() on a CarbonImmutable

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsNowWithSameTz
{
    public function current(CarbonImmutable $issuedAt): CarbonImmutable
    {
        return $issuedAt->nowWithSameTz();
    }
}
