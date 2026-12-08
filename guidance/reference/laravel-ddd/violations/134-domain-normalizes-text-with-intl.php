<?php

// plant: app/Domain/Billing/Planted/PlantedNormalizesText.php
// check: phpstan
// expect: pass
// rule: Domain may use a class of the intl extension that reads no clock

declare(strict_types=1);

namespace App\Domain\Billing\Planted;

use Normalizer;

final class PlantedNormalizesText
{
    public function run(string $text): string
    {
        return (string) Normalizer::normalize($text, Normalizer::FORM_C);
    }
}
