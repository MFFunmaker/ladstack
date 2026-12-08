<?php

declare(strict_types=1);

use App\Domain\Billing\Entities\Invoice;
use App\Domain\Billing\Enums\InvoiceStatus;
use App\Domain\Billing\Events\InvoiceIssued;
use App\Domain\Billing\Events\InvoiceVoided;
use App\Domain\Billing\Exceptions\InvalidInvoiceNumber;
use App\Domain\Billing\Exceptions\InvoiceAlreadyVoided;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use Carbon\CarbonImmutable;

function invoiceId(): InvoiceId
{
    return InvoiceId::fromString('01900000-0000-7000-8000-000000000001');
}

function instant(string $time = '2026-01-15 10:00:00'): CarbonImmutable
{
    return CarbonImmutable::parse($time, 'UTC');
}

it('records InvoiceIssued when it is issued', function (): void {
    $invoice = Invoice::issue(invoiceId(), new InvoiceNumber('INV-000001'), instant());

    $events = $invoice->releaseEvents();

    expect($events)->toHaveCount(1)
        ->and($events[0])->toBeInstanceOf(InvoiceIssued::class)
        ->and($events[0]->invoiceId->value)->toBe(invoiceId()->value)
        ->and($events[0]->number->equals(new InvoiceNumber('INV-000001')))->toBeTrue()
        ->and($events[0]->issuedAt->equalTo(instant()))->toBeTrue()
        ->and($invoice->status())->toBe(InvoiceStatus::Issued)
        ->and($invoice->version())->toBe(0);
});

it('releases each recorded event once', function (): void {
    $invoice = Invoice::issue(invoiceId(), new InvoiceNumber('INV-000001'), instant());

    $invoice->releaseEvents();

    expect($invoice->releaseEvents())->toBe([]);
});

it('records no event when it is reconstituted', function (): void {
    $invoice = Invoice::reconstitute(
        invoiceId(),
        new InvoiceNumber('INV-000001'),
        InvoiceStatus::Issued,
        instant(),
        null,
        3,
    );

    expect($invoice->releaseEvents())->toBe([])
        ->and($invoice->version())->toBe(3);
});

it('records InvoiceVoided when it is voided', function (): void {
    $invoice = Invoice::reconstitute(invoiceId(), new InvoiceNumber('INV-000001'), InvoiceStatus::Issued, instant(), null, 1);

    $invoice->void(instant('2026-01-16 09:00:00'));

    $events = $invoice->releaseEvents();

    expect($events)->toHaveCount(1)
        ->and($events[0])->toBeInstanceOf(InvoiceVoided::class)
        ->and($invoice->status())->toBe(InvoiceStatus::Voided)
        ->and($invoice->voidedAt()?->equalTo(instant('2026-01-16 09:00:00')))->toBeTrue()
        ->and($invoice->version())->toBe(1);
});

it('refuses to void an invoice twice', function (): void {
    $invoice = Invoice::issue(invoiceId(), new InvoiceNumber('INV-000001'), instant());
    $invoice->void(instant('2026-01-16 09:00:00'));

    expect(fn () => $invoice->void(instant('2026-01-17 09:00:00')))->toThrow(InvoiceAlreadyVoided::class);
});

it('refuses a malformed invoice number, including a trailing newline', function (string $badNumber): void {
    expect(fn () => new InvoiceNumber($badNumber))->toThrow(InvalidInvoiceNumber::class);
})->with([
    'too short' => '17',
    'trailing newline' => "INV-000001\n",
]);

it('exposes stable error codes on BusinessRuleViolation subclasses', function (): void {
    expect((new InvalidInvoiceNumber('bad'))->errorCode())->toBe('billing.invalid_invoice_number')
        ->and((new InvoiceAlreadyVoided('voided'))->errorCode())->toBe('billing.invoice_already_voided');
});

it('refuses reconstituting an invoice with version less than 1', function (): void {
    expect(fn () => Invoice::reconstitute(invoiceId(), new InvoiceNumber('INV-000001'), InvoiceStatus::Issued, instant(), null, 0))
        ->toThrow(InvalidArgumentException::class);
});

it('validates strict UUIDv7 values with whole-string anchors on IDs', function (string $badId): void {
    expect(fn () => InvoiceId::fromString($badId))->toThrow(InvalidArgumentException::class)
        ->and(fn () => App\Domain\Shared\ValueObjects\UserId::fromString($badId))->toThrow(InvalidArgumentException::class)
        ->and(fn () => App\Domain\Ordering\ValueObjects\OrderId::fromString($badId))->toThrow(InvalidArgumentException::class);
})->with([
    'not a uuid' => 'not-a-uuid',
    'uuid v4 instead of v7' => '550e8400-e29b-41d4-a716-446655440000',
    'invalid variant nibble' => '01900000-0000-7000-0000-000000000001',
    'trailing newline' => "01900000-0000-7000-8000-000000000001\n",
]);
