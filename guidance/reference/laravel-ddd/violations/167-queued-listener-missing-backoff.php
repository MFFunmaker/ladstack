<?php

// plant: app/Listeners/Billing/PlantedQueuedWithoutBackoff.php
// check: pest
// by: queued jobs and listeners use InteractsWithQueue and declare attempts and backoff
// rule: A queued listener must declare backoff alongside attempts (ENT-10)

declare(strict_types=1);

namespace App\Listeners\Billing;

use App\Domain\Billing\Events\InvoiceIssued;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Queue\InteractsWithQueue;

final class PlantedQueuedWithoutBackoff implements ShouldQueue
{
    use InteractsWithQueue;

    public int $tries = 3;

    public function handle(InvoiceIssued $event): void {}
}
