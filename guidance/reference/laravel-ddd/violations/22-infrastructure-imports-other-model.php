<?php

// plant: app/Infrastructure/Billing/Queries/PlantedImportsOtherModel.php
// check: pest
// by: Infrastructure\Billing imports no Domain class and no model of Ordering
// rule: Infrastructure of one context imports a model of another context

declare(strict_types=1);

namespace App\Infrastructure\Billing\Queries;

use App\Models\Ordering\Order;

final readonly class PlantedImportsOtherModel
{
    public function count(): int
    {
        return Order::query()->count();
    }
}
