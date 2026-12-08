<?php

declare(strict_types=1);

namespace App\Application\Billing\DTOs;

use App\Domain\Billing\Enums\InvoiceStatus;
use Carbon\CarbonImmutable;

/**
 * Read DTO for one invoice. The use case computes canVoid.
 */
final readonly class InvoiceDetail
{
    public function __construct(
        public string $invoiceId,
        public string $number,
        public InvoiceStatus $status,
        public CarbonImmutable $issuedAt,
        public ?CarbonImmutable $voidedAt,
        public int $version,
        public bool $canVoid,
    ) {}
}
