<?php

// plant: app/Listeners/Billing/PlantedNonVoidListener.php
// check: pest
// by: every listener and every job is in a context directory
// rule: A listener handle() returns bool instead of void

declare(strict_types=1);

namespace App\Listeners\Billing;

use App\Domain\Billing\Events\InvoiceIssued;

final class PlantedNonVoidListener
{
    public function handle(InvoiceIssued $event): bool
    {
        return false;
    }
}
