<?php

// plant: app/Application/Billing/UseCases/PlantedCallsAnotherUseCase.php
// check: pest
// by: no use case references another use case
// rule: A use case uses another use case

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Billing\DTOs\IssueInvoiceRequest;

final class PlantedCallsAnotherUseCase
{
    public function __construct(
        private readonly BillingAccess $access,
        private readonly IssueInvoice $issueInvoice,
    ) {}

    public function execute(IssueInvoiceRequest $request): void
    {
        $this->access->roleOf($request->actor);
        $this->issueInvoice->execute($request);
    }
}
