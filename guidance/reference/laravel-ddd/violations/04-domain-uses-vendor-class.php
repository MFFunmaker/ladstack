<?php

// plant: app/Domain/Billing/Planted/PlantedUsesVendorClass.php
// check: pest
// by: Domain\Billing uses only its own context
// rule: Domain uses a vendor class that is not under Illuminate (Symfony\Component\Uid\Uuid)

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Symfony\Component\Uid\Uuid;

final class PlantedUsesVendorClass
{
    public function mint(): string
    {
        return (string) Uuid::v7();
    }
}
