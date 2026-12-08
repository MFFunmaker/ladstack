<?php

// plant: app/Domain/Billing/Repositories/PlantedTenantScopedRepository.php
// check: pest
// expect: pass
// rule: A repository port may pass a tenant/scope parameter before the aggregate root in save()

declare(strict_types=1);

namespace App\Domain\Billing\Repositories;

use App\Domain\Billing\Entities\Invoice;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Shared\ValueObjects\UserId;

interface PlantedTenantScopedRepository
{
    public function nextIdentity(): InvoiceId;

    public function save(UserId $scope, Invoice $invoice): int;
}
