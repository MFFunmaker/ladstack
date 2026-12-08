<?php

// plant: app/Domain/Billing/Services/PlantedUsesPdoSqlite.php
// check: phpstan
// by: ddd.io.class
// rule: Domain never instantiates PHP 8.4 Pdo\Sqlite (TEST-09)

declare(strict_types=1);

namespace App\Domain\Billing\Services;

use Pdo\Sqlite;

final readonly class PlantedUsesPdoSqlite
{
    public function open(): Sqlite
    {
        return new Sqlite('sqlite::memory:');
    }
}
