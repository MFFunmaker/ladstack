<?php

// plant: app/Domain/Billing/Planted/PlantedImportsOtherContext.php
// check: pest
// by: Domain\Billing uses only its own context
// rule: Domain imports the Domain of another context

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use App\Domain\Ordering\ValueObjects\OrderId;

final class PlantedImportsOtherContext
{
    public function __construct(public readonly OrderId $orderId) {}
}
