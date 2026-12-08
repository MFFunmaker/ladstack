<?php

declare(strict_types=1);

namespace App\Infrastructure\Shared\Persistence;

use App\Application\Shared\Contracts\TransactionBoundary;
use App\Application\Shared\Exceptions\PersistenceFailure;
use Illuminate\Database\Connection;
use Illuminate\Database\DetectsConcurrencyErrors;
use Illuminate\Database\DetectsLostConnections;
use Illuminate\Database\QueryException;
use Illuminate\Support\Facades\DB;
use InvalidArgumentException;
use PDOException;
use Throwable;

/**
 * The only class that opens a database transaction (TXN-01).
 *
 * Uses one explicit connection and classifies retryable concurrency/deadlock
 * failures whether they surface directly or wrapped in a retryable
 * PersistenceFailure from an adapter (TXN-02). Never retries after the
 * underlying database transaction has already committed (for example, when an
 * after-commit callback throws).
 */
final readonly class DatabaseTransactionBoundary implements TransactionBoundary
{
    use DetectsConcurrencyErrors;
    use DetectsLostConnections;

    public function __construct(
        private int $attempts = 1,
        private ?string $connection = null,
        private bool $forbidNesting = true,
        private int $baseBackoffMs = 0,
    ) {
        if ($attempts < 1) {
            throw new InvalidArgumentException('Transaction attempts must be at least 1.');
        }

        if ($baseBackoffMs < 0) {
            throw new InvalidArgumentException('Transaction retry backoff must be non-negative.');
        }
    }

    public function run(callable $callback): mixed
    {
        $db = DB::connection($this->connection);
        $levelBefore = $db->transactionLevel();
        $nested = $levelBefore > 0;

        if ($this->forbidNesting && $nested) {
            throw new PersistenceFailure('A transaction is already open on the target connection.');
        }

        // Savepoints inside an outer transaction cannot recover from PostgreSQL 40001 errors (TXN-02).
        $maxAttempts = $nested ? 1 : $this->attempts;

        for ($attempt = 1; $attempt <= $maxAttempts; $attempt++) {
            try {
                $db->beginTransaction();
            } catch (QueryException|PDOException $exception) {
                throw new PersistenceFailure(
                    message: 'Could not begin the database transaction.',
                    retryable: $this->causedByConcurrencyError($exception),
                    previous: $exception,
                );
            }

            try {
                $result = $callback();
            } catch (Throwable $exception) {
                $this->rollbackAttempt($db, $levelBefore);

                if ($this->isRetryable($exception) && $attempt < $maxAttempts) {
                    $this->sleepBeforeRetry($attempt);

                    continue;
                }

                throw $this->wrapDatabaseException($exception, 'The database transaction failed.');
            }

            try {
                $db->commit();

                return $result;
            } catch (Throwable $exception) {
                // Laravel decrements transactionLevel() immediately after PDO::commit()
                // succeeds and before running after-commit callbacks or the committed event.
                // Never roll back or rerun the callback once the commit has landed.
                $committed = $db->transactionLevel() <= $levelBefore;

                if (! $committed) {
                    $this->rollbackAttempt($db, $levelBefore);
                }

                if (! $committed && $this->isRetryable($exception) && $attempt < $maxAttempts) {
                    $this->sleepBeforeRetry($attempt);

                    continue;
                }

                throw $this->wrapDatabaseException(
                    $exception,
                    $committed ? 'An after-commit transaction hook failed.' : 'Could not commit the database transaction.',
                    ambiguous: ! $committed && $this->causedByLostConnection($exception),
                );
            }
        }

        throw new PersistenceFailure('Transaction attempts exhausted.');
    }

    private function isRetryable(Throwable $exception): bool
    {
        return ($exception instanceof PersistenceFailure && $exception->retryable)
            || $this->causedByConcurrencyError($exception);
    }

    private function rollbackAttempt(Connection $db, int $levelBefore): void
    {
        if ($db->transactionLevel() <= $levelBefore) {
            return;
        }

        try {
            $db->rollBack($levelBefore);
        } catch (Throwable) {
            // Preserve the original failure when cleanup rollback fails (e.g., lost connection or aborted snapshot).
        }
    }

    private function wrapDatabaseException(Throwable $exception, string $message, bool $ambiguous = false): Throwable
    {
        if ($exception instanceof QueryException || $exception instanceof PDOException) {
            return new PersistenceFailure(
                message: $message,
                retryable: $this->causedByConcurrencyError($exception),
                previous: $exception,
                ambiguous: $ambiguous,
            );
        }

        return $exception;
    }

    private function sleepBeforeRetry(int $attempt): void
    {
        if ($this->baseBackoffMs <= 0) {
            return;
        }

        $maxDelayUs = min($this->baseBackoffMs * (2 ** ($attempt - 1)), 2000) * 1000;
        usleep(random_int(0, $maxDelayUs));
    }
}
