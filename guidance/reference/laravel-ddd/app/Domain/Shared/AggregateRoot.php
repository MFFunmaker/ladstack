<?php

declare(strict_types=1);

namespace App\Domain\Shared;

/**
 * Base class of every aggregate root. It holds the domain events that the
 * aggregate records until a write use case releases them.
 */
abstract class AggregateRoot
{
    /** @var list<object> */
    private array $recordedEvents = [];

    protected function record(object $event): void
    {
        $this->recordedEvents[] = $event;
    }

    /** @return list<object> */
    public function releaseEvents(): array
    {
        $events = $this->recordedEvents;
        $this->recordedEvents = [];

        return $events;
    }
}
