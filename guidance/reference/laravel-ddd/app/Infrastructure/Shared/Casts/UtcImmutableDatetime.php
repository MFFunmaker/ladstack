<?php

declare(strict_types=1);

namespace App\Infrastructure\Shared\Casts;

use App\Application\Shared\Exceptions\PersistenceFailure;
use Carbon\CarbonImmutable;
use DateTimeInterface;
use Illuminate\Contracts\Database\Eloquent\CastsAttributes;
use Illuminate\Contracts\Database\Eloquent\ComparesCastableAttributes;
use Illuminate\Database\Eloquent\Model;
use Throwable;

/**
 * Parses timezone-free database timestamps as UTC and normalizes offset-bearing
 * values to UTC with microsecond precision, independent of PHP's default process
 * timezone (TIME-05). Writes explicit +00:00 offsets on PostgreSQL (timestamptz)
 * and offset-less UTC strings on MySQL/MariaDB/SQLite. Rejects empty, relative,
 * or malformed strings (such as 'today' or '10:30') and wraps parse failures in
 * PersistenceFailure (ERR-04).
 *
 * @implements CastsAttributes<CarbonImmutable|null, CarbonImmutable|DateTimeInterface|string|null>
 */
final readonly class UtcImmutableDatetime implements CastsAttributes, ComparesCastableAttributes
{
    public const string STORAGE_FORMAT = 'Y-m-d H:i:s.u';

    public const string PGSQL_STORAGE_FORMAT = 'Y-m-d H:i:s.u+00:00';

    /** Matches YYYY-MM-DD[ T]HH:MM:SS with optional 1-6 fractional digits and optional Z / ±HH(:MM) offset. */
    private const string STRICT_TIMESTAMP_PATTERN = '/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:[Zz]|[+-](\d{2})(?::?(\d{2}))?)?$/';

    public function get(Model $model, string $key, mixed $value, array $attributes): ?CarbonImmutable
    {
        if ($value === null) {
            return null;
        }

        return self::parseToUtc($value, $key);
    }

    public function set(Model $model, string $key, mixed $value, array $attributes): ?string
    {
        if ($value === null) {
            return null;
        }

        $driver = $model::getConnectionResolver() !== null ? $model->getConnection()->getDriverName() : null;

        return self::formatForStorage($value, $driver, $key);
    }

    public function compare(Model $model, string $key, mixed $firstValue, mixed $secondValue): bool
    {
        if ($firstValue === $secondValue) {
            return true;
        }

        if ($firstValue === null || $secondValue === null) {
            return false;
        }

        try {
            return self::parseToUtc($firstValue, $key)->equalTo(self::parseToUtc($secondValue, $key));
        } catch (PersistenceFailure) {
            return false;
        }
    }

    public static function formatForStorage(mixed $value, ?string $driver = null, string $column = 'timestamp'): string
    {
        return self::parseToUtc($value, $column)
            ->format($driver === 'pgsql' ? self::PGSQL_STORAGE_FORMAT : self::STORAGE_FORMAT);
    }

    public static function parseToUtc(mixed $value, string $column = 'timestamp'): CarbonImmutable
    {
        if ($value instanceof DateTimeInterface) {
            return CarbonImmutable::instance($value)->utc();
        }

        if (! is_string($value) || preg_match(self::STRICT_TIMESTAMP_PATTERN, $value, $parts) !== 1) {
            throw new PersistenceFailure("Stored timestamp [{$column}] is not a valid ISO/SQL timestamp string.");
        }

        $year = (int) $parts[1];
        $month = (int) $parts[2];
        $day = (int) $parts[3];
        $hour = (int) $parts[4];
        $minute = (int) $parts[5];
        $second = (int) $parts[6];
        $offsetHour = isset($parts[7]) && $parts[7] !== '' ? (int) $parts[7] : 0;
        $offsetMinute = isset($parts[8]) ? (int) $parts[8] : 0;

        if (
            ! checkdate($month, $day, $year)
            || $hour > 23
            || $minute > 59
            || $second > 59
            || $offsetHour > 23
            || $offsetMinute > 59
        ) {
            throw new PersistenceFailure("Stored timestamp [{$column}] has an out-of-range calendar or offset component.");
        }

        try {
            return CarbonImmutable::parse($value, 'UTC')->utc();
        } catch (Throwable $exception) {
            throw new PersistenceFailure("Stored timestamp [{$column}] could not be parsed as UTC.", previous: $exception);
        }
    }
}
