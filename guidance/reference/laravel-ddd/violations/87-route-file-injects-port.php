<?php

// plant: routes/planted.php
// check: pest
// by: route files reach nothing that IMP-08 forbids
// rule: A route closure injects a repository port

declare(strict_types=1);

use App\Domain\Billing\Repositories\InvoiceRepository;
use Illuminate\Support\Facades\Route;

Route::get('/planted', static fn (InvoiceRepository $invoices): string => $invoices->nextIdentity()->value);
