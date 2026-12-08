<?php

// plant: app/Domain/Billing/Planted/PlantedReadsRequestHeaders.php
// check: phpstan
// by: ddd.io.function
// rule: Domain reads the request headers with getallheaders()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedReadsRequestHeaders
{
    /**
     * @return array<string, string>
     */
    public function run(): array
    {
        return getallheaders();
    }
}
