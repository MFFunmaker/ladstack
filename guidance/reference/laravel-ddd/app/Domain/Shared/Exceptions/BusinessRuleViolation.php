<?php

declare(strict_types=1);

namespace App\Domain\Shared\Exceptions;

use DomainException;

/**
 * Base class of every exception that reports a broken business rule.
 * The HTTP exception map turns it into status 422 with its stable errorCode().
 */
abstract class BusinessRuleViolation extends DomainException
{
    /**
     * Stable machine-readable code for API clients and presentation translation.
     */
    abstract public function errorCode(): string;
}
