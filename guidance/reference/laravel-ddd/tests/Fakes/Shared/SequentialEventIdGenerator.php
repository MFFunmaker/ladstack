<?php

declare(strict_types=1);

namespace Tests\Fakes\Shared;

use App\Application\Shared\Contracts\EventIdGenerator;

final class SequentialEventIdGenerator implements EventIdGenerator
{
    private int $sequence = 0;

    public function next(): string
    {
        return sprintf('01900000-0000-7000-8000-%012d', ++$this->sequence);
    }
}
