<?php

// plant: resources/views/planted.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// rule: A Blade view calls a method other than a gate method on Auth::guard()->user()

?>
<p>{{ Auth::guard('web')->user()?->getAttribute('email') }}</p>
