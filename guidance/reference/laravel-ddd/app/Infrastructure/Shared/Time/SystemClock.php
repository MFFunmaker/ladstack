<?php

declare(strict_types=1);

namespace App\Infrastructure\Shared\Time;

use Carbon\CarbonImmutable;
use DateTimeImmutable;
use Psr\Clock\ClockInterface;

/**
 * The one place that reads the system clock. It always returns UTC.
 */
final readonly class SystemClock implements ClockInterface
{
    public function now(): DateTimeImmutable
    {
        return CarbonImmutable::now('UTC');
    }
}
