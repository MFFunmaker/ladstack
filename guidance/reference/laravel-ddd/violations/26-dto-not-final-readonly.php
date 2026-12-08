<?php

// plant: app/Application/Billing/DTOs/PlantedMutableDto.php
// check: pest
// by: value objects, DTOs, and events are final readonly classes
// rule: A DTO is not a final readonly class

declare(strict_types=1);

namespace App\Application\Billing\DTOs;

class PlantedMutableDto
{
    public function __construct(public string $invoiceId) {}
}
