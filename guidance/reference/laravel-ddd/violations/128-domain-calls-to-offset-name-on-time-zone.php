<?php

// plant: app/Domain/Billing/Planted/PlantedReadsPresentOffset.php
// check: phpstan
// by: ddd.clock.returned
// rule: Domain calls toOffsetName() on the time zone that getTimezone() returns, which takes the offset at the present time

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedReadsPresentOffset
{
    public function run(CarbonImmutable $at): string
    {
        return $at->getTimezone()->toOffsetName();
    }
}
