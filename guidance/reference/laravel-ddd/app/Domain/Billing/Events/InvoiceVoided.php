<?php

declare(strict_types=1);

namespace App\Domain\Billing\Events;

use App\Domain\Billing\ValueObjects\InvoiceId;
use Carbon\CarbonImmutable;

/**
 * Domain event: an invoice was voided.
 */
final readonly class InvoiceVoided
{
    public function __construct(
        public InvoiceId $invoiceId,
        public CarbonImmutable $voidedAt,
    ) {}
}
