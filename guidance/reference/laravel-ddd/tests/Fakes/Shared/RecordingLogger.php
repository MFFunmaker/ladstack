<?php

declare(strict_types=1);

namespace Tests\Fakes\Shared;

use Psr\Log\AbstractLogger;
use Stringable;

/**
 * Keeps every log record, so that a test can assert what a use case logged.
 */
final class RecordingLogger extends AbstractLogger
{
    /** @var list<array{level: string, message: string, context: array<mixed>}> */
    public array $records = [];

    /**
     * @param  array<mixed>  $context
     */
    public function log($level, string|Stringable $message, array $context = []): void
    {
        $this->records[] = ['level' => (string) $level, 'message' => (string) $message, 'context' => $context];
    }
}
