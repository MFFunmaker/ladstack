<?php

declare(strict_types=1);

namespace Tests\Fakes\Billing;

use App\Application\Billing\Contracts\InvoiceQuery;
use App\Application\Billing\DTOs\InvoiceRow;
use App\Domain\Billing\Enums\InvoiceVisibility;
use App\Domain\Billing\ValueObjects\InvoiceId;

final class InMemoryInvoiceQuery implements InvoiceQuery
{
    /** @var array<string, InvoiceRow> */
    private array $rows = [];

    public function add(InvoiceRow $row): void
    {
        $this->rows[$row->invoiceId] = $row;
    }

    public function findRow(InvoiceId $id, InvoiceVisibility $visibility): ?InvoiceRow
    {
        if ($visibility === InvoiceVisibility::None) {
            return null;
        }

        return $this->rows[$id->value] ?? null;
    }
}
