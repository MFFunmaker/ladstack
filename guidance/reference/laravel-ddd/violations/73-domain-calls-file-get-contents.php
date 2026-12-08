<?php

// plant: app/Domain/Billing/Planted/PlantedCallsFileGetContents.php
// check: phpstan
// by: ddd.io.function
// rule: Domain performs direct filesystem I/O via file_get_contents()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsFileGetContents
{
    public function read(string $path): string|false
    {
        return file_get_contents($path);
    }
}
