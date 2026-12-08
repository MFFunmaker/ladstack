<?php

declare(strict_types=1);

namespace App\Application\Billing\DTOs;

final readonly class IssueInvoiceResult
{
    public function __construct(
        public string $invoiceId,
        public int $version,
    ) {}
}
