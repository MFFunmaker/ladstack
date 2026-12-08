<?php

// plant: app/View/Composers/Billing/PlantedInvoiceComposer.php
// check: pest
// expect: pass
// rule: A view composer in app/View may read uuid from the authenticated user and call a read use case

declare(strict_types=1);

namespace App\View\Composers\Billing;

use App\Application\Billing\DTOs\ShowInvoiceRequest;
use App\Application\Billing\UseCases\ShowInvoice;
use App\Application\Shared\DTOs\Actor;
use App\Domain\Shared\ValueObjects\UserId;
use Illuminate\Http\Request;
use Illuminate\View\View;

final class PlantedInvoiceComposer
{
    public function __construct(
        private readonly Request $request,
        private readonly ShowInvoice $showInvoice,
    ) {}

    public function compose(View $view): void
    {
        $view->with('invoice', $this->showInvoice->execute(new ShowInvoiceRequest(
            actor: Actor::user(UserId::fromString($this->request->user()->uuid)),
            invoiceId: (string) $this->request->route('invoice'),
        )));
    }
}
