<?php

// plant: app/Application/Billing/UseCases/PlantedBadSuffixUseCase.php
// check: pest
// by: every use case is final and its only public method is execute
// rule: A use case name ends with UseCase

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;

final class PlantedBadSuffixUseCase
{
    public function __construct(private readonly BillingAccess $access) {}

    public function execute(): void {}
}
