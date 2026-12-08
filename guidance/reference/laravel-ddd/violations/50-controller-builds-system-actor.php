<?php

// plant: app/Http/Controllers/Billing/PlantedBuildsSystemActor.php
// check: phpstan
// by: ddd.actor.system
// rule: A controller builds a system actor

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use App\Application\Shared\DTOs\Actor;

final class PlantedBuildsSystemActor
{
    public function actor(): Actor
    {
        return Actor::system('http:public');
    }
}
