<?php

declare(strict_types=1);

namespace App\Application\Billing\Contracts;

use App\Application\Shared\Contracts\AccessPort;
use App\Application\Shared\DTOs\Actor;
use App\Domain\Billing\Enums\BillingRole;

/**
 * Access-control port of the Billing context. It returns a fact about the
 * actor. It never returns "allowed" or "denied": a domain policy decides that.
 */
interface BillingAccess extends AccessPort
{
    public function roleOf(Actor $actor): BillingRole;
}
