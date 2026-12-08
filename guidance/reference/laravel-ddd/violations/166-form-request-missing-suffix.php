<?php

// plant: app/Http/Requests/Billing/PlantedInvoiceInput.php
// check: pest
// by: form requests end with FormRequest
// rule: Every form request under app/Http/Requests must end with FormRequest (ENT-07)

declare(strict_types=1);

namespace App\Http\Requests\Billing;

use Illuminate\Foundation\Http\FormRequest;

final class PlantedInvoiceInput extends FormRequest {}
