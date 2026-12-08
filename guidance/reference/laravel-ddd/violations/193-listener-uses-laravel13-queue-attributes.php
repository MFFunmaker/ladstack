<?php

// plant: app/Listeners/Billing/PlantedAttributedListener.php
// check: pest
// expect: pass
// rule: Queued listeners using Laravel 13 #[Tries] and #[Backoff] attributes satisfy ENT-10

declare(strict_types=1);

namespace App\Listeners\Billing;

use App\Domain\Billing\Events\InvoiceIssued;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Queue\Attributes\Backoff;
use Illuminate\Queue\Attributes\Tries;
use Illuminate\Queue\InteractsWithQueue;

#[Tries(5)]
#[Backoff([10, 60, 300])]
final class PlantedAttributedListener implements ShouldQueue
{
    use InteractsWithQueue;

    public function handle(InvoiceIssued $event): void {}
}
