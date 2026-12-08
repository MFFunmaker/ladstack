<?php

// plant: app/Domain/Billing/Planted/PlantedCallsCurlInit.php
// check: phpstan
// by: ddd.io.function
// rule: Domain calls curl_init(), which the pattern curl_*() covers

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsCurlInit
{
    public function run(string $url): mixed
    {
        return curl_init($url);
    }
}
