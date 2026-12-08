<?php

// plant: app/Application/Billing/Published/Events/PlantedLeakyEvent.php
// check: pest
// by: Application\Billing\Published uses only itself
// rule: A Published event must not hold a Domain value object of its own context (PUB-04)

declare(strict_types=1);

namespace App\Application\Billing\Published\Events;

use App\Application\Shared\Contracts\IntegrationEvent;
use App\Domain\Billing\ValueObjects\InvoiceNumber;

final readonly class PlantedLeakyEvent implements IntegrationEvent
{
    public function __construct(
        public string $eventId,
        public InvoiceNumber $number,
    ) {}
}
