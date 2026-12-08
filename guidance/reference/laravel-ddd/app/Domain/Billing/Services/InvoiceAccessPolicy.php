<?php

declare(strict_types=1);

namespace App\Domain\Billing\Services;

use App\Domain\Billing\Enums\BillingRole;
use App\Domain\Billing\Enums\InvoiceVisibility;

/**
 * Decides what a Billing role permits. It reads no data: the use case
 * fetches the role through an access port and passes it in.
 */
final readonly class InvoiceAccessPolicy
{
    public function mayIssue(BillingRole $role): bool
    {
        return $role === BillingRole::Admin || $role === BillingRole::Clerk;
    }

    public function mayVoid(BillingRole $role): bool
    {
        return $role === BillingRole::Admin;
    }

    public function visibilityFor(BillingRole $role): InvoiceVisibility
    {
        return match ($role) {
            BillingRole::Admin, BillingRole::Clerk => InvoiceVisibility::All,
            default => InvoiceVisibility::None,
        };
    }

    public function maySendNotices(BillingRole $role): bool
    {
        return $role === BillingRole::NoticeSender;
    }
}
