<?php

// plant: resources/views/planted.blade.php
// check: pest
// expect: pass
// rule: A Blade view may show a user DTO that it receives, read uuid, and call a gate method on auth()->user()

?>
{{-- The controller passes $user. It is a DTO that a read use case returned. --}}
<p data-user="{{ auth()->user()->uuid }}">{{ $user->name }}</p>

@if (auth()->user()->can('issue-invoices'))
    <a href="/invoices/create">{{ __('Issue an invoice') }}</a>
@endif
