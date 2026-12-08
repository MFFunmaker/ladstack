<?php

declare(strict_types=1);

namespace App\Application\Shared\Attributes;

use Attribute;
use InvalidArgumentException;

/**
 * Marks a use case that needs no authorization, and states the reason.
 * A use case without this attribute must inject an access port.
 */
#[Attribute(Attribute::TARGET_CLASS)]
final readonly class NoAuthorization
{
    public function __construct(public string $reason)
    {
        if (trim($reason) === '') {
            throw new InvalidArgumentException('NoAuthorization requires a non-empty reason.');
        }
    }
}
