<?php

// plant: app/Domain/Billing/ValueObjects/PlantedStartOfWeek.php
// check: phpstan
// by: ddd.clock.locale
// rule: Domain must pass an explicit week-start day to startOfWeek() instead of reading the ambient locale (TIME-04)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use Carbon\CarbonImmutable;

final readonly class PlantedStartOfWeek
{
    public static function begin(CarbonImmutable $instant): CarbonImmutable
    {
        return $instant->startOfWeek();
    }
}
