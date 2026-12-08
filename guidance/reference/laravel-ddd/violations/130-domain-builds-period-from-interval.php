<?php

// plant: app/Domain/Billing/Planted/PlantedBuildsPeriod.php
// check: phpstan
// by: ddd.clock.returned
// rule: Domain calls toPeriod() on the interval that diffAsCarbonInterval() returns, which starts the period at the present time

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedBuildsPeriod
{
    public function run(CarbonImmutable $from, CarbonImmutable $to): object
    {
        return $from->diffAsCarbonInterval($to)->toPeriod();
    }
}
