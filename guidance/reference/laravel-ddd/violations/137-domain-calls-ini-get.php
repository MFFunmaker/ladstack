<?php

// plant: app/Domain/Billing/Planted/PlantedReadsPhpConfiguration.php
// check: phpstan
// by: ddd.io.function
// rule: Domain reads the configured time zone with ini_get()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedReadsPhpConfiguration
{
    public function run(): string
    {
        return (string) ini_get('date.timezone');
    }
}
