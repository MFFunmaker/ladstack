<?php

// plant: app/Application/Billing/UseCases/PlantedIntersectionAccess.php
// check: pest
// expect: pass
// rule: A use case injecting an intersection type containing AccessPort satisfies AUTH-03

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use Countable;

final readonly class PlantedIntersectionAccess
{
    public function __construct(private BillingAccess&Countable $access) {}

    public function execute(): int
    {
        return count($this->access);
    }
}
