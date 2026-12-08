<?php

// plant: app/Domain/Billing/Entities/InvoiceLine.php
// check: pest
// by: every file in architecture-legacy.php exempts only itself
// legacy: app/Domain/Billing/Entities/Invoice.php
// rule: A file in architecture-legacy.php has a class name that starts the name of a class that is not listed

declare(strict_types=1);

namespace App\Domain\Billing\Entities;

final class InvoiceLine
{
    public function __construct(public readonly string $description) {}
}
