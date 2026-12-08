<?php

declare(strict_types=1);

namespace App\Domain\Billing\Entities;

use App\Domain\Billing\Enums\InvoiceStatus;
use App\Domain\Billing\Events\InvoiceIssued;
use App\Domain\Billing\Events\InvoiceVoided;
use App\Domain\Billing\Exceptions\InvoiceAlreadyVoided;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use App\Domain\Shared\AggregateRoot;
use Carbon\CarbonImmutable;
use InvalidArgumentException;

/**
 * Aggregate root of an invoice. Each method that changes state records
 * the domain event for that change.
 */
final class Invoice extends AggregateRoot
{
    private function __construct(
        private readonly InvoiceId $id,
        private readonly InvoiceNumber $number,
        private InvoiceStatus $status,
        private readonly CarbonImmutable $issuedAt,
        private ?CarbonImmutable $voidedAt,
        private readonly int $version,
    ) {}

    /**
     * Creates a new invoice. Version 0 means that no row exists yet.
     */
    public static function issue(InvoiceId $id, InvoiceNumber $number, CarbonImmutable $issuedAt): self
    {
        $invoice = new self($id, $number, InvoiceStatus::Issued, $issuedAt, null, 0);
        $invoice->record(new InvoiceIssued($id, $number, $issuedAt));

        return $invoice;
    }

    /**
     * Rebuilds a stored invoice. It runs no creation rule and records no event.
     */
    public static function reconstitute(
        InvoiceId $id,
        InvoiceNumber $number,
        InvoiceStatus $status,
        CarbonImmutable $issuedAt,
        ?CarbonImmutable $voidedAt,
        int $version,
    ): self {
        if ($version < 1) {
            throw new InvalidArgumentException('A persisted invoice version must be at least 1.');
        }

        return new self($id, $number, $status, $issuedAt, $voidedAt, $version);
    }

    public function void(CarbonImmutable $voidedAt): void
    {
        if (! $this->status->isVoidable()) {
            throw new InvoiceAlreadyVoided('The invoice is already voided.');
        }

        $this->status = InvoiceStatus::Voided;
        $this->voidedAt = $voidedAt;
        $this->record(new InvoiceVoided($this->id, $voidedAt));
    }

    public function id(): InvoiceId
    {
        return $this->id;
    }

    public function number(): InvoiceNumber
    {
        return $this->number;
    }

    public function status(): InvoiceStatus
    {
        return $this->status;
    }

    public function issuedAt(): CarbonImmutable
    {
        return $this->issuedAt;
    }

    public function voidedAt(): ?CarbonImmutable
    {
        return $this->voidedAt;
    }

    /**
     * The version that was loaded: 0 before the first save, 1 or more after it.
     * Domain methods never change it. Do not read it after save(); use the
     * value that save() returns.
     */
    public function version(): int
    {
        return $this->version;
    }
}
