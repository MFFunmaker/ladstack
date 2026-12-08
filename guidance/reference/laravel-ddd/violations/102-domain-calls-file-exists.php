<?php

// plant: app/Domain/Billing/Planted/PlantedCallsFileExists.php
// check: phpstan
// by: ddd.io.function
// rule: Domain calls file_exists(), which the pattern file_*() covers

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsFileExists
{
    public function run(string $path): bool
    {
        return file_exists($path);
    }
}
