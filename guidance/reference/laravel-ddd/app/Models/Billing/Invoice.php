<?php

declare(strict_types=1);

namespace App\Models\Billing;

use App\Domain\Billing\Enums\InvoiceStatus;
use App\Infrastructure\Shared\Casts\UtcImmutableDatetime;
use Carbon\CarbonImmutable;
use Illuminate\Database\Eloquent\Model;

/**
 * Persistence model of the billing_invoices table. Only the Billing
 * Infrastructure adapters use it. The ID comes from the repository's
 * nextIdentity(), so the model does not generate one.
 *
 * @property string $id
 * @property string $number
 * @property InvoiceStatus $status
 * @property CarbonImmutable $issued_at
 * @property CarbonImmutable|null $voided_at
 * @property int $version
 */
final class Invoice extends Model
{
    protected $table = 'billing_invoices';

    public $incrementing = false;

    protected $keyType = 'string';

    /**
     * Eloquent writes created_at and updated_at in the PHP default time zone,
     * not in UTC (TIME-05). The aggregate owns every instant that this table
     * stores, and the repository maps each one explicitly.
     */
    public $timestamps = false;

    protected $guarded = [];

    /**
     * @return array<string, string>
     */
    protected function casts(): array
    {
        return [
            'status' => InvoiceStatus::class,
            'issued_at' => UtcImmutableDatetime::class,
            'voided_at' => UtcImmutableDatetime::class,
            'version' => 'integer',
        ];
    }
}
