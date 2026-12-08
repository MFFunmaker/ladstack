<?php

declare(strict_types=1);

namespace App\Application\Shared\DTOs;

use InvalidArgumentException;

final readonly class PageRequest
{
    public const int MAX_PER_PAGE = 100;

    public function __construct(
        public int $page = 1,
        public int $perPage = 25,
    ) {
        if ($page < 1) {
            throw new InvalidArgumentException('Page number must be at least 1.');
        }

        if ($perPage < 1 || $perPage > self::MAX_PER_PAGE) {
            throw new InvalidArgumentException('Items per page must be between 1 and '.self::MAX_PER_PAGE.'.');
        }
    }
}
