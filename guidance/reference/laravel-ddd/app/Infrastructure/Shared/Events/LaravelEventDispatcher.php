<?php

declare(strict_types=1);

namespace App\Infrastructure\Shared\Events;

use Illuminate\Contracts\Events\Dispatcher;
use Psr\EventDispatcher\EventDispatcherInterface;

/**
 * Laravel's dispatcher does not implement the PSR interface.
 * This adapter does, and passes each event to Laravel's dispatcher.
 */
final readonly class LaravelEventDispatcher implements EventDispatcherInterface
{
    public function __construct(private Dispatcher $events) {}

    public function dispatch(object $event): object
    {
        $this->events->dispatch($event);

        return $event;
    }
}
