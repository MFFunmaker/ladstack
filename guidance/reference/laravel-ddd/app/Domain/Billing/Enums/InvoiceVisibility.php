<?php

declare(strict_types=1);

namespace App\Domain\Billing\Enums;

/**
 * Visibility scope returned by the policy and passed explicitly to query ports.
 */
enum InvoiceVisibility: string
{
    case All = 'all';
    case None = 'none';
}
