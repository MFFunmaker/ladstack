<?php

declare(strict_types=1);

namespace App\Domain\Billing\Repositories;

use App\Domain\Billing\Entities\Invoice;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Shared\Exceptions\StaleRevision;

/**
 * Persistence and identity port of the Invoice aggregate.
 */
interface InvoiceRepository
{
    /**
     * Supplies the ID of a new invoice before the invoice is stored.
     */
    public function nextIdentity(): InvoiceId;

    public function findById(InvoiceId $id): ?Invoice;

    /**
     * Loads the invoice with a row lock. Call it inside a transaction,
     * before any read that takes no lock.
     */
    public function findForUpdateById(InvoiceId $id): ?Invoice;

    /**
     * Stores the invoice and returns its new version.
     *
     * When the invoice's version is 0, it inserts the row at version 1.
     * Otherwise it updates the row only if the stored version equals the
     * invoice's version, and adds 1 to it.
     *
     * @throws StaleRevision when the stored version differs from the invoice's version
     */
    public function save(Invoice $invoice): int;
}
