<?php

// plant: app/Infrastructure/Billing/Cache/PlantedRedisTransaction.php
// check: pest
// expect: pass
// rule: Calling ->transaction() on a non-database client (such as Redis) does not trigger TXN-01

declare(strict_types=1);

namespace App\Infrastructure\Billing\Cache;

final readonly class PlantedRedisTransaction
{
    public function pipeline(object $redisClient): void
    {
        $redisClient->transaction(static fn (): null => null);
    }
}
