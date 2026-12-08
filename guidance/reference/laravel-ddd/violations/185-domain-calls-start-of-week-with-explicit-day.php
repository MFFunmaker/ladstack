<?php

// plant: app/Domain/Billing/ValueObjects/PlantedExplicitStartOfWeek.php
// check: phpstan
// expect: pass
// rule: Domain may call startOfWeek() with an explicit non-null int (such as WeekDay::Monday->value or 1) (TIME-04)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use Carbon\CarbonImmutable;
use Carbon\WeekDay;

final readonly class PlantedExplicitStartOfWeek
{
    public static function mondayInt(CarbonImmutable $instant): CarbonImmutable
    {
        return $instant->startOfWeek(1);
    }

    public static function mondayEnumValue(CarbonImmutable $instant): CarbonImmutable
    {
        return $instant->startOfWeek(WeekDay::Monday->value);
    }
}
