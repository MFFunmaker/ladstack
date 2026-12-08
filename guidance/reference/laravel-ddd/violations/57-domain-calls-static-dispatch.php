<?php

// plant: app/Domain/Billing/Planted/PlantedCallsStaticDispatch.php
// check: pest
// by: Domain and Application use no root alias
// rule: Domain calls Thing::dispatch() statically

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsStaticDispatch
{
    public static function dispatch(): void {}

    public function trigger(): void
    {
        self::dispatch();
    }
}
