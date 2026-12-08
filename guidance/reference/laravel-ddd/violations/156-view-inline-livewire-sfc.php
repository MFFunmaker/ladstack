<?php

// plant: resources/views/planted.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// rule: Livewire components must live as PHP classes in app/Livewire, not inline SFC views (ENT-13)

use Livewire\Component;

new class extends Component
{
    public string $title = 'Planted';
};
?>
<div>{{ $title }}</div>
