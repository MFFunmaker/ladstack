<?php

declare(strict_types=1);

namespace App\Infrastructure\Billing\Access;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Shared\DTOs\Actor;
use App\Application\Shared\DTOs\ActorKind;
use App\Domain\Billing\Enums\BillingRole;
use App\Infrastructure\Shared\Persistence\TranslatesQueryExceptions;
use Illuminate\Database\QueryException;
use Illuminate\Support\Facades\DB;

/**
 * Returns the Billing role of an actor. It returns a fact and makes no decision.
 * System actors resolve through a closed allowlist of trusted sources; user
 * rows can never resolve to a reserved system role.
 */
final readonly class DatabaseBillingAccess implements BillingAccess
{
    use TranslatesQueryExceptions;

    /** @var array<string, BillingRole> */
    private const array SYSTEM_SOURCE_ROLES = [
        'listener:billing:send-invoice-issued-notice' => BillingRole::NoticeSender,
    ];

    public function __construct(private ?string $connection = null) {}

    public function roleOf(Actor $actor): BillingRole
    {
        if ($actor->kind === ActorKind::System) {
            return $actor->source === null
                ? BillingRole::None
                : (self::SYSTEM_SOURCE_ROLES[$actor->source] ?? BillingRole::None);
        }

        if ($actor->kind === ActorKind::Guest || $actor->userId === null) {
            return BillingRole::None;
        }

        try {
            $role = DB::connection($this->connection)
                ->table('billing_role_assignments')
                ->where('user_uuid', $actor->userId->value)
                ->value('role');
        } catch (QueryException $exception) {
            throw $this->persistenceFailure($exception, 'Could not read the Billing role.');
        }

        return BillingRole::fromStoredUserRole(is_string($role) ? $role : null);
    }
}
