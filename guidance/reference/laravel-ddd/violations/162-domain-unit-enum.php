<?php

// plant: app/Domain/Billing/Enums/PlantedUnitEnum.php
// check: pest
// by: domain enums are backed enums
// rule: Every domain enum must be a backed enum (DOM-10)

declare(strict_types=1);

namespace App\Domain\Billing\Enums;

enum PlantedUnitEnum
{
    case Open;
    case Closed;
}
