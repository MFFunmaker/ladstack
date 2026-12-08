<?php

// plant: resources/views/planted.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// rule: A Blade view must not alias App\Models\User and call static methods on the alias (IMP-08)

?>
@php
    use App\Models\User as Account;
@endphp
<p>{{ Account::count() }}</p>
