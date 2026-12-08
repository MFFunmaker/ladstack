<?php

// plant: app/Application/Billing/Planted/PlantedImportsOtherPublished.php
// check: pest
// by: Application\Billing uses only its own context
// rule: Application imports the Published Language of another context

declare(strict_types=1);

namespace App\Application\Billing\Planted;

use App\Application\Ordering\Published\Events\OrderPlaced;

final class PlantedImportsOtherPublished
{
    public function orderIdOf(OrderPlaced $event): string
    {
        return $event->orderId;
    }
}
