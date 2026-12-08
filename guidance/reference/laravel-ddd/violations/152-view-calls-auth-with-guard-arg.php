<?php

// plant: resources/views/planted.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// rule: A Blade view must not read email from auth('admin')->user() (ENT-06)

?>
<p>{{ auth('admin')->user()->email }}</p>
