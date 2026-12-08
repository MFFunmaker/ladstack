<?php

// plant: app/Domain/Billing/Planted/PlantedUsesRootDbAlias.php
// check: pest
// by: Domain and Application use no root alias
// rule: Domain uses the root facade alias \DB

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedUsesRootDbAlias
{
    public function count(): int
    {
        return \DB::table('billing_invoices')->count();
    }
}
