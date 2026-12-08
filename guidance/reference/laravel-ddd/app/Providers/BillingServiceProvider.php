<?php

declare(strict_types=1);

namespace App\Providers;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Billing\Contracts\InvoiceNotifier;
use App\Application\Billing\Contracts\InvoiceQuery;
use App\Domain\Billing\Repositories\InvoiceRepository;
use App\Infrastructure\Billing\Access\DatabaseBillingAccess;
use App\Infrastructure\Billing\Notifications\MailInvoiceNotifier;
use App\Infrastructure\Billing\Queries\DatabaseInvoiceQuery;
use App\Infrastructure\Billing\Repositories\EloquentInvoiceRepository;
use Illuminate\Contracts\Foundation\Application;
use Illuminate\Support\ServiceProvider;
use RuntimeException;

/**
 * Binds each Billing port to its adapter.
 */
final class BillingServiceProvider extends ServiceProvider
{
    /** @var array<class-string, class-string> */
    public array $bindings = [
        InvoiceRepository::class => EloquentInvoiceRepository::class,
        InvoiceQuery::class => DatabaseInvoiceQuery::class,
        InvoiceNotifier::class => MailInvoiceNotifier::class,
        BillingAccess::class => DatabaseBillingAccess::class,
    ];

    /**
     * Validates billing.notice_recipient on notifier resolution rather than
     * unconditionally in boot() so non-mail artisan commands (config:clear,
     * package:discover, image builds) and unrelated tests do not crash when mail
     * env vars are absent. Validate required runtime keys via a deployment startup
     * or health-check command in production worker containers.
     */
    public function register(): void
    {
        $this->app->when(MailInvoiceNotifier::class)
            ->needs('$recipient')
            ->give(static function (Application $app): string {
                $recipient = $app->make('config')->get('billing.notice_recipient');

                if (! is_string($recipient) || trim($recipient) === '') {
                    throw new RuntimeException('Configuration key [billing.notice_recipient] must be a non-empty email address.');
                }

                return $recipient;
            });
    }
}
