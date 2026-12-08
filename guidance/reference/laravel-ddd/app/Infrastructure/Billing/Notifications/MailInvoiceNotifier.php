<?php

declare(strict_types=1);

namespace App\Infrastructure\Billing\Notifications;

use App\Application\Billing\Contracts\InvoiceNotifier;
use App\Application\Shared\Exceptions\PersistenceFailure;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use App\Mail\Billing\InvoiceIssuedMail;
use Illuminate\Contracts\Mail\Mailer;
use InvalidArgumentException;
use LogicException;
use Symfony\Component\Mailer\Exception\HttpTransportException;
use Symfony\Component\Mailer\Exception\UnexpectedResponseException;
use Throwable;

/**
 * Sends invoice notices by mail using the point-in-time snapshot values carried
 * by the event rather than re-querying mutable database state (INF-01, PUB-04).
 *
 * Distinguishes definite pre-acceptance transient rejections (retryable, not ambiguous),
 * permanent configuration/rejection errors (not retryable), and dropped-socket or unknown
 * transport failures (ambiguous so marker-first delivery avoids silent duplicates, DUR-08).
 */
final readonly class MailInvoiceNotifier implements InvoiceNotifier
{
    private const array DEFINITE_TRANSIENT_SMTP_CODES = [421, 450, 451, 452];

    private const array DEFINITE_TRANSIENT_HTTP_CODES = [429, 503];

    public function __construct(
        private Mailer $mailer,
        private string $recipient,
    ) {}

    public function invoiceIssued(InvoiceId $invoiceId, InvoiceNumber $number): void
    {
        try {
            $this->mailer->to($this->recipient)->send(new InvoiceIssuedMail($number->value));
        } catch (InvalidArgumentException|LogicException $exception) {
            throw new PersistenceFailure(
                message: 'Could not send the invoice issued notice due to invalid mail configuration or message.',
                retryable: false,
                previous: $exception,
                ambiguous: false,
            );
        } catch (HttpTransportException $exception) {
            $status = $exception->getCode();

            if (in_array($status, self::DEFINITE_TRANSIENT_HTTP_CODES, true)) {
                throw new PersistenceFailure('Mail provider temporarily rejected the notice.', retryable: true, previous: $exception, ambiguous: false);
            }

            if ($status >= 400 && $status < 500 && $status !== 408) {
                throw new PersistenceFailure('Mail provider permanently rejected the notice.', retryable: false, previous: $exception, ambiguous: false);
            }

            throw new PersistenceFailure('Mail delivery outcome is uncertain after HTTP transport error.', retryable: true, previous: $exception, ambiguous: true);
        } catch (UnexpectedResponseException $exception) {
            $code = $exception->getCode();

            if (in_array($code, self::DEFINITE_TRANSIENT_SMTP_CODES, true)) {
                throw new PersistenceFailure('SMTP server temporarily deferred the notice.', retryable: true, previous: $exception, ambiguous: false);
            }

            if ($code >= 500 && $code < 600) {
                throw new PersistenceFailure('SMTP server permanently rejected the notice.', retryable: false, previous: $exception, ambiguous: false);
            }

            throw new PersistenceFailure('Mail delivery outcome is uncertain after unexpected SMTP response.', retryable: true, previous: $exception, ambiguous: true);
        } catch (Throwable $exception) {
            throw new PersistenceFailure(
                message: 'Could not confirm whether the invoice issued notice was accepted.',
                retryable: true,
                previous: $exception,
                ambiguous: true,
            );
        }
    }
}
