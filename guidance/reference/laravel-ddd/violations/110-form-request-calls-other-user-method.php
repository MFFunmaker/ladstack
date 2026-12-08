<?php

// plant: app/Http/Requests/Billing/PlantedOtherUserMethodFormRequest.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: A form request calls a method other than a gate method on the authenticated user

declare(strict_types=1);

namespace App\Http\Requests\Billing;

use Illuminate\Foundation\Http\FormRequest;

final class PlantedOtherUserMethodFormRequest extends FormRequest
{
    public function authorize(): bool
    {
        return $this->user()?->hasVerifiedEmail() ?? false;
    }

    /**
     * @return array<string, list<string>>
     */
    public function rules(): array
    {
        return ['number' => ['required', 'string']];
    }
}
