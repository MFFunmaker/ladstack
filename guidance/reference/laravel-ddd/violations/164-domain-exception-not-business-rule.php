<?php

// plant: app/Domain/Billing/Exceptions/PlantedRawException.php
// check: pest
// by: context domain exceptions extend BusinessRuleViolation
// rule: Context domain exceptions must extend BusinessRuleViolation (DOM-15)

declare(strict_types=1);

namespace App\Domain\Billing\Exceptions;

use RuntimeException;

final class PlantedRawException extends RuntimeException {}
