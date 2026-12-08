<?php

// plant: app/Application/Shared/Planted/PlantedSharedImportsIlluminate.php
// check: pest
// by: Application\Shared uses only itself
// rule: Application\Shared imports an Illuminate contract

declare(strict_types=1);

namespace App\Application\Shared\Planted;

use Illuminate\Contracts\Cache\Repository;

final class PlantedSharedImportsIlluminate
{
    public function __construct(private readonly Repository $cache) {}

    public function has(string $key): bool
    {
        return $this->cache->has($key);
    }
}
