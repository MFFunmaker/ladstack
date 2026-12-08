<?php

declare(strict_types=1);

namespace App\Domain\Ordering\Events;

use App\Domain\Ordering\ValueObjects\OrderId;
use Carbon\CarbonImmutable;

/**
 * Domain event of the Ordering context. The Ordering context exists so that
 * the cross-context architecture tests have a second context to test against.
 */
final readonly class OrderPlaced
{
    public function __construct(
        public OrderId $orderId,
        public CarbonImmutable $placedAt,
    ) {}
}
