<?php

declare(strict_types=1);

namespace App\Application\Shared\DTOs;

enum ActorKind: string
{
    case User = 'user';
    case System = 'system';
    case Guest = 'guest';
}
