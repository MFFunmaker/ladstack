<?php

// plant: app/Services/Legacy/PlantedLegacyService.php
// check: pest
// expect: pass
// legacy: app/Services
// rule: A directory in architecture-legacy.php exempts everything under it, also an undocumented top-level directory

declare(strict_types=1);

namespace App\Services\Legacy;

use App\Models\Billing\Invoice;

final class PlantedLegacyService
{
    public function count(): int
    {
        return Invoice::query()->count();
    }
}
