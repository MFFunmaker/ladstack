<?php

declare(strict_types=1);

namespace Tests\Fakes\Shared;

use Psr\EventDispatcher\EventDispatcherInterface;

/**
 * Keeps every dispatched event, and notes a dispatch that happens while
 * the transaction callback is still running.
 */
final class RecordingEventDispatcher implements EventDispatcherInterface
{
    /** @var list<object> */
    public array $events = [];

    public bool $dispatchedInsideTransaction = false;

    public function __construct(private readonly ImmediateTransactionBoundary $transaction) {}

    public function dispatch(object $event): object
    {
        if ($this->transaction->isOpen()) {
            $this->dispatchedInsideTransaction = true;
        }

        $this->events[] = $event;

        return $event;
    }
}
