<?php

// plant: app/Listeners/Billing/PlantedHandlesOtherDomainEvent.php
// check: pest
// by: Listeners\Billing imports from Ordering only its integration events
// rule: A listener imports a domain event of another context

declare(strict_types=1);

namespace App\Listeners\Billing;

use App\Domain\Ordering\Events\OrderPlaced;

final readonly class PlantedHandlesOtherDomainEvent
{
    public function handle(OrderPlaced $event): void {}
}
