<?php

declare(strict_types=1);

namespace App\Domain\Billing\Exceptions;

use App\Domain\Shared\Exceptions\BusinessRuleViolation;

final class InvoiceAlreadyVoided extends BusinessRuleViolation
{
    public function errorCode(): string
    {
        return 'billing.invoice_already_voided';
    }
}
