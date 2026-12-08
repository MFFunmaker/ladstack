<?php

// plant: app/Domain/Billing/ValueObjects/PlantedLocaleDefault.php
// check: phpstan
// by: ddd.io.function
// rule: Domain never calls Locale::getDefault() (TIME-04)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use Locale;

final readonly class PlantedLocaleDefault
{
    public static function current(): string
    {
        return Locale::getDefault();
    }
}
