<?php

declare(strict_types=1);

namespace App\Application\Shared\Contracts;

/**
 * Every class under Published\Events implements this interface.
 * A consumer uses the event ID to ignore an event that it already handled.
 */
interface IntegrationEvent
{
    public string $eventId { get; }
}
