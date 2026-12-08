<?php

// plant: app/Infrastructure/Billing/Queries/PlantedImportsPublishedOutsideIntegrations.php
// check: pest
// by: the Published Language of Ordering is imported only by
// rule: Infrastructure imports another context's Published Language outside Integrations

declare(strict_types=1);

namespace App\Infrastructure\Billing\Queries;

use App\Application\Ordering\Published\Events\OrderPlaced;

final readonly class PlantedImportsPublishedOutsideIntegrations
{
    public function orderIdOf(OrderPlaced $event): string
    {
        return $event->orderId;
    }
}
