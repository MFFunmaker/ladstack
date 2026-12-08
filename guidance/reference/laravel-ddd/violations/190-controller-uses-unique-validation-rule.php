<?php

// plant: app/Http/Controllers/Billing/PlantedUniqueController.php
// check: pest
// by: validation rules never query database tables
// rule: Controllers calling $request->validate() with unique: violate ENT-12

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use Illuminate\Http\Request;

final readonly class PlantedUniqueController
{
    public function __invoke(Request $request): void
    {
        $request->validate(['number' => 'required|unique:billing_invoices,number']);
    }
}
