<?php

declare(strict_types=1);

namespace App\Application\Shared\Contracts;

/**
 * Runs a callback inside one database transaction. Only write use cases call it.
 */
interface TransactionBoundary
{
    /**
     * @template T
     *
     * @param  callable(): T  $callback
     * @return T
     */
    public function run(callable $callback): mixed;
}
