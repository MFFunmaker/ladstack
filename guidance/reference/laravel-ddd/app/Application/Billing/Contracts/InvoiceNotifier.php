<?php

declare(strict_types=1);

namespace App\Application\Billing\Contracts;

use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Billing\ValueObjects\InvoiceNumber;

/**
 * Outbound port that sends notices about invoices (PORT-03).
 */
interface InvoiceNotifier
{
    public function invoiceIssued(InvoiceId $invoiceId, InvoiceNumber $number): void;
}
