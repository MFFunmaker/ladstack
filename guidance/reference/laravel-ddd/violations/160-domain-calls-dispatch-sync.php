<?php

// plant: app/Domain/Billing/Services/PlantedCallsDispatchSync.php
// check: pest
// by: Domain and Application use no root alias
// rule: Domain never calls static Thing::dispatchSync() (EVT-03)

declare(strict_types=1);

namespace App\Domain\Billing\Services;

final readonly class PlantedCallsDispatchSync
{
    public static function dispatchSync(): void {}

    public function trigger(): void
    {
        self::dispatchSync();
    }
}
