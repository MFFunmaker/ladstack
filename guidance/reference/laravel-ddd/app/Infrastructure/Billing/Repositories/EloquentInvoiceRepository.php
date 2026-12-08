<?php

declare(strict_types=1);

namespace App\Infrastructure\Billing\Repositories;

use App\Application\Shared\Exceptions\DuplicateIdentity;
use App\Application\Shared\Exceptions\PersistenceFailure;
use App\Domain\Billing\Entities\Invoice;
use App\Domain\Billing\Exceptions\DuplicateInvoiceNumber;
use App\Domain\Billing\Repositories\InvoiceRepository;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use App\Domain\Shared\Exceptions\StaleRevision;
use App\Infrastructure\Shared\Casts\UtcImmutableDatetime;
use App\Infrastructure\Shared\Persistence\TranslatesQueryExceptions;
use App\Models\Billing\Invoice as InvoiceModel;
use Illuminate\Database\QueryException;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Throwable;

/**
 * Maps between the Eloquent model and the pure aggregate on the explicit
 * connection shared with TransactionBoundary (TXN-01).
 */
final readonly class EloquentInvoiceRepository implements InvoiceRepository
{
    use TranslatesQueryExceptions;

    /** The unique index on billing_invoices.number, as the migration names it. */
    private const string NUMBER_INDEX = 'billing_invoices_number_unique';

    /** The primary key: PostgreSQL names its index {table}_pkey, and MySQL names it PRIMARY. */
    private const array PRIMARY_KEY_INDEXES = ['billing_invoices_pkey', 'PRIMARY'];

    public function __construct(private ?string $connection = null) {}

    public function nextIdentity(): InvoiceId
    {
        return InvoiceId::fromString((string) Str::uuid7());
    }

    public function findById(InvoiceId $id): ?Invoice
    {
        try {
            $model = InvoiceModel::on($this->connection)->find($id->value);
        } catch (QueryException $exception) {
            throw $this->persistenceFailure($exception, 'Could not load the invoice.');
        }

        return $model === null ? null : $this->toAggregate($model);
    }

    public function findForUpdateById(InvoiceId $id): ?Invoice
    {
        try {
            /** @var InvoiceModel|null $model */
            $model = InvoiceModel::on($this->connection)->lockForUpdate()->find($id->value);
        } catch (QueryException $exception) {
            throw $this->persistenceFailure($exception, 'Could not lock the invoice.');
        }

        return $model === null ? null : $this->toAggregate($model);
    }

    public function save(Invoice $invoice): int
    {
        $row = $this->toRowAttributes($invoice);

        try {
            // Version 0 means that no row exists. Rows start at version 1.
            if ($invoice->version() === 0) {
                $model = new InvoiceModel;
                $model->setConnection($this->connection);
                $saved = $model
                    ->forceFill(['id' => $invoice->id()->value, ...$row, 'version' => 1])
                    ->save();

                if (! $saved) {
                    throw new PersistenceFailure('The invoice insert was cancelled.');
                }

                return 1;
            }

            $newVersion = $invoice->version() + 1;

            // The update succeeds only if the row still has the version that was loaded.
            $updated = InvoiceModel::on($this->connection)
                ->whereKey($invoice->id()->value)
                ->where('version', $invoice->version())
                ->update([...$row, 'version' => $newVersion]);
        } catch (UniqueConstraintViolationException $exception) {
            throw $this->translateUniqueViolation($exception);
        } catch (QueryException $exception) {
            throw $this->persistenceFailure($exception, 'Could not save the invoice.');
        }

        if ($updated === 0) {
            throw StaleRevision::fromConcurrentWrite('The invoice changed after it was loaded.');
        }

        return $newVersion;
    }

    /**
     * Explicit storage-ready values with microsecond UTC precision so insert and
     * conditional update write identical column representations (INF-03, INF-04, TIME-05).
     *
     * @return array<string, mixed>
     */
    private function toRowAttributes(Invoice $invoice): array
    {
        $driver = DB::connection($this->connection)->getDriverName();

        return [
            'number' => $invoice->number()->value,
            'status' => $invoice->status()->value,
            'issued_at' => UtcImmutableDatetime::formatForStorage($invoice->issuedAt(), $driver, 'issued_at'),
            'voided_at' => $invoice->voidedAt() === null
                ? null
                : UtcImmutableDatetime::formatForStorage($invoice->voidedAt(), $driver, 'voided_at'),
        ];
    }

    private function toAggregate(InvoiceModel $model): Invoice
    {
        if ($model->version < 1) {
            throw new PersistenceFailure('Stored invoice has an invalid version.');
        }

        try {
            return Invoice::reconstitute(
                InvoiceId::fromString($model->id),
                new InvoiceNumber($model->number),
                $model->status,
                $model->issued_at,
                $model->voided_at,
                $model->version,
            );
        } catch (PersistenceFailure $exception) {
            throw $exception;
        } catch (Throwable $exception) {
            throw new PersistenceFailure('Stored invoice could not be reconstituted.', previous: $exception);
        }
    }

    /**
     * Laravel 13.2 and later names the index that refused the row (PostgreSQL,
     * MySQL) or its columns (PostgreSQL, SQLite). Do not search the exception
     * message: it holds the SQL text, which names every column of the row.
     */
    private function translateUniqueViolation(UniqueConstraintViolationException $exception): DuplicateInvoiceNumber|DuplicateIdentity|PersistenceFailure
    {
        $prefix = DB::connection($this->connection)->getTablePrefix();
        $numberIndexes = array_values(array_unique([$prefix.self::NUMBER_INDEX, self::NUMBER_INDEX]));
        $primaryIndexes = array_values(array_unique([$prefix.'billing_invoices_pkey', ...self::PRIMARY_KEY_INDEXES]));

        if (in_array($exception->index, $numberIndexes, true) || $exception->columns === ['number']) {
            return new DuplicateInvoiceNumber('An invoice with this number already exists.', 0, $exception);
        }

        if (in_array($exception->index, $primaryIndexes, true) || $exception->columns === ['id']) {
            return new DuplicateIdentity('An invoice with this identity already exists.', $exception);
        }

        return new PersistenceFailure('A unique index that this adapter does not know refused the invoice.', previous: $exception);
    }
}
