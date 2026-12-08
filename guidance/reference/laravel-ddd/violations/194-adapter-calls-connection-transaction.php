<?php

// plant: app/Infrastructure/Billing/Repositories/PlantedConnectionTransaction.php
// check: pest
// by: only DatabaseTransactionBoundary opens, commits, or rolls back a database transaction
// detail: ->transaction()
// rule: Calling ->transaction() on a database ConnectionInterface outside TransactionBoundary violates TXN-01

declare(strict_types=1);

namespace App\Infrastructure\Billing\Repositories;

use Illuminate\Database\ConnectionInterface;

final readonly class PlantedConnectionTransaction
{
    public function __construct(private ConnectionInterface $connection) {}

    public function run(): void
    {
        $this->connection->transaction(static fn (): null => null);
    }
}
