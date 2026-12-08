<?php

// plant: app/Domain/Billing/Planted/PlantedFormatsWithIntl.php
// check: phpstan
// by: ddd.clock.native
// rule: Domain creates an IntlDateFormatter, which uses the default time zone

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use IntlDateFormatter;

final class PlantedFormatsWithIntl
{
    public function run(int $timestamp): string
    {
        return (string) (new IntlDateFormatter('en_US', IntlDateFormatter::LONG, IntlDateFormatter::SHORT))->format($timestamp);
    }
}
