<?php

// plant: app/Domain/Billing/Repositories/PlantedNumberRepository.php
// check: pest
// by: every repository port supplies identity and stores an aggregate root
// rule: A repository port stores a class that is not an aggregate root

declare(strict_types=1);

namespace App\Domain\Billing\Repositories;

use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Billing\ValueObjects\InvoiceNumber;

interface PlantedNumberRepository
{
    public function nextIdentity(): InvoiceId;

    public function save(InvoiceNumber $number): void;
}
