<?php

declare(strict_types=1);

namespace App\Application\Billing\Contracts;

use App\Application\Billing\DTOs\InvoiceRow;
use App\Domain\Billing\Enums\InvoiceVisibility;
use App\Domain\Billing\ValueObjects\InvoiceId;

/**
 * Read-model port. It takes an explicit visibility scope and returns data only,
 * with no capability flag.
 */
interface InvoiceQuery
{
    public function findRow(InvoiceId $id, InvoiceVisibility $visibility): ?InvoiceRow;
}
