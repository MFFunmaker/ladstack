<?php

declare(strict_types=1);

namespace App\Infrastructure\Shared\Persistence;

use App\Application\Shared\Exceptions\PersistenceFailure;
use Illuminate\Database\DetectsConcurrencyErrors;
use Illuminate\Database\QueryException;

/**
 * Every database adapter turns a QueryException into a PersistenceFailure with
 * this method, so that no adapter forgets to mark a deadlock or a lock timeout
 * as retryable (ERR-04). DatabaseTransactionBoundary retries a callback only
 * when the failure says that a retry can pass (TXN-02).
 */
trait TranslatesQueryExceptions
{
    use DetectsConcurrencyErrors;

    private function persistenceFailure(QueryException $exception, string $message): PersistenceFailure
    {
        return new PersistenceFailure(
            message: $message,
            retryable: $this->causedByConcurrencyError($exception),
            previous: $exception,
        );
    }
}
