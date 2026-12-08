<?php

// plant: resources/views/planted.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// rule: A Blade view queries a context model

?>
<p>{{ \App\Models\Billing\Invoice::query()->count() }} invoices</p>
