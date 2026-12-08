<?php

// plant: app/Events/PlantedBroadcastEvent.php
// check: pest
// by: Events reaches no database
// rule: A broadcast event cannot import the DB facade (IMP-08)

declare(strict_types=1);

namespace App\Events;

use Illuminate\Support\Facades\DB;

final readonly class PlantedBroadcastEvent
{
    public function count(): int
    {
        return DB::table('billing_invoices')->count();
    }
}
