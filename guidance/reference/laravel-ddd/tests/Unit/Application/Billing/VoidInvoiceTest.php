<?php

declare(strict_types=1);

use App\Application\Billing\DTOs\VoidInvoiceRequest;
use App\Application\Billing\UseCases\VoidInvoice;
use App\Application\Shared\DTOs\Actor;
use App\Application\Shared\Exceptions\ResourceNotFound;
use App\Application\Shared\Exceptions\UnauthorizedAction;
use App\Domain\Billing\Entities\Invoice;
use App\Domain\Billing\Enums\BillingRole;
use App\Domain\Billing\Enums\InvoiceStatus;
use App\Domain\Billing\Events\InvoiceVoided;
use App\Domain\Billing\Exceptions\InvoiceAlreadyVoided;
use App\Domain\Billing\Services\InvoiceAccessPolicy;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use App\Domain\Shared\Exceptions\StaleRevision;
use App\Domain\Shared\ValueObjects\UserId;
use Carbon\CarbonImmutable;
use Tests\Fakes\Billing\FixedBillingAccess;
use Tests\Fakes\Billing\InMemoryInvoiceRepository;
use Tests\Fakes\Shared\FrozenClock;
use Tests\Fakes\Shared\ImmediateTransactionBoundary;
use Tests\Fakes\Shared\RecordingEventDispatcher;

/**
 * @return array{VoidInvoice, InMemoryInvoiceRepository, RecordingEventDispatcher, string}
 */
function voidInvoice(BillingRole $role): array
{
    $invoices = new InMemoryInvoiceRepository;
    $transaction = new ImmediateTransactionBoundary;
    $events = new RecordingEventDispatcher($transaction);

    // Store one invoice. The repository puts it at version 1.
    $invoice = Invoice::issue(
        $invoices->nextIdentity(),
        new InvoiceNumber('INV-000001'),
        CarbonImmutable::parse('2026-01-15 10:00:00', 'UTC'),
    );
    $invoices->save($invoice);

    $useCase = new VoidInvoice(
        $invoices,
        new FixedBillingAccess($role),
        new InvoiceAccessPolicy,
        $transaction,
        $events,
        new FrozenClock(CarbonImmutable::parse('2026-01-16 09:00:00', 'UTC')),
    );

    return [$useCase, $invoices, $events, $invoice->id()->value];
}

function admin(): Actor
{
    return Actor::user(UserId::fromString('01900000-0000-7000-8000-00000000bbbb'));
}

it('voids the invoice and returns the new version', function (): void {
    [$useCase, $invoices, $events, $invoiceId] = voidInvoice(BillingRole::Admin);

    $result = $useCase->execute(new VoidInvoiceRequest(admin(), $invoiceId, expectedVersion: 1));

    $stored = $invoices->findById(App\Domain\Billing\ValueObjects\InvoiceId::fromString($invoiceId));

    expect($result->version)->toBe(2)
        ->and($stored?->version())->toBe(2)
        ->and($stored?->status())->toBe(InvoiceStatus::Voided)
        ->and($events->dispatchedInsideTransaction)->toBeFalse()
        ->and($events->events)->toHaveCount(1)
        ->and($events->events[0])->toBeInstanceOf(InvoiceVoided::class);
});

it('refuses an edit that was made from an older version', function (): void {
    [$useCase, $invoices, $events, $invoiceId] = voidInvoice(BillingRole::Admin);

    try {
        $useCase->execute(new VoidInvoiceRequest(admin(), $invoiceId, expectedVersion: 0));
        $this->fail('Expected StaleRevision.');
    } catch (StaleRevision $exception) {
        expect($exception->userSupplied)->toBeTrue();
    }

    $stored = $invoices->findById(App\Domain\Billing\ValueObjects\InvoiceId::fromString($invoiceId));

    expect($stored?->status())->toBe(InvoiceStatus::Issued)
        ->and($stored?->version())->toBe(1)
        ->and($events->events)->toBe([]);
});

it('refuses a second void made from the version that the first void returned', function (): void {
    [$useCase, , , $invoiceId] = voidInvoice(BillingRole::Admin);

    $first = $useCase->execute(new VoidInvoiceRequest(admin(), $invoiceId, expectedVersion: 1));

    expect(fn () => $useCase->execute(new VoidInvoiceRequest(admin(), $invoiceId, expectedVersion: $first->version)))
        ->toThrow(InvoiceAlreadyVoided::class);
});

it('refuses an actor whose role may not void invoices', function (): void {
    [$useCase, , $events, $invoiceId] = voidInvoice(BillingRole::Clerk);

    expect(fn () => $useCase->execute(new VoidInvoiceRequest(admin(), $invoiceId, expectedVersion: 1)))
        ->toThrow(UnauthorizedAction::class);

    expect($events->events)->toBe([]);
});

it('reports a missing invoice as not found', function (): void {
    [$useCase] = voidInvoice(BillingRole::Admin);

    expect(fn () => $useCase->execute(new VoidInvoiceRequest(admin(), '01900000-0000-7000-8000-000000009999', expectedVersion: 1)))
        ->toThrow(ResourceNotFound::class);
});
