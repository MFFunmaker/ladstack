<?php

// plant: app/Domain/Billing/Services/PlantedCallsSetlocale.php
// check: phpstan
// by: ddd.io.function
// rule: Domain never calls setlocale() (TIME-04)

declare(strict_types=1);

namespace App\Domain\Billing\Services;

final readonly class PlantedCallsSetlocale
{
    public function configure(): string|false
    {
        return setlocale(LC_ALL, 'C');
    }
}
