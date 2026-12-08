<?php

// plant: app/Http/Requests/Billing/PlantedGuardedFormRequest.php
// check: pest
// expect: pass
// rule: A form request may call the gate method can() on the authenticated user as a coarse guard

declare(strict_types=1);

namespace App\Http\Requests\Billing;

use Illuminate\Foundation\Http\FormRequest;

final class PlantedGuardedFormRequest extends FormRequest
{
    public function authorize(): bool
    {
        return $this->user()?->can('issue-invoices') ?? false;
    }

    /**
     * @return array<string, list<string>>
     */
    public function rules(): array
    {
        return ['number' => ['required', 'string']];
    }
}
