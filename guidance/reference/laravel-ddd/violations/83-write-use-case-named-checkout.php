<?php

// plant: app/Application/Billing/UseCases/CheckoutPlantedCart.php
// check: pest
// expect: pass
// rule: A write use case named Checkout... is not a read use case, because its first word is not Check

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Shared\Contracts\TransactionBoundary;
use App\Application\Shared\DTOs\Actor;
use App\Domain\Billing\Repositories\InvoiceRepository;

final readonly class CheckoutPlantedCart
{
    public function __construct(
        private BillingAccess $access,
        private TransactionBoundary $transaction,
        private InvoiceRepository $invoices,
    ) {}

    public function execute(Actor $actor): string
    {
        $this->access->roleOf($actor);

        return $this->transaction->run(fn (): string => $this->invoices->nextIdentity()->value);
    }
}
