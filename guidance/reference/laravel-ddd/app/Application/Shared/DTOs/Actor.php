<?php

declare(strict_types=1);

namespace App\Application\Shared\DTOs;

use App\Domain\Shared\ValueObjects\UserId;
use InvalidArgumentException;

/**
 * The party that starts a use case. Every Request DTO carries one.
 * It holds no roles and no permissions: a use case reads those through
 * an access port.
 */
final readonly class Actor
{
    private function __construct(
        public ActorKind $kind,
        public ?UserId $userId = null,
        public ?string $source = null,
    ) {}

    /**
     * A signed-in user.
     */
    public static function user(UserId $userId): self
    {
        return new self(ActorKind::User, userId: $userId);
    }

    /**
     * The application itself: a command, a scheduled task, a listener, or
     * a verified webhook. The source names the entrypoint.
     */
    public static function system(string $source): self
    {
        if (trim($source) === '') {
            throw new InvalidArgumentException('A system actor must name its source.');
        }

        return new self(ActorKind::System, source: $source);
    }

    /**
     * A visitor who is not signed in. A use case denies a guest unless
     * its policy explicitly permits guests.
     */
    public static function guest(): self
    {
        return new self(ActorKind::Guest);
    }
}
