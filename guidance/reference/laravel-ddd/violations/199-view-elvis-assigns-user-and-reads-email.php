<?php

// plant: resources/views/planted-elvis-user.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// detail: ->email
// rule: A Blade view assigning auth()->user() ?: abort(401) and reading ->email violates ENT-06

?>
@php($u = auth()->user() ?: abort(401))
<span>{{ $u->email }}</span>
