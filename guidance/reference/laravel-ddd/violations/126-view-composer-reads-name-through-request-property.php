<?php

// plant: app/View/Composers/Billing/PlantedUserNameComposer.php
// check: pest
// by: entrypoints enforce the ENT-03 Domain allowlist and never query
// rule: A view composer in app/View reads a property other than uuid from the user of an injected request

declare(strict_types=1);

namespace App\View\Composers\Billing;

use Illuminate\Http\Request;
use Illuminate\View\View;

final class PlantedUserNameComposer
{
    public function __construct(private readonly Request $request) {}

    public function compose(View $view): void
    {
        $view->with('userName', $this->request->user()->name);
    }
}
