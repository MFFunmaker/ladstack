<?php

// plant: app/Policies/PlantedInvoicePolicy.php
// check: pest
// by: Policies imports no context model
// rule: A Policy cannot import a context Eloquent model (IMP-08)

declare(strict_types=1);

namespace App\Policies;

use App\Models\Billing\Invoice;

final class PlantedInvoicePolicy
{
    public function view(Invoice $invoice): bool
    {
        return $invoice->id !== '';
    }
}
