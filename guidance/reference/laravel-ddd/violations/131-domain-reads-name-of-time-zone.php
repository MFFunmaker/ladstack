<?php

// plant: app/Domain/Billing/Planted/PlantedReadsZoneName.php
// check: phpstan
// expect: pass
// rule: Domain may call getName() and getOffset() with an explicit instant on the time zone that getTimezone() returns

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Carbon\CarbonImmutable;

final class PlantedReadsZoneName
{
    public function run(CarbonImmutable $at): string
    {
        return $at->getTimezone()->getName().' '.$at->getTimezone()->getOffset($at);
    }
}
