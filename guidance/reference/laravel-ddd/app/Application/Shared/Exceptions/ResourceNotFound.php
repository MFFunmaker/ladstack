<?php

declare(strict_types=1);

namespace App\Application\Shared\Exceptions;

use RuntimeException;

/**
 * The resource does not exist, or the actor may not learn that it exists.
 * The HTTP exception map turns it into status 404.
 */
final class ResourceNotFound extends RuntimeException {}
