<?php

declare(strict_types=1);

namespace Tests\Fakes\Shared;

use App\Application\Shared\Contracts\TransactionBoundary;

/**
 * Runs the callback at once and reports whether a callback is running,
 * so that a test can prove that events are dispatched after it returns.
 */
final class ImmediateTransactionBoundary implements TransactionBoundary
{
    public int $runs = 0;

    private bool $open = false;

    public function run(callable $callback): mixed
    {
        $this->runs++;
        $this->open = true;

        try {
            return $callback();
        } finally {
            $this->open = false;
        }
    }

    public function isOpen(): bool
    {
        return $this->open;
    }
}
