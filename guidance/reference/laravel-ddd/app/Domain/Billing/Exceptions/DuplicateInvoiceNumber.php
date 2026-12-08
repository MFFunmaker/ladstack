<?php

declare(strict_types=1);

namespace App\Domain\Billing\Exceptions;

use App\Domain\Shared\Exceptions\BusinessRuleViolation;

final class DuplicateInvoiceNumber extends BusinessRuleViolation
{
    public function errorCode(): string
    {
        return 'billing.duplicate_invoice_number';
    }
}
