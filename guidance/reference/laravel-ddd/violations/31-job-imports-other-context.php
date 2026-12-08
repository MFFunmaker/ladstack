<?php

// plant: app/Jobs/Billing/PlantedJobImportsOtherContext.php
// check: pest
// by: Jobs\Billing imports nothing from Ordering
// rule: A job imports the Published Language of another context

declare(strict_types=1);

namespace App\Jobs\Billing;

use App\Application\Ordering\Published\Events\OrderPlaced;

final readonly class PlantedJobImportsOtherContext
{
    public function __construct(public OrderPlaced $event) {}

    public function handle(): void {}
}
