<?php

declare(strict_types=1);

use App\Application\Billing\DTOs\IssueInvoiceRequest;
use App\Application\Billing\Published\Events\InvoiceIssued as PublishedInvoiceIssued;
use App\Application\Billing\UseCases\IssueInvoice;
use App\Application\Shared\DTOs\Actor;
use App\Application\Shared\Exceptions\UnauthorizedAction;
use App\Domain\Billing\Enums\BillingRole;
use App\Domain\Billing\Events\InvoiceIssued;
use App\Domain\Billing\Exceptions\InvalidInvoiceNumber;
use App\Domain\Billing\Services\InvoiceAccessPolicy;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Shared\ValueObjects\UserId;
use Carbon\CarbonImmutable;
use Tests\Fakes\Billing\FixedBillingAccess;
use Tests\Fakes\Billing\InMemoryInvoiceRepository;
use Tests\Fakes\Shared\FrozenClock;
use Tests\Fakes\Shared\ImmediateTransactionBoundary;
use Tests\Fakes\Shared\RecordingEventDispatcher;
use Tests\Fakes\Shared\SequentialEventIdGenerator;

/**
 * @return array{IssueInvoice, InMemoryInvoiceRepository, ImmediateTransactionBoundary, RecordingEventDispatcher, FrozenClock}
 */
function issueInvoice(BillingRole $role): array
{
    $invoices = new InMemoryInvoiceRepository;
    $transaction = new ImmediateTransactionBoundary;
    $events = new RecordingEventDispatcher($transaction);
    $clock = new FrozenClock(CarbonImmutable::parse('2026-01-15 10:00:00', 'UTC'));

    $useCase = new IssueInvoice(
        $invoices,
        new FixedBillingAccess($role),
        new InvoiceAccessPolicy,
        $transaction,
        $events,
        new SequentialEventIdGenerator,
        $clock,
    );

    return [$useCase, $invoices, $transaction, $events, $clock];
}

function clerk(): Actor
{
    return Actor::user(UserId::fromString('01900000-0000-7000-8000-00000000aaaa'));
}

it('issues an invoice and returns the version that save returned', function (): void {
    [$useCase, $invoices] = issueInvoice(BillingRole::Clerk);

    $result = $useCase->execute(new IssueInvoiceRequest(clerk(), 'INV-000001'));

    $stored = $invoices->findById(InvoiceId::fromString($result->invoiceId));

    expect($result->version)->toBe(1)
        ->and($stored)->not->toBeNull()
        ->and($stored?->version())->toBe(1)
        ->and($stored?->number()->value)->toBe('INV-000001');
});

it('dispatches the domain event and then the integration event, after the transaction returns', function (): void {
    [$useCase, , $transaction, $events, $clock] = issueInvoice(BillingRole::Clerk);

    $result = $useCase->execute(new IssueInvoiceRequest(clerk(), 'INV-000001'));

    expect($transaction->runs)->toBe(1)
        ->and($events->dispatchedInsideTransaction)->toBeFalse()
        ->and($events->events)->toHaveCount(2)
        ->and($events->events[0])->toBeInstanceOf(InvoiceIssued::class)
        ->and($events->events[1])->toBeInstanceOf(PublishedInvoiceIssued::class)
        ->and($events->events[1]->eventId)->toBe('01900000-0000-7000-8000-000000000001')
        ->and($events->events[1]->invoiceId)->toBe($result->invoiceId)
        ->and($clock->reads)->toBe(1);
});

it('refuses an actor whose role may not issue invoices', function (BillingRole $role, Actor $actor): void {
    [$useCase, , $transaction, $events] = issueInvoice($role);

    expect(fn () => $useCase->execute(new IssueInvoiceRequest($actor, 'INV-000001')))
        ->toThrow(UnauthorizedAction::class);

    expect($transaction->runs)->toBe(0)
        ->and($events->events)->toBe([]);
})->with([
    'a user with no role' => [BillingRole::None, fn () => clerk()],
    'a guest' => [BillingRole::Admin, fn () => Actor::guest()],
    'a system actor' => [BillingRole::Admin, fn () => Actor::system('cli:billing:test')],
]);

it('refuses a malformed number before it opens the transaction', function (): void {
    [$useCase, , $transaction, $events] = issueInvoice(BillingRole::Clerk);

    expect(fn () => $useCase->execute(new IssueInvoiceRequest(clerk(), 'not-a-number')))
        ->toThrow(InvalidInvoiceNumber::class);

    expect($transaction->runs)->toBe(0)
        ->and($events->events)->toBe([]);
});
