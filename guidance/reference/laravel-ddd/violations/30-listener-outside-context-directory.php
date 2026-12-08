<?php

// plant: app/Listeners/PlantedLooseListener.php
// check: pest
// by: every listener and every job is in a context directory
// rule: A listener is at the root of app/Listeners

declare(strict_types=1);

namespace App\Listeners;

final readonly class PlantedLooseListener
{
    public function handle(object $event): void {}
}
