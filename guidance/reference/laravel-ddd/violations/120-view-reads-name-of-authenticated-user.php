<?php

// plant: resources/views/planted.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// rule: A Blade view reads a property other than uuid from auth()->user()

?>
<p>{{ auth()->user()->name }}</p>
