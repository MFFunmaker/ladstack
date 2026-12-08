<?php

declare(strict_types=1);

namespace App\Application\Billing\Published\Events;

use App\Application\Shared\Contracts\IntegrationEvent;
use Carbon\CarbonImmutable;

/**
 * Integration event: an invoice was issued. Other contexts may import it.
 * It holds scalars and instants only, never a Billing domain type.
 */
final readonly class InvoiceIssued implements IntegrationEvent
{
    public function __construct(
        public string $eventId,
        public string $invoiceId,
        public string $invoiceNumber,
        public CarbonImmutable $issuedAt,
    ) {}
}
