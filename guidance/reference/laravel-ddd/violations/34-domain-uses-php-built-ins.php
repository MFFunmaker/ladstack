<?php

// plant: app/Domain/Billing/ValueObjects/PlantedUsesPhpBuiltIns.php
// check: pest
// expect: pass
// rule: Domain may use what PHP itself defines, with or without a leading backslash

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use InvalidArgumentException;
use Stringable;

final readonly class PlantedUsesPhpBuiltIns implements Stringable
{
    public function __construct(private string $value)
    {
        if (\strlen($value) > \PHP_INT_SIZE * 8) {
            throw new InvalidArgumentException('The value is too long.');
        }
    }

    public function __toString(): string
    {
        return \strtoupper($this->value);
    }

    public function isEmpty(): bool
    {
        return $this->value === '' ? \true : \false;
    }

    public function matches(\Countable $list): bool
    {
        return \count($list) === \strlen($this->value);
    }
}
