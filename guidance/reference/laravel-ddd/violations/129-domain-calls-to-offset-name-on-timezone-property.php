<?php

// plant: app/Domain/Billing/Planted/PlantedReadsPresentOffsetOfProperty.php
// check: phpstan
// by: ddd.clock.returned
// rule: Domain calls toOffsetName() on the timezone property of a CarbonImmutable

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedReadsPresentOffsetOfProperty
{
    public function run(CarbonImmutable $at): string
    {
        return $at->timezone->toOffsetName();
    }
}
