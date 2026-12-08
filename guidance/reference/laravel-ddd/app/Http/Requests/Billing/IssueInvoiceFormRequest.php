<?php

declare(strict_types=1);

namespace App\Http\Requests\Billing;

use Illuminate\Foundation\Http\FormRequest;

/**
 * Validates the shape of the input only. It has no unique or exists rule:
 * the use case and the database enforce those.
 */
final class IssueInvoiceFormRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    /**
     * @return array<string, list<string>>
     */
    public function rules(): array
    {
        return [
            'number' => ['required', 'string', 'max:32'],
        ];
    }
}
