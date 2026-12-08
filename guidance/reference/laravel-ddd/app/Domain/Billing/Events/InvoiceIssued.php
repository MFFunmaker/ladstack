<?php

declare(strict_types=1);

namespace App\Domain\Billing\Events;

use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use Carbon\CarbonImmutable;

/**
 * Domain event: an invoice was issued. Only listeners of the Billing context handle it.
 * Carries snapshot business facts so delayed queued listeners do not re-read mutable state (PUB-04).
 */
final readonly class InvoiceIssued
{
    public function __construct(
        public InvoiceId $invoiceId,
        public InvoiceNumber $number,
        public CarbonImmutable $issuedAt,
    ) {}
}
