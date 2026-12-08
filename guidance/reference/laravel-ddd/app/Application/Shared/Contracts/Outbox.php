<?php

declare(strict_types=1);

namespace App\Application\Shared\Contracts;

/**
 * Stores an integration event in the same transaction as the aggregate.
 * A relay publishes the stored events later.
 */
interface Outbox
{
    public function record(IntegrationEvent $event): void;
}
