<?php

// plant: app/Domain/Billing/ValueObjects/PlantedOpensslRandom.php
// check: phpstan
// by: ddd.random.function
// rule: Domain never calls openssl_random_pseudo_bytes() (DOM-17)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

final readonly class PlantedOpensslRandom
{
    public static function token(): string
    {
        return openssl_random_pseudo_bytes(16);
    }
}
