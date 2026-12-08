<?php

// plant: app/Mail/Billing/PlantedModelMail.php
// check: pest
// by: Mail imports no context model
// rule: Mail classes must not import a context Eloquent model (IMP-08)

declare(strict_types=1);

namespace App\Mail\Billing;

use App\Models\Billing\Invoice;
use Illuminate\Mail\Mailable;

final class PlantedModelMail extends Mailable
{
    public function __construct(public readonly Invoice $invoice) {}
}
