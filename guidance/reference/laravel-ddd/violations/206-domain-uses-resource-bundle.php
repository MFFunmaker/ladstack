<?php

// plant: app/Domain/Billing/ValueObjects/PlantedResourceBundle.php
// check: phpstan
// by: ddd.io.class
// rule: Domain never uses intl ResourceBundle directly (TIME-04, IMP-09)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use ResourceBundle;

final readonly class PlantedResourceBundle
{
    public static function open(): ?ResourceBundle
    {
        return ResourceBundle::create('en', 'ICUDATA');
    }
}
