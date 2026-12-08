<?php

// plant: app/Application/Billing/UseCases/ShowPlantedStatus.php
// check: pest
// by: a read use case injects no transaction, no dispatcher, and no repository or side-effect port
// rule: A read use case cannot inject a port outside the APP-07 allowlist (APP-07)

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Shared\Attributes\NoAuthorization;
use App\Application\Shared\Contracts\EventIdGenerator;

#[NoAuthorization(reason: 'Fixture for APP-07 strict constructor allowlist.')]
final readonly class ShowPlantedStatus
{
    public function __construct(private EventIdGenerator $ids) {}

    public function execute(): string
    {
        return $this->ids->next();
    }
}
