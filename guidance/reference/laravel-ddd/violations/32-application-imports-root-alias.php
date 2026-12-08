<?php

// plant: app/Application/Billing/Planted/PlantedImportsRootAlias.php
// check: pest
// by: Domain and Application use no root alias
// rule: Application imports the root alias Str with a use statement

declare(strict_types=1);

namespace App\Application\Billing\Planted;

use Str;

final class PlantedImportsRootAlias
{
    public function upper(string $number): string
    {
        return Str::upper($number);
    }
}
