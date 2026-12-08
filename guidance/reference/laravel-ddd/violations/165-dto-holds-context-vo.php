<?php

// plant: app/Application/Billing/DTOs/PlantedLeakyDto.php
// check: pest
// by: DTOs hold no entity, context value object, or Eloquent model
// rule: A DTO must not hold a context value object (APP-05)

declare(strict_types=1);

namespace App\Application\Billing\DTOs;

use App\Domain\Billing\ValueObjects\InvoiceNumber;

final readonly class PlantedLeakyDto
{
    public function __construct(public InvoiceNumber $number) {}
}
