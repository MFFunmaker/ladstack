<?php

// plant: app/Domain/Billing/Planted/PlantedCallsNowHelper.php
// check: pest
// by: Domain\Billing uses only its own context
// rule: Domain calls the Laravel helper now()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedCallsNowHelper
{
    public function isOverdue(CarbonImmutable $dueAt): bool
    {
        return $dueAt->lessThan(now());
    }
}
