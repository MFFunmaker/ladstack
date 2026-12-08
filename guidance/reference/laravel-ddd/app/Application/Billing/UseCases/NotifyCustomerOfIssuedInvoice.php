<?php

declare(strict_types=1);

namespace App\Application\Billing\UseCases;

use App\Application\Billing\Contracts\BillingAccess;
use App\Application\Billing\Contracts\InvoiceNotifier;
use App\Application\Billing\DTOs\NotifyCustomerOfIssuedInvoiceRequest;
use App\Application\Shared\Contracts\ProcessedEvents;
use App\Application\Shared\Contracts\TransactionBoundary;
use App\Application\Shared\Exceptions\PersistenceFailure;
use App\Application\Shared\Exceptions\UnauthorizedAction;
use App\Domain\Billing\Services\InvoiceAccessPolicy;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use Psr\Log\LoggerInterface;
use Throwable;

/**
 * External-output reaction use case (DUR-08): sends the notice for an issued
 * invoice. A queued listener calls it with a named system actor, and the policy
 * checks that actor.
 */
final readonly class NotifyCustomerOfIssuedInvoice
{
    private const string CONSUMER = 'billing.notify-customer-of-issued-invoice';

    public function __construct(
        private BillingAccess $access,
        private InvoiceAccessPolicy $policy,
        private TransactionBoundary $transaction,
        private ProcessedEvents $processedEvents,
        private InvoiceNotifier $notifier,
        private LoggerInterface $logger,
    ) {}

    public function execute(NotifyCustomerOfIssuedInvoiceRequest $request): void
    {
        if (! $this->policy->maySendNotices($this->access->roleOf($request->actor))) {
            throw new UnauthorizedAction('The actor may not send invoice notices.');
        }

        $invoiceId = InvoiceId::fromString($request->invoiceId);
        $invoiceNumber = new InvoiceNumber($request->invoiceNumber);
        $occurrenceKey = 'invoice-issued:'.$invoiceId->value;

        // Invoice issuance happens at most once per aggregate, so aggregate ID +
        // transition uniquely identifies the occurrence (DUR-07).
        $firstTime = $this->transaction->run(
            fn (): bool => $this->processedEvents->recordIfUnprocessed(self::CONSUMER, $occurrenceKey),
        );

        if (! $firstTime) {
            return;
        }

        // Send after the transaction returns (TXN-05). Release the marker only on
        // a definite, retryable pre-acceptance failure — never on terminal errors
        // or ambiguous timeouts where the provider may have accepted the send (DUR-08).
        try {
            $this->notifier->invoiceIssued($invoiceId, $invoiceNumber);
        } catch (PersistenceFailure $sendFailure) {
            if ($sendFailure->retryable && ! $sendFailure->ambiguous) {
                try {
                    $this->transaction->run(
                        fn () => $this->processedEvents->forget(self::CONSUMER, $occurrenceKey),
                    );
                } catch (Throwable $forgetFailure) {
                    // The marker stays, so a queue retry would return early as a false success.
                    // Log the loss and rethrow as non-retryable/ambiguous so the listener sends
                    // the job straight to failed_jobs for operator triage (DUR-08).
                    $this->logger->error('A processed-event marker was not removed after a failed delivery. No retry will send this notice.', [
                        'consumer' => self::CONSUMER,
                        'eventId' => $occurrenceKey,
                        'exception' => $forgetFailure,
                    ]);

                    throw new PersistenceFailure(
                        message: $sendFailure->getMessage(),
                        retryable: false,
                        previous: $sendFailure,
                        ambiguous: true,
                    );
                }
            } elseif ($sendFailure->ambiguous) {
                $this->logger->error('External notice delivery ended with an ambiguous failure; marker retained to prevent duplicate sends.', [
                    'consumer' => self::CONSUMER,
                    'eventId' => $occurrenceKey,
                    'exception' => $sendFailure,
                ]);
            }

            throw $sendFailure;
        }
    }
}
