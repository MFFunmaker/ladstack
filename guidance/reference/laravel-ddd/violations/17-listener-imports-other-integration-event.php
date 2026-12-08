<?php

// plant: app/Listeners/Billing/PlantedHandlesOtherIntegrationEvent.php
// check: pest
// expect: pass
// rule: A listener may import an integration event of another context

declare(strict_types=1);

namespace App\Listeners\Billing;

use App\Application\Ordering\Published\Events\OrderPlaced;

final readonly class PlantedHandlesOtherIntegrationEvent
{
    public function handle(OrderPlaced $event): void {}
}
