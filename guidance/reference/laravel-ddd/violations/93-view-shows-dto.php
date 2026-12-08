<?php

// plant: resources/views/planted.blade.php
// check: pest
// expect: pass
// rule: A Blade view that shows a DTO and compares a Domain enum is permitted

?>
@use('App\Application\Billing\DTOs\InvoiceDetail')
@use('App\Domain\Billing\Enums\InvoiceStatus')

@php /** @var InvoiceDetail $invoice */ @endphp

<h1>{{ $invoice->number }}</h1>

@if ($invoice->status === InvoiceStatus::Voided)
    <p>{{ __('This invoice is void.') }}</p>
@endif
