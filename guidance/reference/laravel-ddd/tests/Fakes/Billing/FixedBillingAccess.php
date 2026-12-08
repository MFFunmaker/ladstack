<?php

declare(strict_types=1);

namespace Tests\Fakes\Billing;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Shared\DTOs\Actor;
use App\Application\Shared\DTOs\ActorKind;
use App\Domain\Billing\Enums\BillingRole;

/**
 * Gives every user the role that the test sets (blocking reserved system roles
 * for users) and resolves system actors through the same closed allowlist as
 * DatabaseBillingAccess.
 */
final class FixedBillingAccess implements BillingAccess
{
    /** @var array<string, BillingRole> */
    private const array SYSTEM_SOURCE_ROLES = [
        'listener:billing:send-invoice-issued-notice' => BillingRole::NoticeSender,
    ];

    public function __construct(private readonly BillingRole $userRole) {}

    public function roleOf(Actor $actor): BillingRole
    {
        return match ($actor->kind) {
            ActorKind::User => BillingRole::fromStoredUserRole($this->userRole->value),
            ActorKind::System => $actor->source === null
                ? BillingRole::None
                : (self::SYSTEM_SOURCE_ROLES[$actor->source] ?? BillingRole::None),
            ActorKind::Guest => BillingRole::None,
        };
    }
}
