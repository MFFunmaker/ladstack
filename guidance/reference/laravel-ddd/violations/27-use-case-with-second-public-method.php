<?php

// plant: app/Application/Billing/UseCases/PlantedWithSecondPublicMethod.php
// check: pest
// by: every use case is final and its only public method is execute
// rule: A use case has a second public method

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Shared\DTOs\Actor;

final class PlantedWithSecondPublicMethod
{
    public function __construct(private readonly BillingAccess $access) {}

    public function execute(Actor $actor): void
    {
        $this->access->roleOf($actor);
    }

    public function preview(Actor $actor): void
    {
        $this->access->roleOf($actor);
    }
}
