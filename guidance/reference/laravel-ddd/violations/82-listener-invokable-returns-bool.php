<?php

// plant: app/Listeners/Billing/PlantedInvokableListener.php
// check: pest
// by: every listener and every job is in a context directory
// rule: A listener declares __invoke() that returns bool and no handle()

declare(strict_types=1);

namespace App\Listeners\Billing;

use App\Domain\Billing\Events\InvoiceIssued;

final class PlantedInvokableListener
{
    public function __invoke(InvoiceIssued $event): bool
    {
        return false;
    }
}
