<?php

// plant: app/Domain/Billing/Services/PlantedCallsIntervalForHumans.php
// check: phpstan
// by: ddd.clock.returned
// rule: Domain never calls locale-dependent CarbonInterval::forHumans() (TIME-04, ENT-14)

declare(strict_types=1);

namespace App\Domain\Billing\Services;

use Carbon\CarbonImmutable;

final readonly class PlantedCallsIntervalForHumans
{
    public function describe(CarbonImmutable $from, CarbonImmutable $to): string
    {
        return $from->diffAsCarbonInterval($to)->forHumans();
    }
}
