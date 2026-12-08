<?php

// plant: app/Domain/Billing/Planted/PlantedCallsMail.php
// check: phpstan
// by: ddd.io.function
// rule: Domain sends mail with mail()

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCallsMail
{
    public function run(string $to): bool
    {
        return mail($to, 'Subject', 'Body');
    }
}
