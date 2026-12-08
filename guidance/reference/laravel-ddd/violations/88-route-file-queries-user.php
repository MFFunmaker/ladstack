<?php

// plant: routes/planted.php
// check: pest
// by: route files reach nothing that IMP-08 forbids
// rule: A route closure calls a static query method on the user model

declare(strict_types=1);

use App\Models\User;
use Illuminate\Support\Facades\Route;

Route::get('/planted', static fn (): int => User::query()->count());
