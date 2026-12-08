<?php

// plant: app/Application/Billing/PlantedService.php
// check: pest
// by: core layer directories contain only documented subdirectories and no stray files
// detail: app/Application/Billing/PlantedService.php
// rule: Stray PHP files directly inside Application/{Context}/ cannot evade UseCases/ checks (DIR-03, AUTH-03)

declare(strict_types=1);

namespace App\Application\Billing;

final readonly class PlantedService
{
    public function run(): void {}
}
