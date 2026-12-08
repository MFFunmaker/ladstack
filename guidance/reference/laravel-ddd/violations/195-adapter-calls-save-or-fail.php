<?php

// plant: app/Infrastructure/Billing/Repositories/PlantedSaveOrFail.php
// check: pest
// by: only DatabaseTransactionBoundary opens, commits, or rolls back a database transaction
// detail: ->saveOrFail()
// rule: Calling Eloquent saveOrFail() opens an implicit database transaction outside TransactionBoundary (TXN-01)

declare(strict_types=1);

namespace App\Infrastructure\Billing\Repositories;

use App\Models\Billing\Invoice;

final readonly class PlantedSaveOrFail
{
    public function persist(Invoice $model): void
    {
        $model->saveOrFail();
    }
}
