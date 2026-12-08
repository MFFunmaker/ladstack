<?php

// plant: resources/views/planted.blade.php
// check: pest
// expect: pass
// rule: A ternary checking auth()->user() that assigns a DTO must not taint the DTO variable (ENT-06)

?>
@php($profile = auth()->user() ? $userDto : $guestDto)

<p>{{ $profile->name }}</p>
