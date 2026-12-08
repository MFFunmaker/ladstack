<?php

// plant: app/Domain/Billing/Services/PlantedUsesRandomizer.php
// check: phpstan
// by: ddd.random.class
// rule: Domain never uses Random\Randomizer directly (DOM-17)

declare(strict_types=1);

namespace App\Domain\Billing\Services;

use Random\Randomizer;

final readonly class PlantedUsesRandomizer
{
    public function roll(): int
    {
        return (new Randomizer)->getInt(1, 10);
    }
}
