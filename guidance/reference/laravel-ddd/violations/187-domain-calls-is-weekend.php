<?php

// plant: app/Domain/Billing/ValueObjects/PlantedIsWeekend.php
// check: phpstan
// by: ddd.clock.method
// rule: Domain must not call isWeekend(), which reads global mutable Carbon::getWeekendDays() (TIME-04)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use Carbon\CarbonImmutable;

final readonly class PlantedIsWeekend
{
    public static function check(CarbonImmutable $instant): bool
    {
        return $instant->isWeekend();
    }
}
