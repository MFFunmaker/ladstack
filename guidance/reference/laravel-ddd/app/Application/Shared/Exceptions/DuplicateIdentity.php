<?php

declare(strict_types=1);

namespace App\Application\Shared\Exceptions;

use RuntimeException;
use Throwable;

/**
 * Thrown when an adapter attempts to insert an aggregate identity that already exists.
 */
final class DuplicateIdentity extends RuntimeException
{
    public function __construct(string $message, ?Throwable $previous = null)
    {
        parent::__construct($message, 0, $previous);
    }
}
