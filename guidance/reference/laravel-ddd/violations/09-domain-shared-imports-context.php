<?php

// plant: app/Domain/Shared/Planted/PlantedSharedImportsContext.php
// check: pest
// by: Domain\Shared uses only itself
// rule: Domain\Shared imports a bounded context

declare(strict_types=1);

namespace App\Domain\Shared\Planted;

use App\Domain\Billing\ValueObjects\InvoiceId;

final class PlantedSharedImportsContext
{
    public function __construct(public readonly InvoiceId $invoiceId) {}
}
