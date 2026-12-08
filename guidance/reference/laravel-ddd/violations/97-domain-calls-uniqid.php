<?php

// plant: app/Domain/Billing/Planted/PlantedCallsUniqid.php
// check: phpstan
// by: ddd.clock.function
// rule: Domain calls uniqid(), which derives its value from the clock

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsUniqid
{
    public function run(): string
    {
        return uniqid();
    }
}
