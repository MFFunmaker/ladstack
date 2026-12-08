<?php

// plant: app/View/Components/Billing/PlantedInvoiceCount.php
// check: pest
// by: View imports no context model
// rule: A class component in app/View imports a context model

declare(strict_types=1);

namespace App\View\Components\Billing;

use App\Models\Billing\Invoice;

final class PlantedInvoiceCount
{
    public function count(): int
    {
        return Invoice::query()->count();
    }
}
