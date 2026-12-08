<?php

// plant: app/Domain/Billing/ValueObjects/PlantedFirstWeekDay.php
// check: phpstan
// by: ddd.clock.property
// rule: Domain must not read locale-dependent CarbonImmutable::$firstWeekDay (TIME-04)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use Carbon\CarbonImmutable;

final readonly class PlantedFirstWeekDay
{
    public static function read(CarbonImmutable $instant): int
    {
        return $instant->firstWeekDay;
    }
}
