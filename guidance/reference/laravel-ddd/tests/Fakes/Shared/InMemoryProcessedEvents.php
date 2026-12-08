<?php

declare(strict_types=1);

namespace Tests\Fakes\Shared;

use App\Application\Shared\Contracts\ProcessedEvents;
use InvalidArgumentException;

/**
 * Records each pair of consumer and event ID once, in memory, using a nested
 * map so no delimiter character can cause two distinct pairs to collide.
 */
final class InMemoryProcessedEvents implements ProcessedEvents
{
    /** @var array<string, array<string, true>> */
    private array $recorded = [];

    public function recordIfUnprocessed(string $consumer, string $eventId): bool
    {
        $this->assertValidKeys($consumer, $eventId);

        if (isset($this->recorded[$consumer][$eventId])) {
            return false;
        }

        $this->recorded[$consumer][$eventId] = true;

        return true;
    }

    public function forget(string $consumer, string $eventId): void
    {
        $this->assertValidKeys($consumer, $eventId);

        unset($this->recorded[$consumer][$eventId]);
    }

    private function assertValidKeys(string $consumer, string $eventId): void
    {
        if ($consumer === '' || strlen($consumer) > self::MAX_CONSUMER_LENGTH) {
            throw new InvalidArgumentException('Consumer key must be between 1 and '.self::MAX_CONSUMER_LENGTH.' bytes.');
        }

        if ($eventId === '' || strlen($eventId) > self::MAX_EVENT_ID_LENGTH) {
            throw new InvalidArgumentException('Event ID key must be between 1 and '.self::MAX_EVENT_ID_LENGTH.' bytes.');
        }
    }
}
