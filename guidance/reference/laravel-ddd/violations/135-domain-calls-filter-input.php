<?php

// plant: app/Domain/Billing/Planted/PlantedReadsRequestTimeWithFilterInput.php
// check: phpstan
// by: ddd.io.function
// rule: Domain reads REQUEST_TIME with filter_input()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedReadsRequestTimeWithFilterInput
{
    public function run(): int
    {
        return (int) filter_input(INPUT_SERVER, 'REQUEST_TIME');
    }
}
