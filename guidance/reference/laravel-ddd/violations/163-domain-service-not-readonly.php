<?php

// plant: app/Domain/Billing/Services/PlantedMutableService.php
// check: pest
// by: domain services are final readonly classes
// rule: Every domain service must be a final readonly class (DOM-11)

declare(strict_types=1);

namespace App\Domain\Billing\Services;

final class PlantedMutableService
{
    public int $counter = 0;
}
