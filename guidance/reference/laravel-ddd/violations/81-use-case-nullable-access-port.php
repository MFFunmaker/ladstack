<?php

// plant: app/Application/Billing/UseCases/PlantedNullableAccess.php
// check: pest
// by: every use case injects an access port
// rule: A use case injects a nullable access port, which guarantees no authorization

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;

final class PlantedNullableAccess
{
    public function __construct(private readonly ?BillingAccess $access = null) {}

    public function execute(): bool
    {
        return $this->access !== null;
    }
}
