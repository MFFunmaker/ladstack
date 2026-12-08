<?php

// plant: app/Domain/Billing/Planted/PlantedReadsRequestTime.php
// check: phpstan
// by: ddd.ambient.superglobal
// rule: Domain reads $_SERVER['REQUEST_TIME']

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedReadsRequestTime
{
    public function run(): int
    {
        return (int) $_SERVER['REQUEST_TIME'];
    }
}
