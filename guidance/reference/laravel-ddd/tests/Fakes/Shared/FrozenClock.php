<?php

declare(strict_types=1);

namespace Tests\Fakes\Shared;

use DateTimeImmutable;
use Psr\Clock\ClockInterface;

/**
 * Always returns the same instant, and counts how often it is read.
 */
final class FrozenClock implements ClockInterface
{
    public int $reads = 0;

    public function __construct(private readonly DateTimeImmutable $now) {}

    public function now(): DateTimeImmutable
    {
        $this->reads++;

        return $this->now;
    }
}
