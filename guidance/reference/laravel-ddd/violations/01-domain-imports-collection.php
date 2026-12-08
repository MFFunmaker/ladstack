<?php

// plant: app/Domain/Billing/Planted/PlantedImportsCollection.php
// check: pest
// by: Domain\Billing uses only its own context
// rule: Domain imports Illuminate\Support\Collection

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Illuminate\Support\Collection;

final class PlantedImportsCollection
{
    /** @return Collection<int, string> */
    public function numbers(): Collection
    {
        return new Collection(['INV-000001']);
    }
}
