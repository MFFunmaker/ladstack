<?php

declare(strict_types=1);

use App\Application\Billing\DTOs\InvoiceRow;
use App\Application\Billing\DTOs\ShowInvoiceRequest;
use App\Application\Billing\UseCases\ShowInvoice;
use App\Application\Shared\DTOs\Actor;
use App\Application\Shared\Exceptions\ResourceNotFound;
use App\Application\Shared\Exceptions\UnauthorizedAction;
use App\Domain\Billing\Enums\BillingRole;
use App\Domain\Billing\Enums\InvoiceStatus;
use App\Domain\Billing\Services\InvoiceAccessPolicy;
use App\Domain\Shared\ValueObjects\UserId;
use Carbon\CarbonImmutable;
use Tests\Fakes\Billing\FixedBillingAccess;
use Tests\Fakes\Billing\InMemoryInvoiceQuery;

const SHOWN_INVOICE_ID = '01900000-0000-7000-8000-000000000001';

function showInvoice(BillingRole $role, InvoiceStatus $status): ShowInvoice
{
    $query = new InMemoryInvoiceQuery;
    $query->add(new InvoiceRow(
        invoiceId: SHOWN_INVOICE_ID,
        number: 'INV-000001',
        status: $status,
        issuedAt: CarbonImmutable::parse('2026-01-15 10:00:00', 'UTC'),
        voidedAt: null,
        version: 1,
    ));

    return new ShowInvoice($query, new FixedBillingAccess($role), new InvoiceAccessPolicy);
}

function viewer(): Actor
{
    return Actor::user(UserId::fromString('01900000-0000-7000-8000-00000000cccc'));
}

it('computes canVoid from the role and the status', function (BillingRole $role, InvoiceStatus $status, bool $canVoid): void {
    $detail = showInvoice($role, $status)->execute(new ShowInvoiceRequest(viewer(), SHOWN_INVOICE_ID));

    expect($detail->canVoid)->toBe($canVoid)
        ->and($detail->version)->toBe(1)
        ->and($detail->number)->toBe('INV-000001');
})->with([
    'an admin and an issued invoice' => [BillingRole::Admin, InvoiceStatus::Issued, true],
    'an admin and a voided invoice' => [BillingRole::Admin, InvoiceStatus::Voided, false],
    'a clerk and an issued invoice' => [BillingRole::Clerk, InvoiceStatus::Issued, false],
]);

it('refuses an actor whose role may not view invoices', function (): void {
    expect(fn () => showInvoice(BillingRole::None, InvoiceStatus::Issued)->execute(new ShowInvoiceRequest(viewer(), SHOWN_INVOICE_ID)))
        ->toThrow(UnauthorizedAction::class);
});

it('refuses a guest', function (): void {
    expect(fn () => showInvoice(BillingRole::Admin, InvoiceStatus::Issued)->execute(new ShowInvoiceRequest(Actor::guest(), SHOWN_INVOICE_ID)))
        ->toThrow(UnauthorizedAction::class);
});

it('reports a missing invoice as not found', function (): void {
    expect(fn () => showInvoice(BillingRole::Admin, InvoiceStatus::Issued)->execute(new ShowInvoiceRequest(viewer(), '01900000-0000-7000-8000-000000009999')))
        ->toThrow(ResourceNotFound::class);
});

it('rejects a malformed invoice ID before calling the query port', function (): void {
    expect(fn () => showInvoice(BillingRole::Admin, InvoiceStatus::Issued)->execute(new ShowInvoiceRequest(viewer(), 'bad-id')))
        ->toThrow(InvalidArgumentException::class);
});
