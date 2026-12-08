<?php

// plant: app/Domain/Billing/Services/PlantedCallsRandomInt.php
// check: phpstan
// by: ddd.random.function
// rule: Domain never calls random_int() (DOM-17)

declare(strict_types=1);

namespace App\Domain\Billing\Services;

final readonly class PlantedCallsRandomInt
{
    public function roll(): int
    {
        return random_int(1, 10);
    }
}
