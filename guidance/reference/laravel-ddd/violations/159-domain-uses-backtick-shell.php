<?php

// plant: app/Domain/Billing/Services/PlantedBacktickShell.php
// check: pest
// by: Domain and Application use no root alias
// rule: Domain never executes shell commands via backticks (DOM-01)

declare(strict_types=1);

namespace App\Domain\Billing\Services;

final readonly class PlantedBacktickShell
{
    public function who(): string
    {
        return (string) `whoami`;
    }
}
