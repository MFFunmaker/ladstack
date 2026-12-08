<?php

// plant: app/Domain/Billing/Planted/PlantedUsesMutableCarbon.php
// check: phpstan
// by: ddd.clock.mutable
// rule: Domain uses the mutable class Carbon\Carbon

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\Carbon;

final class PlantedUsesMutableCarbon
{
    public function endOfDay(Carbon $instant): Carbon
    {
        return $instant->endOfDay();
    }
}
