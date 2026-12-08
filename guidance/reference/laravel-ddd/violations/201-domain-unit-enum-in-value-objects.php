<?php

// plant: app/Domain/Billing/ValueObjects/PlantedHiddenUnitEnum.php
// check: pest
// by: domain enums are backed enums
// rule: A pure unit enum placed outside Enums/ (such as under ValueObjects/) still violates DOM-10

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

enum PlantedHiddenUnitEnum
{
    case Draft;
    case Sent;
}
