<?php

// plant: routes/console.php
// check: pest
// expect: pass
// rule: routes/console.php may build Actor::system() for artisan console commands (ENT-05)

declare(strict_types=1);

use App\Application\Billing\DTOs\VoidInvoiceRequest;
use App\Application\Billing\UseCases\VoidInvoice;
use App\Application\Shared\DTOs\Actor;
use Illuminate\Support\Facades\Artisan;

Artisan::command('billing:void {id}', static function (VoidInvoice $void, string $id): void {
    $void->execute(new VoidInvoiceRequest(Actor::system('cli:billing:void'), $id, 1));
});
