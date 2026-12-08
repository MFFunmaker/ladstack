<?php

// plant: app/Http/Requests/Billing/PlantedStatusFormRequest.php
// check: pest
// expect: pass
// rule: A FormRequest using Rule::in() and a 'number.unique' message key is permitted (ENT-12)

declare(strict_types=1);

namespace App\Http\Requests\Billing;

use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Rule;

final class PlantedStatusFormRequest extends FormRequest
{
    /** @return array<string, mixed> */
    public function rules(): array
    {
        return [
            'status' => ['required', Rule::in(['issued', 'voided'])],
        ];
    }

    /** @return array<string, string> */
    public function messages(): array
    {
        return [
            'number.unique' => 'That invoice number is already taken.',
        ];
    }
}
