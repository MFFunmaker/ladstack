<?php

// plant: app/Infrastructure/Billing/Repositories/PlantedOpensTransaction.php
// check: pest
// by: only DatabaseTransactionBoundary opens, commits, or rolls back a database transaction
// rule: Adapters outside DatabaseTransactionBoundary must not open a transaction (TXN-01)

declare(strict_types=1);

namespace App\Infrastructure\Billing\Repositories;

use Illuminate\Support\Facades\DB;

final readonly class PlantedOpensTransaction
{
    public function run(): void
    {
        DB::transaction(static fn (): null => null);
    }
}
