<?php

// plant: app/Services/Legacy/PlantedLegacyInvoiceReport.php
// check: pest
// expect: pass
// legacy: app/Services
// rule: Code in architecture-legacy.php may import the Published Language of a context from any directory

declare(strict_types=1);

namespace App\Services\Legacy;

use App\Application\Billing\Published\Events\InvoiceIssued;

final class PlantedLegacyInvoiceReport
{
    public function describe(InvoiceIssued $event): string
    {
        return $event->eventId;
    }
}
