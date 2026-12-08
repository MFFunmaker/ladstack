<?php

declare(strict_types=1);

namespace App\Application\Shared\Contracts;

/**
 * Supplies the ID of an integration event. The publisher always sets it.
 */
interface EventIdGenerator
{
    public function next(): string;
}
