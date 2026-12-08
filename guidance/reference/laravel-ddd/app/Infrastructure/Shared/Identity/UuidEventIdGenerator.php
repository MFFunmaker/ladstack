<?php

declare(strict_types=1);

namespace App\Infrastructure\Shared\Identity;

use App\Application\Shared\Contracts\EventIdGenerator;
use Illuminate\Support\Str;

final readonly class UuidEventIdGenerator implements EventIdGenerator
{
    public function next(): string
    {
        return (string) Str::uuid7();
    }
}
