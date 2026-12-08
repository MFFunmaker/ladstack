<?php

declare(strict_types=1);

namespace App\Infrastructure\Billing\Queries;

use App\Application\Billing\Contracts\InvoiceQuery;
use App\Application\Billing\DTOs\InvoiceRow;
use App\Application\Shared\Exceptions\PersistenceFailure;
use App\Domain\Billing\Enums\InvoiceStatus;
use App\Domain\Billing\Enums\InvoiceVisibility;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Infrastructure\Shared\Casts\UtcImmutableDatetime;
use App\Infrastructure\Shared\Persistence\TranslatesQueryExceptions;
use Illuminate\Database\QueryException;
use Illuminate\Support\Facades\DB;
use Throwable;

/**
 * Reads one row and maps it to a DTO. It loads no aggregate and makes no decision.
 */
final readonly class DatabaseInvoiceQuery implements InvoiceQuery
{
    use TranslatesQueryExceptions;

    public function __construct(private ?string $connection = null) {}

    public function findRow(InvoiceId $id, InvoiceVisibility $visibility): ?InvoiceRow
    {
        if ($visibility === InvoiceVisibility::None) {
            return null;
        }

        try {
            $row = DB::connection($this->connection)->table('billing_invoices')->where('id', $id->value)->first();
        } catch (QueryException $exception) {
            throw $this->persistenceFailure($exception, 'Could not query the invoice.');
        }

        if ($row === null) {
            return null;
        }

        try {
            return new InvoiceRow(
                invoiceId: (string) $row->id,
                number: (string) $row->number,
                status: InvoiceStatus::from((string) $row->status),
                issuedAt: UtcImmutableDatetime::parseToUtc($row->issued_at, 'issued_at'),
                voidedAt: $row->voided_at === null ? null : UtcImmutableDatetime::parseToUtc($row->voided_at, 'voided_at'),
                version: (int) $row->version,
            );
        } catch (PersistenceFailure $exception) {
            throw $exception;
        } catch (Throwable $exception) {
            throw new PersistenceFailure('Stored invoice row could not be mapped.', previous: $exception);
        }
    }
}
