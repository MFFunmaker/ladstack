<?php

// plant: app/Infrastructure/Ordering/PlantedImportsBillingInfrastructure.php
// check: pest
// by: Infrastructure\Ordering imports no Infrastructure class of Billing
// rule: Infrastructure of one context imports Infrastructure of another context

declare(strict_types=1);

namespace App\Infrastructure\Ordering;

use App\Infrastructure\Billing\Access\DatabaseBillingAccess;

final class PlantedImportsBillingInfrastructure
{
    public function __construct(private readonly DatabaseBillingAccess $access) {}
}
