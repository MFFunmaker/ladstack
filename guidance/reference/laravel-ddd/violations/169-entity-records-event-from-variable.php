<?php

// plant: app/Domain/Billing/Entities/PlantedVariableEvent.php
// check: pest
// by: domain and integration events are constructed inline with new
// rule: An aggregate must pass inline new to record() rather than a variable (EVT-01)

declare(strict_types=1);

namespace App\Domain\Billing\Entities;

use App\Domain\Billing\Events\InvoiceVoided;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Shared\AggregateRoot;
use Carbon\CarbonImmutable;

final class PlantedVariableEvent extends AggregateRoot
{
    public function cancel(InvoiceId $id, CarbonImmutable $at): void
    {
        $event = new InvoiceVoided($id, $at);
        $this->record($event);
    }
}
