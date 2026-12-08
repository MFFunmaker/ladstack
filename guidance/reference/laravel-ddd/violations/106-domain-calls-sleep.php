<?php

// plant: app/Domain/Billing/Planted/PlantedCallsSleep.php
// check: phpstan
// by: ddd.io.function
// rule: Domain waits with sleep()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsSleep
{
    public function run(): int
    {
        return sleep(1);
    }
}
