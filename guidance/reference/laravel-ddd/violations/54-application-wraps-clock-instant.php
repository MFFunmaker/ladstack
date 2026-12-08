<?php

// plant: app/Application/Billing/Planted/PlantedWrapsClockInstant.php
// check: phpstan
// expect: pass
// rule: Application may call CarbonImmutable::instance() on the instant that the clock returned

declare(strict_types=1);

namespace App\Application\Billing\Planted;

use Carbon\CarbonImmutable;
use Psr\Clock\ClockInterface;

final class PlantedWrapsClockInstant
{
    public function __construct(private readonly ClockInterface $clock) {}

    public function now(): CarbonImmutable
    {
        return CarbonImmutable::instance($this->clock->now());
    }
}
