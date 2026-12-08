<?php

// plant: app/Application/Billing/UseCases/PlantedBlankNoAuthorization.php
// check: pest
// by: every use case injects an access port or carries #[NoAuthorization]
// rule: #[NoAuthorization] with a blank reason is rejected

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Shared\Attributes\NoAuthorization;

#[NoAuthorization(reason: '   ')]
final class PlantedBlankNoAuthorization
{
    public function execute(): void {}
}
