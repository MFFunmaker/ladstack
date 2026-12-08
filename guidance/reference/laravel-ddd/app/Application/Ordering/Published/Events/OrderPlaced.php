<?php

declare(strict_types=1);

namespace App\Application\Ordering\Published\Events;

use App\Application\Shared\Contracts\IntegrationEvent;
use Carbon\CarbonImmutable;

/**
 * Integration event of the Ordering context. The Ordering context exists so
 * that the cross-context architecture tests have a second context to test against.
 */
final readonly class OrderPlaced implements IntegrationEvent
{
    public function __construct(
        public string $eventId,
        public string $orderId,
        public CarbonImmutable $placedAt,
    ) {}
}
