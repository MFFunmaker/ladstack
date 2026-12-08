<?php

// plant: app/Domain/Billing/Planted/PlantedOpensFile.php
// check: phpstan
// by: ddd.io.class
// rule: Domain opens a file with SplFileObject

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use SplFileObject;

final class PlantedOpensFile
{
    public function run(string $path): string
    {
        return (string) (new SplFileObject($path))->fgets();
    }
}
