<?php

// plant: app/Application/Billing/Planted/PlantedCallsCollectHelper.php
// check: pest
// by: Application\Billing uses only its own context
// rule: Application calls the Laravel helper collect()

declare(strict_types=1);

namespace App\Application\Billing\Planted;

final class PlantedCallsCollectHelper
{
    /**
     * @param  list<int>  $amounts
     */
    public function total(array $amounts): int
    {
        return (int) collect($amounts)->sum();
    }
}
