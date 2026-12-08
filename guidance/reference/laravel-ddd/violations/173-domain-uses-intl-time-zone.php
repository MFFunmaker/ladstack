<?php

// plant: app/Domain/Billing/Services/PlantedUsesIntlTimeZone.php
// check: phpstan
// by: ddd.clock.native
// rule: Domain never uses IntlTimeZone, which reads the default time zone (TIME-04)

declare(strict_types=1);

namespace App\Domain\Billing\Services;

use IntlTimeZone;

final readonly class PlantedUsesIntlTimeZone
{
    public function id(): string
    {
        return IntlTimeZone::createDefault()->getID();
    }
}
