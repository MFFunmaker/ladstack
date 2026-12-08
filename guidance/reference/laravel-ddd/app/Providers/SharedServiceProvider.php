<?php

declare(strict_types=1);

namespace App\Providers;

use App\Application\Shared\Contracts\EventIdGenerator;
use App\Application\Shared\Contracts\ProcessedEvents;
use App\Application\Shared\Contracts\TransactionBoundary;
use App\Infrastructure\Shared\Events\DatabaseProcessedEvents;
use App\Infrastructure\Shared\Events\LaravelEventDispatcher;
use App\Infrastructure\Shared\Identity\UuidEventIdGenerator;
use App\Infrastructure\Shared\Persistence\DatabaseTransactionBoundary;
use App\Infrastructure\Shared\Time\SystemClock;
use Illuminate\Support\ServiceProvider;
use Psr\Clock\ClockInterface;
use Psr\EventDispatcher\EventDispatcherInterface;

/**
 * Binds the shared ports to their adapters. Laravel binds neither PSR
 * interface by default, so both bindings are required.
 */
final class SharedServiceProvider extends ServiceProvider
{
    /** @var array<class-string, class-string> */
    public array $bindings = [
        TransactionBoundary::class => DatabaseTransactionBoundary::class,
        EventDispatcherInterface::class => LaravelEventDispatcher::class,
        ClockInterface::class => SystemClock::class,
        EventIdGenerator::class => UuidEventIdGenerator::class,
        ProcessedEvents::class => DatabaseProcessedEvents::class,
    ];
}
