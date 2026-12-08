<?php

declare(strict_types=1);

namespace App\Listeners\Billing;

use App\Application\Billing\DTOs\NotifyCustomerOfIssuedInvoiceRequest;
use App\Application\Billing\UseCases\NotifyCustomerOfIssuedInvoice;
use App\Application\Shared\DTOs\Actor;
use App\Application\Shared\Exceptions\PersistenceFailure;
use App\Application\Shared\Exceptions\ResourceNotFound;
use App\Application\Shared\Exceptions\UnauthorizedAction;
use App\Domain\Billing\Events\InvoiceIssued;
use App\Domain\Shared\Exceptions\BusinessRuleViolation;
use App\Domain\Shared\Exceptions\StaleRevision;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Queue\InteractsWithQueue;
use InvalidArgumentException;
use Throwable;

/**
 * Reaction listener: handles a domain event of its own context and calls
 * exactly one use case. Uses InteractsWithQueue (so it is final, not readonly)
 * and fails immediately on terminal domain, authorization, malformed-payload,
 * or user-supplied stale-revision exceptions (ENT-10).
 *
 * Every other exception is a transient failure. The queue retries it with the
 * attempts and the waits below. A queue worker makes one attempt by default,
 * so without them a failed send would never be tried again (DUR-08).
 */
final class SendInvoiceIssuedNotice implements ShouldQueue
{
    use InteractsWithQueue;

    public int $tries = 5;

    public function __construct(private readonly NotifyCustomerOfIssuedInvoice $notifyCustomer) {}

    /**
     * @return list<int> The seconds to wait before the second, third, fourth, and fifth attempt.
     */
    public function backoff(): array
    {
        return [10, 60, 300, 900];
    }

    public function handle(InvoiceIssued $event): void
    {
        try {
            $this->notifyCustomer->execute(new NotifyCustomerOfIssuedInvoiceRequest(
                actor: Actor::system('listener:billing:send-invoice-issued-notice'),
                invoiceId: $event->invoiceId->value,
                invoiceNumber: $event->number->value,
            ));
        } catch (BusinessRuleViolation|UnauthorizedAction|ResourceNotFound|InvalidArgumentException $exception) {
            $this->failOrRethrow($exception);
        } catch (StaleRevision $exception) {
            if ($exception->userSupplied) {
                $this->failOrRethrow($exception);

                return;
            }

            throw $exception;
        } catch (PersistenceFailure $exception) {
            // When the marker stays retained (terminal or ambiguous delivery, or forget() failed),
            // retrying would observe the marker, return early, and report a false success (DUR-08).
            if (! $exception->retryable || $exception->ambiguous) {
                $this->failOrRethrow($exception);

                return;
            }

            throw $exception;
        }
    }

    private function failOrRethrow(Throwable $exception): void
    {
        if ($this->job === null) {
            throw $exception;
        }

        $this->fail($exception);
    }
}
