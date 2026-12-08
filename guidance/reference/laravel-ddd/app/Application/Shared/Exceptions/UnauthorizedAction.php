<?php

declare(strict_types=1);

namespace App\Application\Shared\Exceptions;

use RuntimeException;

/**
 * The actor may not do this. The HTTP exception map turns it into status 403.
 */
final class UnauthorizedAction extends RuntimeException {}
