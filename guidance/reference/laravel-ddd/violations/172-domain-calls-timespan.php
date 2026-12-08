<?php

// plant: app/Domain/Billing/Services/PlantedCallsTimespan.php
// check: phpstan
// by: ddd.clock.method
// rule: Domain never calls locale-dependent CarbonImmutable::timespan() (TIME-04, ENT-14)

declare(strict_types=1);

namespace App\Domain\Billing\Services;

use Carbon\CarbonImmutable;

final readonly class PlantedCallsTimespan
{
    public function describe(CarbonImmutable $from, CarbonImmutable $to): string
    {
        return $from->timespan($to);
    }
}
