<?php

declare(strict_types=1);

namespace App\Infrastructure\Shared\Events;

use App\Application\Shared\Contracts\ProcessedEvents;
use App\Application\Shared\Exceptions\PersistenceFailure;
use App\Infrastructure\Shared\Casts\UtcImmutableDatetime;
use App\Infrastructure\Shared\Persistence\TranslatesQueryExceptions;
use Carbon\CarbonImmutable;
use Illuminate\Database\Connection;
use Illuminate\Database\QueryException;
use Illuminate\Support\Facades\DB;
use InvalidArgumentException;
use Psr\Clock\ClockInterface;

/**
 * Records each pair of consumer and event ID once in processed_events (with
 * processed_at for retention pruning, DUR-05), which has a case-sensitive
 * unique index on (consumer, event_id).
 *
 * Key bounds are validated up front so neither engine can silently truncate.
 * PostgreSQL uses ON CONFLICT DO NOTHING (via insertOrIgnore), which still
 * fails loudly on non-conflict errors. MySQL uses strict ON DUPLICATE KEY
 * UPDATE event_id = event_id instead of INSERT IGNORE, which would otherwise
 * suppress truncation and data errors (requires Pdo\Mysql::ATTR_FOUND_ROWS = false,
 * DUR-06).
 */
final readonly class DatabaseProcessedEvents implements ProcessedEvents
{
    use TranslatesQueryExceptions;

    public function __construct(
        private ?string $connection = null,
        private ?ClockInterface $clock = null,
    ) {}

    public function recordIfUnprocessed(string $consumer, string $eventId): bool
    {
        $this->assertValidKeys($consumer, $eventId);

        $db = DB::connection($this->connection);
        $driver = $db->getDriverName();
        $processedAt = UtcImmutableDatetime::formatForStorage(
            $this->clock === null ? CarbonImmutable::now('UTC') : $this->clock->now(),
            $driver,
            'processed_at',
        );

        try {
            if ($driver === 'mysql' || $driver === 'mariadb') {
                $this->assertFoundRowsDisabled($db);
                $table = $db->getQueryGrammar()->wrapTable('processed_events');

                return $db->affectingStatement(
                    "insert into {$table} (consumer, event_id, processed_at) values (?, ?, ?) on duplicate key update event_id = event_id",
                    [$consumer, $eventId, $processedAt],
                ) === 1;
            }

            return $db->table('processed_events')->insertOrIgnore([
                'consumer' => $consumer,
                'event_id' => $eventId,
                'processed_at' => $processedAt,
            ]) === 1;
        } catch (QueryException $exception) {
            throw $this->persistenceFailure($exception, 'Could not record the processed event.');
        }
    }

    private function assertFoundRowsDisabled(Connection $db): void
    {
        $options = $db->getConfig('options');

        if (! is_array($options)) {
            return;
        }

        if (defined('Pdo\\Mysql::ATTR_FOUND_ROWS') && ! empty($options[constant('Pdo\\Mysql::ATTR_FOUND_ROWS')])) {
            throw new PersistenceFailure('MySQL/MariaDB connection must not enable Pdo\\Mysql::ATTR_FOUND_ROWS for processed_events (DUR-06).');
        }
    }

    public function forget(string $consumer, string $eventId): void
    {
        $this->assertValidKeys($consumer, $eventId);

        try {
            DB::connection($this->connection)
                ->table('processed_events')
                ->where('consumer', $consumer)
                ->where('event_id', $eventId)
                ->delete();
        } catch (QueryException $exception) {
            throw $this->persistenceFailure($exception, 'Could not remove the processed event marker.');
        }
    }

    private function assertValidKeys(string $consumer, string $eventId): void
    {
        if ($consumer === '' || strlen($consumer) > self::MAX_CONSUMER_LENGTH) {
            throw new InvalidArgumentException('Consumer key must be between 1 and '.self::MAX_CONSUMER_LENGTH.' bytes.');
        }

        if ($eventId === '' || strlen($eventId) > self::MAX_EVENT_ID_LENGTH) {
            throw new InvalidArgumentException('Event ID key must be between 1 and '.self::MAX_EVENT_ID_LENGTH.' bytes.');
        }
    }
}
