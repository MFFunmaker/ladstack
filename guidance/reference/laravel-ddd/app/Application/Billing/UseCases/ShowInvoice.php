<?php

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Billing\Contracts\InvoiceQuery;
use App\Application\Billing\DTOs\InvoiceDetail;
use App\Application\Billing\DTOs\ShowInvoiceRequest;
use App\Application\Shared\Exceptions\ResourceNotFound;
use App\Application\Shared\Exceptions\UnauthorizedAction;
use App\Domain\Billing\Enums\InvoiceVisibility;
use App\Domain\Billing\Services\InvoiceAccessPolicy;
use App\Domain\Billing\ValueObjects\InvoiceId;

/**
 * Read use case: shows one invoice. It opens no transaction, loads no
 * aggregate, and dispatches no event.
 */
final readonly class ShowInvoice
{
    public function __construct(
        private InvoiceQuery $invoices,
        private BillingAccess $access,
        private InvoiceAccessPolicy $policy,
    ) {}

    public function execute(ShowInvoiceRequest $request): InvoiceDetail
    {
        $role = $this->access->roleOf($request->actor);
        $visibility = $this->policy->visibilityFor($role);

        if ($visibility === InvoiceVisibility::None) {
            throw new UnauthorizedAction('The actor may not view invoices.');
        }

        $invoiceId = InvoiceId::fromString($request->invoiceId);

        $row = $this->invoices->findRow($invoiceId, $visibility)
            ?? throw new ResourceNotFound('The invoice does not exist.');

        return new InvoiceDetail(
            invoiceId: $row->invoiceId,
            number: $row->number,
            status: $row->status,
            issuedAt: $row->issuedAt,
            voidedAt: $row->voidedAt,
            version: $row->version,
            // The use case computes the capability with the rules that VoidInvoice enforces.
            canVoid: $this->policy->mayVoid($role) && $row->status->isVoidable(),
        );
    }
}
