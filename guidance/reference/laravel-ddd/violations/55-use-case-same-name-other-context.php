<?php

// plant: app/Application/Ordering/UseCases/ShowInvoice.php
// check: pest
// expect: pass
// rule: Two bounded contexts may each have a use case with the same short name

declare(strict_types=1);

namespace App\Application\Ordering\UseCases;

use App\Application\Shared\Attributes\NoAuthorization;

#[NoAuthorization(reason: 'Fixture proving identical use-case names across contexts do not false-positive.')]
final readonly class ShowInvoice
{
    public function execute(): void {}
}
