<?php

// plant: app/Application/Billing/Contracts/PlantedInvoiceArchive.php
// check: phpstan
// by: ddd.io.class
// rule: A port must not take SplFileInfo (whose openFile() performs direct filesystem I/O); use a pure DTO instead (INF-12)

declare(strict_types=1);

namespace App\Application\Billing\Contracts;

use SplFileInfo;

interface PlantedInvoiceArchive
{
    public function store(string $invoiceId, SplFileInfo $document): void;
}
