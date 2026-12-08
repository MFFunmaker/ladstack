<?php

// plant: app/Application/Billing/UseCases/PlantedMutableUseCase.php
// check: pest
// by: every use case is final and its only public method is execute
// rule: Every use case must be final readonly (APP-02)

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Shared\Attributes\NoAuthorization;

#[NoAuthorization(reason: 'Fixture proving non-readonly use cases fail APP-02.')]
final class PlantedMutableUseCase
{
    public function execute(): void {}
}
