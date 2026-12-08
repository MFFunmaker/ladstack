<?php

declare(strict_types=1);

namespace App\Domain\Shared\Exceptions;

use RuntimeException;
use Throwable;

/**
 * The aggregate changed after the caller loaded it.
 * The HTTP exception map turns it into status 409.
 *
 * Queued handlers use $userSupplied to fail immediately on stale user-supplied
 * expectedVersion values and retry internal concurrent-write conflicts (ENT-10, LOCK-04).
 */
final class StaleRevision extends RuntimeException
{
    public function __construct(
        string $message = '',
        public readonly bool $userSupplied = false,
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }

    public static function fromExpectedVersion(string $message): self
    {
        return new self($message, userSupplied: true);
    }

    public static function fromConcurrentWrite(string $message): self
    {
        return new self($message, userSupplied: false);
    }
}
