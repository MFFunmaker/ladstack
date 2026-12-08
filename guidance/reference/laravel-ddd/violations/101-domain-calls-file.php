<?php

// plant: app/Domain/Billing/Planted/PlantedCallsFile.php
// check: phpstan
// by: ddd.io.function
// rule: Domain reads a file with file()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsFile
{
    public function run(string $path): mixed
    {
        return file($path);
    }
}
