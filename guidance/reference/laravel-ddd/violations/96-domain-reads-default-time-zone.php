<?php

// plant: app/Domain/Billing/Planted/PlantedReadsDefaultTimeZone.php
// check: phpstan
// by: ddd.clock.function
// rule: Domain reads the default time zone of the process

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedReadsDefaultTimeZone
{
    public function run(): string
    {
        return date_default_timezone_get();
    }
}
