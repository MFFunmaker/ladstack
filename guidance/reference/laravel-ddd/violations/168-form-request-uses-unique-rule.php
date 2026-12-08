<?php

// plant: app/Http/Requests/Billing/PlantedUniqueRuleFormRequest.php
// check: pest
// by: validation rules never query database tables with unique or exists
// rule: Form requests never use unique: database validation rules (ENT-12)

declare(strict_types=1);

namespace App\Http\Requests\Billing;

use Illuminate\Foundation\Http\FormRequest;

final class PlantedUniqueRuleFormRequest extends FormRequest
{
    /** @return array<string, list<string>> */
    public function rules(): array
    {
        return [
            'number' => ['required', 'string', 'unique:billing_invoices,number'],
        ];
    }
}
