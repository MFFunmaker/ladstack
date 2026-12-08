<?php

// plant: app/Infrastructure/Billing/Integrations/PlantedOrderingAdapter.php
// check: pest
// expect: pass
// rule: An Integrations adapter may import another context's Published Language

declare(strict_types=1);

namespace App\Infrastructure\Billing\Integrations;

use App\Application\Ordering\Published\Events\OrderPlaced;

final readonly class PlantedOrderingAdapter
{
    public function orderIdOf(OrderPlaced $event): string
    {
        return $event->orderId;
    }
}
