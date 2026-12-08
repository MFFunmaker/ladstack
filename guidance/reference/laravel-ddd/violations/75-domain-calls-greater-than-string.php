<?php

// plant: app/Domain/Billing/Planted/PlantedCallsGreaterThanString.php
// check: phpstan
// by: ddd.clock.implicitNow
// rule: Domain passes a relative string ('now') to ->greaterThan()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsGreaterThanString
{
    public function isFuture(CarbonImmutable $dueAt): bool
    {
        return $dueAt->greaterThan('now');
    }
}
