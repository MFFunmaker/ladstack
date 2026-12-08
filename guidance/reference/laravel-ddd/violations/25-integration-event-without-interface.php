<?php

// plant: app/Application/Billing/Published/Events/PlantedEventWithoutInterface.php
// check: pest
// by: every integration event implements IntegrationEvent
// rule: An integration event does not implement IntegrationEvent

declare(strict_types=1);

namespace App\Application\Billing\Published\Events;

final readonly class PlantedEventWithoutInterface
{
    public function __construct(public string $invoiceId) {}
}
