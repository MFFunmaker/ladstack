<?php

// plant: app/Application/Billing/UseCases/ListPlantedInvoices.php
// check: pest
// by: a read use case injects no transaction, no dispatcher, and no repository
// rule: A read use case injects TransactionBoundary

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Shared\Contracts\TransactionBoundary;
use App\Application\Shared\DTOs\Actor;

final class ListPlantedInvoices
{
    public function __construct(
        private readonly BillingAccess $access,
        private readonly TransactionBoundary $transaction,
    ) {}

    /**
     * @return list<string>
     */
    public function execute(Actor $actor): array
    {
        $this->access->roleOf($actor);

        return $this->transaction->run(static fn (): array => []);
    }
}
