<?php

// plant: app/Application/Billing/Planted/PlantedCallsStrtotime.php
// check: phpstan
// by: ddd.clock.function
// rule: Application calls the PHP function strtotime()

declare(strict_types=1);

namespace App\Application\Billing\Planted;

final class PlantedCallsStrtotime
{
    public function dueAt(): int
    {
        return (int) strtotime('+30 days');
    }
}
