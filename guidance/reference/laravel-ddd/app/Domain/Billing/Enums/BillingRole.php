<?php

declare(strict_types=1);

namespace App\Domain\Billing\Enums;

/**
 * The role that an actor has in the Billing context.
 * An access port returns it as a fact. A policy decides what it permits.
 */
enum BillingRole: string
{
    case Admin = 'admin';
    case Clerk = 'clerk';
    case NoticeSender = 'notice_sender';
    case None = 'none';

    /**
     * Converts a persisted user-role value. Reserved system roles are never
     * assignable to human users and map to None.
     */
    public static function fromStoredUserRole(?string $value): self
    {
        return match ($value) {
            self::Admin->value => self::Admin,
            self::Clerk->value => self::Clerk,
            default => self::None,
        };
    }
}
