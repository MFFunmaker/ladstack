<?php

// plant: app/Domain/Billing/ValueObjects/PlantedRandomEngine.php
// check: phpstan
// by: ddd.random.class
// rule: Domain never instantiates Random\Engine\Secure directly (DOM-17)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use Random\Engine\Secure;

final readonly class PlantedRandomEngine
{
    public static function bytes(): string
    {
        return (new Secure)->generate();
    }
}
