<?php

// plant: app/Infrastructure/Shared/PlantedLeakyShared.php
// check: pest
// by: Infrastructure\Shared imports nothing from Billing
// rule: Infrastructure\Shared must not import a bounded context (IMP-05, DUR-04)

declare(strict_types=1);

namespace App\Infrastructure\Shared;

use App\Models\Billing\Invoice;

final readonly class PlantedLeakyShared
{
    public function className(): string
    {
        return Invoice::class;
    }
}
