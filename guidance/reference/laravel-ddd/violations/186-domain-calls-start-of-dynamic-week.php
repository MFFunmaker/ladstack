<?php

// plant: app/Domain/Billing/ValueObjects/PlantedStartOfDynamic.php
// check: phpstan
// by: ddd.clock.locale
// rule: Domain must not call dynamic startOf('week'), which depends on the ambient locale (TIME-04)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use Carbon\CarbonImmutable;

final readonly class PlantedStartOfDynamic
{
    public static function begin(CarbonImmutable $instant): CarbonImmutable
    {
        return $instant->startOf('week');
    }
}
