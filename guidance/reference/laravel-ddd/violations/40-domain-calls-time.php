<?php

// plant: app/Domain/Billing/Planted/PlantedCallsTime.php
// check: phpstan
// by: ddd.clock.function
// rule: Domain calls the PHP function time()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsTime
{
    public function isExpired(int $expiresAt): bool
    {
        return $expiresAt < time();
    }
}
