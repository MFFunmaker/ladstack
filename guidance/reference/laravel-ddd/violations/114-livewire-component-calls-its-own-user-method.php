<?php

// plant: app/Livewire/Billing/PlantedContactCard.php
// check: pest
// expect: pass
// rule: A method named user() that a Livewire component declares does not return the authenticated user

declare(strict_types=1);

namespace App\Livewire\Billing;

final class PlantedContactCard
{
    public string $name = '';

    public function mount(): void
    {
        $this->name = $this->user()->name;
    }

    private function user(): object
    {
        return (object) ['name' => 'A fixed name'];
    }
}
