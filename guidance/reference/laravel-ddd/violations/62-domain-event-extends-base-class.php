<?php

// plant: app/Domain/Billing/Events/PlantedEventExtendsBase.php
// check: pest
// by: domain events are plain final readonly classes with no parent class and no trait
// rule: A domain event extends a base class

declare(strict_types=1);

namespace App\Domain\Billing\Events;

use App\Domain\Shared\AggregateRoot;

final class PlantedEventExtendsBase extends AggregateRoot
{
    public function __construct(public readonly string $id) {}
}
