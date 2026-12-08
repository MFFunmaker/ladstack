<?php

// plant: app/Domain/Billing/ValueObjects/PlantedDomHtmlDocument.php
// check: phpstan
// by: ddd.io.class
// rule: Domain never uses PHP 8.4 Dom\HTMLDocument directly (IMP-09)

declare(strict_types=1);

namespace App\Domain\Billing\ValueObjects;

use Dom\HTMLDocument;

final readonly class PlantedDomHtmlDocument
{
    public static function parse(string $html): HTMLDocument
    {
        return HTMLDocument::createFromString($html);
    }
}
