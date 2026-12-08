<?php

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use App\Domain\Billing\Exceptions\InvalidInvoiceNumber;

final readonly class InvoiceNumber
{
    public function __construct(public string $value)
    {
        if (preg_match('/\AINV-[0-9]{6}\z/', $value) !== 1) {
            throw new InvalidInvoiceNumber('An invoice number has the form INV-000000.');
        }
    }

    public function equals(self $other): bool
    {
        return $this->value === $other->value;
    }
}
