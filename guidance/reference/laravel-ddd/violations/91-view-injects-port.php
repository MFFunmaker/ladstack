<?php

// plant: resources/views/planted.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// rule: A Blade view injects a query port

?>
@inject('invoices', 'App\Application\Billing\Contracts\InvoiceQuery')

<p>{{ $invoiceId }}</p>
