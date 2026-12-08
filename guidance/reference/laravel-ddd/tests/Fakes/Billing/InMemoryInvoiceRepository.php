<?php

declare(strict_types=1);

namespace Tests\Fakes\Billing;

use App\Application\Shared\Exceptions\DuplicateIdentity;
use App\Domain\Billing\Entities\Invoice;
use App\Domain\Billing\Exceptions\DuplicateInvoiceNumber;
use App\Domain\Billing\Repositories\InvoiceRepository;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Shared\Exceptions\StaleRevision;

/**
 * In-memory repository. Returns deterministic UUIDv7 IDs and enforces the same
 * version, duplicate-identity, and duplicate-number rules as EloquentInvoiceRepository.
 */
final class InMemoryInvoiceRepository implements InvoiceRepository
{
    /** @var array<string, Invoice> */
    private array $stored = [];

    private int $sequence = 0;

    public function nextIdentity(): InvoiceId
    {
        return InvoiceId::fromString(sprintf('01900000-0000-7000-8000-%012x', ++$this->sequence));
    }

    public function findById(InvoiceId $id): ?Invoice
    {
        $stored = $this->stored[$id->value] ?? null;

        return $stored === null ? null : $this->copy($stored, $stored->version());
    }

    public function findForUpdateById(InvoiceId $id): ?Invoice
    {
        return $this->findById($id);
    }

    public function save(Invoice $invoice): int
    {
        $stored = $this->stored[$invoice->id()->value] ?? null;

        if ($invoice->version() === 0) {
            if ($stored !== null) {
                throw new DuplicateIdentity('An invoice with this identity already exists.');
            }
        } elseif ($stored === null || $stored->version() !== $invoice->version()) {
            throw StaleRevision::fromConcurrentWrite('The invoice changed after it was loaded.');
        }

        foreach ($this->stored as $existingId => $existing) {
            if ($existingId !== $invoice->id()->value && $existing->number()->value === $invoice->number()->value) {
                throw new DuplicateInvoiceNumber('An invoice with this number already exists.');
            }
        }

        $newVersion = $invoice->version() + 1;
        $this->stored[$invoice->id()->value] = $this->copy($invoice, $newVersion);

        return $newVersion;
    }

    private function copy(Invoice $invoice, int $version): Invoice
    {
        return Invoice::reconstitute(
            $invoice->id(),
            $invoice->number(),
            $invoice->status(),
            $invoice->issuedAt()->utc(),
            $invoice->voidedAt()?->utc(),
            $version,
        );
    }
}
