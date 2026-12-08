<?php

// plant: app/Domain/Billing/Planted/PlantedCallsDiffForHumans.php
// check: phpstan
// by: ddd.clock.method
// rule: Domain calls ->diffForHumans()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsDiffForHumans
{
    public function age(CarbonImmutable $issuedAt): string
    {
        return $issuedAt->diffForHumans();
    }
}
