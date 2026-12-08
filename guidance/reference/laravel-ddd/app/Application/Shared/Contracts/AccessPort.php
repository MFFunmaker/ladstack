<?php

declare(strict_types=1);

namespace App\Application\Shared\Contracts;

/**
 * Marker interface. Every access-control port extends it, so that a test
 * can check that each use case injects one.
 */
interface AccessPort {}
