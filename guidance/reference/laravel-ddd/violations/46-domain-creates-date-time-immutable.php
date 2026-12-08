<?php

// plant: app/Domain/Billing/Planted/PlantedCreatesDateTimeImmutable.php
// check: phpstan
// by: ddd.clock.new
// rule: Domain creates a DateTimeImmutable with new

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

final class PlantedCreatesDateTimeImmutable
{
    public function year(): string
    {
        return (new \DateTimeImmutable)->format('Y');
    }
}
