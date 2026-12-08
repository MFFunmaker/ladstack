<?php

declare(strict_types=1);

namespace App\Application\Billing\DTOs;

use App\Application\Shared\DTOs\Actor;

final readonly class NotifyCustomerOfIssuedInvoiceRequest
{
    public function __construct(
        public Actor $actor,
        public string $invoiceId,
        public string $invoiceNumber,
    ) {}
}
