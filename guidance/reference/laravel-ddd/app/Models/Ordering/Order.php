<?php

declare(strict_types=1);

namespace App\Models\Ordering;

use Illuminate\Database\Eloquent\Model;

/**
 * Persistence model of the Ordering context. It exists so that the
 * cross-context architecture tests have a second context to test against.
 */
final class Order extends Model
{
    protected $table = 'ordering_orders';

    public $incrementing = false;

    protected $keyType = 'string';

    /**
     * Eloquent writes created_at and updated_at in the PHP default time zone,
     * not in UTC (TIME-05). The repository maps each instant explicitly.
     */
    public $timestamps = false;
}
