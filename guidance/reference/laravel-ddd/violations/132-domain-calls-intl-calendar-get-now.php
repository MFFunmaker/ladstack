<?php

// plant: app/Domain/Billing/Planted/PlantedReadsIntlClock.php
// check: phpstan
// by: ddd.clock.native
// rule: Domain calls IntlCalendar::getNow()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use IntlCalendar;

final class PlantedReadsIntlClock
{
    public function run(): float
    {
        return IntlCalendar::getNow();
    }
}
