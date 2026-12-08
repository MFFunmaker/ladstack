<?php

// plant: resources/views/planted.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// rule: A Blade view assigns request()->user() to a variable and reads a property other than uuid

?>
@php($member = request()->user())

<p>{{ $member->email }}</p>
