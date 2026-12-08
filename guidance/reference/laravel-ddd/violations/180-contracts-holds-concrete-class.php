<?php

// plant: app/Application/Billing/Contracts/PlantedService.php
// check: pest
// by: Contracts directories hold interfaces only
// detail: must be an interface
// rule: Contracts directories must hold interfaces only, never concrete service classes (DIR-03, AUTH-03)

declare(strict_types=1);

namespace App\Application\Billing\Contracts;

final readonly class PlantedService
{
    public function run(): void {}
}
