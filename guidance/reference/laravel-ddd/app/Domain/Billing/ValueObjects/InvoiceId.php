<?php

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use InvalidArgumentException;

final readonly class InvoiceId
{
    private function __construct(public string $value) {}

    public static function fromString(string $value): self
    {
        if (preg_match('/\A[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/i', $value) !== 1) {
            throw new InvalidArgumentException('An invoice ID must be a UUIDv7.');
        }

        return new self(strtolower($value));
    }

    public function equals(self $other): bool
    {
        return $this->value === $other->value;
    }
}
