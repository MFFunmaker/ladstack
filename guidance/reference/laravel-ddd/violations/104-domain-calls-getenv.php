<?php

// plant: app/Domain/Billing/Planted/PlantedCallsGetenv.php
// check: phpstan
// by: ddd.io.function
// rule: Domain reads the environment with getenv()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsGetenv
{
    public function run(): mixed
    {
        return getenv('APP_ENV');
    }
}
