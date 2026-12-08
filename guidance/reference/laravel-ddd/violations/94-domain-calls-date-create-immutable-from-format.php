<?php

// plant: app/Domain/Billing/Planted/PlantedCallsDateCreateFromFormat.php
// check: phpstan
// by: ddd.clock.function
// rule: Domain calls date_create_immutable_from_format(), which fills the time of day from the clock

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsDateCreateFromFormat
{
    public function run(string $date): mixed
    {
        return date_create_immutable_from_format('Y-m-d', $date);
    }
}
