<?php

// plant: routes/planted.php
// check: pest
// expect: pass
// rule: A route file names a controller class, and a closure reads only the uuid of the user and calls a use case

declare(strict_types=1);

use App\Application\Billing\DTOs\ShowInvoiceRequest;
use App\Application\Billing\UseCases\ShowInvoice;
use App\Application\Shared\DTOs\Actor;
use App\Domain\Shared\ValueObjects\UserId;
use App\Http\Controllers\Billing\IssueInvoiceController;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Route;

Route::post('/invoices', IssueInvoiceController::class);

Route::get('/invoices/{id}', static fn (Request $request, ShowInvoice $showInvoice, string $id) => $showInvoice->execute(new ShowInvoiceRequest(
    actor: Actor::user(UserId::fromString($request->user()->uuid)),
    invoiceId: $id,
)));
