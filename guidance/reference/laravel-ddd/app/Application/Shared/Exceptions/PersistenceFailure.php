<?php

declare(strict_types=1);

namespace App\Application\Shared\Exceptions;

use RuntimeException;
use Throwable;

/**
 * Typed persistence or delivery failure that keeps framework exceptions from
 * crossing a port inward while preserving retryability for the transaction bridge.
 */
final class PersistenceFailure extends RuntimeException
{
    public function __construct(
        string $message,
        public readonly bool $retryable = false,
        ?Throwable $previous = null,
        public readonly bool $ambiguous = false,
    ) {
        parent::__construct($message, 0, $previous);
    }
}
