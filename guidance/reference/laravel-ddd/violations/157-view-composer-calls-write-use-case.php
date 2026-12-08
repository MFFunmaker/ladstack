<?php

// plant: app/View/Composers/Billing/PlantedWriteComposer.php
// check: pest
// by: app/View calls only read use cases
// rule: A view composer in app/View must call read use cases only, never a write use case (ENT-14)

declare(strict_types=1);

namespace App\View\Composers\Billing;

use App\Application\Billing\UseCases\IssueInvoice;

final readonly class PlantedWriteComposer
{
    public function __construct(private IssueInvoice $issueInvoice) {}
}
