<?php

declare(strict_types=1);

namespace App\Application\Shared\DTOs;

use InvalidArgumentException;

/**
 * @template T
 */
final readonly class PageResult
{
    /**
     * @param  list<T>  $items
     */
    public function __construct(
        public array $items,
        public int $total,
        public int $page,
        public int $perPage,
    ) {
        if ($total < 0) {
            throw new InvalidArgumentException('Total item count cannot be negative.');
        }

        if ($page < 1) {
            throw new InvalidArgumentException('Page number must be at least 1.');
        }

        if ($perPage < 1) {
            throw new InvalidArgumentException('Items per page must be at least 1.');
        }

        // @phpstan-ignore function.alreadyNarrowedType (runtime guard against untyped callers)
        if (! array_is_list($items)) {
            throw new InvalidArgumentException('PageResult items must be a list.');
        }

        if (count($items) > $perPage) {
            throw new InvalidArgumentException('PageResult items count cannot exceed perPage.');
        }
    }
}
