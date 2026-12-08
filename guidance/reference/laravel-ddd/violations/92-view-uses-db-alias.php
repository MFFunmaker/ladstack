<?php

// plant: resources/views/planted.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// rule: A Blade view queries the database through the root alias

?>
<p>{{ DB::table('billing_invoices')->count() }} invoices</p>
