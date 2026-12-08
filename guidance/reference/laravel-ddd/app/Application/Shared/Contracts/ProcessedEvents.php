<?php

declare(strict_types=1);

namespace App\Application\Shared\Contracts;

/**
 * Records which events a consumer already handled.
 * Both key components use case-sensitive equality and bounded ASCII/UTF-8 lengths.
 */
interface ProcessedEvents
{
    public const int MAX_CONSUMER_LENGTH = 128;

    public const int MAX_EVENT_ID_LENGTH = 191;

    /**
     * Returns true when the event is recorded for the first time,
     * and false when the consumer already handled it.
     */
    public function recordIfUnprocessed(string $consumer, string $eventId): bool;

    /**
     * Removes a recorded marker after a definite external-delivery failure so
     * the queue can retry the delivery.
     */
    public function forget(string $consumer, string $eventId): void;
}
