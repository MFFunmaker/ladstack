<?php

// plant: app/Infrastructure/Billing/PlantedOutOfPlaceModel.php
// check: pest
// by: no Eloquent model lives outside app/Models
// rule: An Eloquent model is placed outside app/Models

declare(strict_types=1);

namespace App\Infrastructure\Billing;

use Illuminate\Database\Eloquent\Model;

final class PlantedOutOfPlaceModel extends Model {}
