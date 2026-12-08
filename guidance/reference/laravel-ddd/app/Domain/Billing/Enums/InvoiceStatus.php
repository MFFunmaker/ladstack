<?php

declare(strict_types=1);

namespace App\Domain\Billing\Enums;

enum InvoiceStatus: string
{
    case Issued = 'issued';
    case Voided = 'voided';

    /**
     * The one place that states which invoices can be voided.
     * The aggregate and the read use case both call it.
     */
    public function isVoidable(): bool
    {
        return $this === self::Issued;
    }
}
