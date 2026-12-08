<?php

// plant: app/Domain/Billing/Planted/PlantedCommaRootAlias.php
// check: pest
// by: Domain and Application use no root alias
// rule: Domain imports a root facade alias in the second position of a comma-separated use statement

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Countable, DB;

final class PlantedCommaRootAlias
{
    /** @return list<string> */
    public function run(): array
    {
        return [Countable::class, DB::class];
    }
}
