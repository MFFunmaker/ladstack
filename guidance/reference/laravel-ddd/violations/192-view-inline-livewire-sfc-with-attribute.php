<?php

// plant: resources/views/planted-attributed-sfc.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// detail: ENT-13
// rule: An inline Livewire single-file component with PHP attributes between new and class is forbidden (ENT-13)

new #[Layout('layouts.app')] class extends \Livewire\Component
{
    public string $number = '';
};
?>
<div>{{ $number }}</div>
