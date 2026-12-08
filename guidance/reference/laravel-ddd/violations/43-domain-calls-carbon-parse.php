<?php

// plant: app/Domain/Billing/Planted/PlantedCallsCarbonParse.php
// check: phpstan
// by: ddd.clock.static
// rule: Domain calls CarbonImmutable::parse(), which reads the clock for a relative string

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsCarbonParse
{
    public function dueAt(): CarbonImmutable
    {
        return CarbonImmutable::parse('+30 days');
    }
}
