<?php

declare(strict_types=1);

namespace Tests\Fakes\Billing;

use App\Application\Billing\Contracts\InvoiceNotifier;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Billing\ValueObjects\InvoiceNumber;

final class RecordingInvoiceNotifier implements InvoiceNotifier
{
    /** @var list<string> */
    public array $issuedInvoiceIds = [];

    /** @var list<string> */
    public array $issuedInvoiceNumbers = [];

    public function invoiceIssued(InvoiceId $invoiceId, InvoiceNumber $number): void
    {
        $this->issuedInvoiceIds[] = $invoiceId->value;
        $this->issuedInvoiceNumbers[] = $number->value;
    }
}
