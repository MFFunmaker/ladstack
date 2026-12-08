<?php

// plant: app/Application/Billing/UseCases/PlantedWithNoAuthorizationAttribute.php
// check: pest
// expect: pass
// rule: A use case that carries #[NoAuthorization] needs no access port

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Shared\Attributes\NoAuthorization;

#[NoAuthorization(reason: 'The list of invoice statuses is public reference data.')]
final readonly class PlantedWithNoAuthorizationAttribute
{
    /**
     * @return list<string>
     */
    public function execute(): array
    {
        return ['issued', 'voided'];
    }
}
