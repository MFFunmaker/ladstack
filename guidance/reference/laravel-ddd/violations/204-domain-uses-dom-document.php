<?php

// plant: app/Domain/Billing/ValueObjects/PlantedDomDocument.php
// check: phpstan
// by: ddd.io.class
// rule: Domain never uses DOMDocument directly (IMP-09)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use DOMDocument;

final readonly class PlantedDomDocument
{
    public static function loadFile(string $path): DOMDocument
    {
        $doc = new DOMDocument;
        $doc->load($path);

        return $doc;
    }
}
