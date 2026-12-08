<?php

// plant: resources/views/planted.blade.php
// check: pest
// by: views reach nothing that IMP-08 forbids
// rule: A Blade view must not read email from $request->user('sanctum') (ENT-06)

?>
<p>{{ $request->user('sanctum')->email }}</p>
