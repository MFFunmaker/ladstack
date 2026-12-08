<?php

// plant: app/Domain/Billing/Planted/PlantedCallsDateTimeCreateFromFormat.php
// check: phpstan
// by: ddd.clock.static
// rule: Domain calls DateTimeImmutable::createFromFormat()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use DateTimeImmutable;

final class PlantedCallsDateTimeCreateFromFormat
{
    public function parse(): DateTimeImmutable|false
    {
        return DateTimeImmutable::createFromFormat('Y-m-d', '2026-01-15');
    }
}
