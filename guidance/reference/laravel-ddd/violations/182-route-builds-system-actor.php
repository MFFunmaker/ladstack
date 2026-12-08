<?php

// plant: routes/planted-api.php
// check: pest
// by: route files reach nothing that IMP-08 forbids
// detail: Actor::system()
// rule: HTTP route files never build Actor::system() inside route closures (ENT-05)

declare(strict_types=1);

use App\Application\Billing\DTOs\VoidInvoiceRequest;
use App\Application\Billing\UseCases\VoidInvoice;
use App\Application\Shared\DTOs\Actor;
use Illuminate\Support\Facades\Route;

Route::post('/invoices/{id}/void', static fn (VoidInvoice $void, string $id): mixed => $void->execute(
    new VoidInvoiceRequest(Actor::system('api'), $id, 1),
));
