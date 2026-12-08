<?php

declare(strict_types=1);

namespace App\Application\Billing\DTOs;

use App\Domain\Billing\Enums\InvoiceStatus;
use Carbon\CarbonImmutable;

/**
 * The data that the query port returns. It has no capability flag:
 * the use case adds those.
 */
final readonly class InvoiceRow
{
    public function __construct(
        public string $invoiceId,
        public string $number,
        public InvoiceStatus $status,
        public CarbonImmutable $issuedAt,
        public ?CarbonImmutable $voidedAt,
        public int $version,
    ) {}
}
