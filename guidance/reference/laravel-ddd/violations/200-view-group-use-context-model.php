<?php

// plant: resources/views/planted-group-use-model.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// detail: Billing\Invoice
// rule: A Blade view using group import syntax @use('App\Models\{Billing\Invoice}') cannot evade IMP-08

?>
@use('App\Models\{Billing\Invoice}')
<div>{{ Invoice::class }}</div>
