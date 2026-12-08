<?php

// plant: app/Domain/Billing/Planted/PlantedCreatesPdo.php
// check: phpstan
// by: ddd.io.class
// rule: Domain opens a database connection with PDO

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use PDO;

final class PlantedCreatesPdo
{
    public function run(string $dsn): PDO
    {
        return new PDO($dsn);
    }
}
