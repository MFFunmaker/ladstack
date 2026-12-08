<?php

// plant: app/Http/Webhooks/Billing/PlantedVerifiedWebhook.php
// check: phpstan
// expect: pass
// rule: A webhook controller under app/Http/Webhooks may build a system actor

declare(strict_types=1);

namespace App\Http\Webhooks\Billing;

use App\Application\Shared\DTOs\Actor;

final class PlantedVerifiedWebhook
{
    /**
     * Call this only after the signature of the request is verified.
     */
    public function actor(): Actor
    {
        return Actor::system('webhook:billing:payment-provider');
    }
}
