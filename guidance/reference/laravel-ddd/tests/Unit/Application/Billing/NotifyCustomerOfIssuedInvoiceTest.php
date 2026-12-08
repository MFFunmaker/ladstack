<?php

declare(strict_types=1);

use App\Application\Billing\Contracts\InvoiceNotifier;
use App\Application\Billing\DTOs\NotifyCustomerOfIssuedInvoiceRequest;
use App\Application\Billing\UseCases\NotifyCustomerOfIssuedInvoice;
use App\Application\Shared\Contracts\ProcessedEvents;
use App\Application\Shared\DTOs\Actor;
use App\Application\Shared\Exceptions\PersistenceFailure;
use App\Application\Shared\Exceptions\ResourceNotFound;
use App\Application\Shared\Exceptions\UnauthorizedAction;
use App\Domain\Billing\Enums\BillingRole;
use App\Domain\Billing\Services\InvoiceAccessPolicy;
use App\Domain\Billing\ValueObjects\InvoiceId;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use App\Domain\Shared\ValueObjects\UserId;
use Tests\Fakes\Billing\FixedBillingAccess;
use Tests\Fakes\Billing\RecordingInvoiceNotifier;
use Tests\Fakes\Shared\ImmediateTransactionBoundary;
use Tests\Fakes\Shared\InMemoryProcessedEvents;
use Tests\Fakes\Shared\RecordingLogger;

const NOTIFIED_INVOICE_ID = '01900000-0000-7000-8000-000000000001';
const NOTIFIED_INVOICE_NUMBER = 'INV-000001';

function notifyUseCase(
    BillingRole $role,
    InvoiceNotifier $notifier,
    ?ImmediateTransactionBoundary $transaction = null,
    ?ProcessedEvents $processedEvents = null,
    ?RecordingLogger $logger = null,
): NotifyCustomerOfIssuedInvoice {
    return new NotifyCustomerOfIssuedInvoice(
        new FixedBillingAccess($role),
        new InvoiceAccessPolicy,
        $transaction ?? new ImmediateTransactionBoundary,
        $processedEvents ?? new InMemoryProcessedEvents,
        $notifier,
        $logger ?? new RecordingLogger,
    );
}

function systemNoticeRequest(): NotifyCustomerOfIssuedInvoiceRequest
{
    return new NotifyCustomerOfIssuedInvoiceRequest(
        Actor::system('listener:billing:send-invoice-issued-notice'),
        NOTIFIED_INVOICE_ID,
        NOTIFIED_INVOICE_NUMBER,
    );
}

it('sends the notice for a system actor', function (): void {
    $notifier = new RecordingInvoiceNotifier;

    notifyUseCase(BillingRole::None, $notifier)->execute(systemNoticeRequest());

    expect($notifier->issuedInvoiceIds)->toBe([NOTIFIED_INVOICE_ID])
        ->and($notifier->issuedInvoiceNumbers)->toBe([NOTIFIED_INVOICE_NUMBER]);
});

it('sends the notice once when the same event arrives twice', function (): void {
    $notifier = new RecordingInvoiceNotifier;
    $useCase = notifyUseCase(BillingRole::None, $notifier);

    $useCase->execute(systemNoticeRequest());
    $useCase->execute(systemNoticeRequest());

    expect($notifier->issuedInvoiceIds)->toBe([NOTIFIED_INVOICE_ID]);
});

it('sends the notice after the transaction returns', function (): void {
    $transaction = new ImmediateTransactionBoundary;
    $notifier = new class($transaction) implements InvoiceNotifier
    {
        public ?bool $transactionWasOpen = null;

        public function __construct(private readonly ImmediateTransactionBoundary $transaction) {}

        public function invoiceIssued(InvoiceId $invoiceId, InvoiceNumber $number): void
        {
            $this->transactionWasOpen = $this->transaction->isOpen();
        }
    };

    notifyUseCase(BillingRole::None, $notifier, $transaction)->execute(systemNoticeRequest());

    expect($transaction->runs)->toBe(1);
    expect($notifier->transactionWasOpen)->toBeFalse();
});

it('refuses an unrelated system source and a user with a reserved system role', function (BillingRole $userRole, Actor $actor): void {
    $notifier = new RecordingInvoiceNotifier;
    $useCase = notifyUseCase($userRole, $notifier);

    expect(fn () => $useCase->execute(new NotifyCustomerOfIssuedInvoiceRequest($actor, NOTIFIED_INVOICE_ID, NOTIFIED_INVOICE_NUMBER)))
        ->toThrow(UnauthorizedAction::class);

    expect($notifier->issuedInvoiceIds)->toBe([]);
})->with([
    'an admin user' => [BillingRole::Admin, fn () => Actor::user(UserId::fromString('01900000-0000-7000-8000-00000000dddd'))],
    'a user attempting to assume NoticeSender' => [BillingRole::NoticeSender, fn () => Actor::user(UserId::fromString('01900000-0000-7000-8000-00000000dddd'))],
    'an unrelated system CLI principal' => [BillingRole::None, fn () => Actor::system('cli:billing:unrelated')],
    'a guest' => [BillingRole::None, fn () => Actor::guest()],
]);

it('releases the processed marker on a definite retryable delivery failure so a queue retry can succeed', function (): void {
    $attempts = 0;
    $notifier = new class($attempts) implements InvoiceNotifier
    {
        public function __construct(private int &$attempts) {}

        public function invoiceIssued(InvoiceId $invoiceId, InvoiceNumber $number): void
        {
            $this->attempts++;

            if ($this->attempts === 1) {
                throw new PersistenceFailure('Temporary SMTP 503', retryable: true, ambiguous: false);
            }
        }
    };

    $useCase = notifyUseCase(BillingRole::None, $notifier);

    expect(fn () => $useCase->execute(systemNoticeRequest()))->toThrow(PersistenceFailure::class, 'Temporary SMTP 503');

    $useCase->execute(systemNoticeRequest());
    $useCase->execute(systemNoticeRequest());

    expect($attempts)->toBe(2);
});

it('retains the processed marker and logs on an ambiguous delivery timeout', function (): void {
    $attempts = 0;
    $notifier = new class($attempts) implements InvoiceNotifier
    {
        public function __construct(private int &$attempts) {}

        public function invoiceIssued(InvoiceId $invoiceId, InvoiceNumber $number): void
        {
            $this->attempts++;

            throw new PersistenceFailure('Socket read timeout after SMTP DATA', retryable: true, ambiguous: true);
        }
    };
    $logger = new RecordingLogger;
    $useCase = notifyUseCase(BillingRole::None, $notifier, logger: $logger);

    expect(fn () => $useCase->execute(systemNoticeRequest()))->toThrow(PersistenceFailure::class);

    // A later replay does not re-send because the marker stays.
    $useCase->execute(systemNoticeRequest());

    expect($attempts)->toBe(1)
        ->and($logger->records)->toHaveCount(1)
        ->and($logger->records[0]['level'])->toBe('error');
});

it('retains the processed marker on terminal exceptions', function (): void {
    $attempts = 0;
    $notifier = new class($attempts) implements InvoiceNotifier
    {
        public function __construct(private int &$attempts) {}

        public function invoiceIssued(InvoiceId $invoiceId, InvoiceNumber $number): void
        {
            $this->attempts++;

            throw new ResourceNotFound('Recipient profile missing.');
        }
    };
    $useCase = notifyUseCase(BillingRole::None, $notifier);

    expect(fn () => $useCase->execute(systemNoticeRequest()))->toThrow(ResourceNotFound::class);

    $useCase->execute(systemNoticeRequest());

    expect($attempts)->toBe(1);
});

it('logs the loss and keeps the delivery exception when the marker cannot be removed', function (): void {
    $notifier = new class implements InvoiceNotifier
    {
        public function invoiceIssued(InvoiceId $invoiceId, InvoiceNumber $number): void
        {
            throw new PersistenceFailure('Temporary SMTP 503', retryable: true, ambiguous: false);
        }
    };
    $processedEvents = new class implements ProcessedEvents
    {
        public function recordIfUnprocessed(string $consumer, string $eventId): bool
        {
            return true;
        }

        public function forget(string $consumer, string $eventId): void
        {
            throw new PersistenceFailure('The database is not reachable');
        }
    };
    $logger = new RecordingLogger;

    $useCase = notifyUseCase(BillingRole::None, $notifier, processedEvents: $processedEvents, logger: $logger);

    $thrown = null;

    try {
        $useCase->execute(systemNoticeRequest());
    } catch (PersistenceFailure $e) {
        $thrown = $e;
    }

    expect($thrown)->toBeInstanceOf(PersistenceFailure::class)
        ->and($thrown?->getMessage())->toBe('Temporary SMTP 503')
        ->and($thrown?->retryable)->toBeFalse()
        ->and($thrown?->ambiguous)->toBeTrue();

    expect($logger->records)->toHaveCount(1)
        ->and($logger->records[0]['level'])->toBe('error')
        ->and($logger->records[0]['context']['eventId'])->toBe('invoice-issued:'.NOTIFIED_INVOICE_ID);
});

it('logs nothing when the marker is removed after a failed delivery', function (): void {
    $notifier = new class implements InvoiceNotifier
    {
        public function invoiceIssued(InvoiceId $invoiceId, InvoiceNumber $number): void
        {
            throw new PersistenceFailure('Temporary SMTP 503', retryable: true, ambiguous: false);
        }
    };
    $logger = new RecordingLogger;

    $useCase = notifyUseCase(BillingRole::None, $notifier, logger: $logger);

    expect(fn () => $useCase->execute(systemNoticeRequest()))->toThrow(PersistenceFailure::class, 'Temporary SMTP 503');

    expect($logger->records)->toBe([]);
});

it('rethrows terminal failures when SendInvoiceIssuedNotice runs synchronously without a queue job', function (): void {
    $listener = new App\Listeners\Billing\SendInvoiceIssuedNotice(
        notifyUseCase(BillingRole::None, new RecordingInvoiceNotifier),
    );
    $badEvent = new App\Domain\Billing\Events\InvoiceIssued(
        InvoiceId::fromString(NOTIFIED_INVOICE_ID),
        new InvoiceNumber(NOTIFIED_INVOICE_NUMBER),
        Carbon\CarbonImmutable::parse('2026-01-15 10:00:00', 'UTC'),
    );

    // Swap in a policy-denying access port so execute() throws UnauthorizedAction.
    $denyingListener = new App\Listeners\Billing\SendInvoiceIssuedNotice(
        new NotifyCustomerOfIssuedInvoice(
            new class implements App\Application\Billing\Contracts\BillingAccess
            {
                public function roleOf(Actor $actor): BillingRole
                {
                    return BillingRole::None;
                }
            },
            new InvoiceAccessPolicy,
            new ImmediateTransactionBoundary,
            new InMemoryProcessedEvents,
            new RecordingInvoiceNotifier,
            new RecordingLogger,
        ),
    );

    expect(fn () => $denyingListener->handle($badEvent))->toThrow(UnauthorizedAction::class);
    $listener->handle($badEvent);
});

it('marks the queued job failed immediately when delivery outcome is ambiguous or terminal', function (PersistenceFailure $failure, bool $expectImmediateFail): void {
    $notifier = new class($failure) implements InvoiceNotifier
    {
        public function __construct(private readonly PersistenceFailure $failure) {}

        public function invoiceIssued(InvoiceId $invoiceId, InvoiceNumber $number): void
        {
            throw $this->failure;
        }
    };

    $listener = new App\Listeners\Billing\SendInvoiceIssuedNotice(
        notifyUseCase(BillingRole::None, $notifier),
    );
    $failedWith = null;
    $fakeJob = new class($failedWith) extends Illuminate\Queue\Jobs\Job implements Illuminate\Contracts\Queue\Job
    {
        public function __construct(private ?Throwable &$failedWith) {}

        public function getJobId(): string
        {
            return 'job-1';
        }

        public function getRawBody(): string
        {
            return '{}';
        }

        public function attempts(): int
        {
            return 1;
        }

        public function fail($e = null): void
        {
            $this->failedWith = $e;
        }
    };
    $listener->setJob($fakeJob);

    $event = new App\Domain\Billing\Events\InvoiceIssued(
        InvoiceId::fromString(NOTIFIED_INVOICE_ID),
        new InvoiceNumber(NOTIFIED_INVOICE_NUMBER),
        Carbon\CarbonImmutable::parse('2026-01-15 10:00:00', 'UTC'),
    );

    if ($expectImmediateFail) {
        $listener->handle($event);
        expect($failedWith)->toBe($failure);
    } else {
        expect(fn () => $listener->handle($event))->toThrow(PersistenceFailure::class);
        expect($failedWith)->toBeNull();
    }
})->with([
    'ambiguous timeout fails job instead of retrying into silent no-op' => [new PersistenceFailure('Socket timeout', retryable: true, ambiguous: true), true],
    'terminal rejection fails job' => [new PersistenceFailure('SMTP 550', retryable: false, ambiguous: false), true],
    'definite retryable rejection rethrows for queue retry' => [new PersistenceFailure('SMTP 451', retryable: true, ambiguous: false), false],
]);

it('classifies MailInvoiceNotifier SMTP and transport failures accurately', function (Throwable $mailerError, bool $expectedRetryable, bool $expectedAmbiguous): void {
    $pendingMail = new class($mailerError)
    {
        public function __construct(private readonly Throwable $mailerError) {}

        public function send(mixed $mailable): never
        {
            throw $this->mailerError;
        }
    };
    $mailer = new class($pendingMail) implements Illuminate\Contracts\Mail\Mailer
    {
        public function __construct(private readonly object $pendingMail) {}

        public function to($users, $name = null)
        {
            return $this->pendingMail;
        }

        public function cc($users, $name = null)
        {
            return $this->pendingMail;
        }

        public function bcc($users, $name = null)
        {
            return $this->pendingMail;
        }

        public function raw($text, $callback) {}

        public function send($view, array $data = [], $callback = null) {}

        public function sendNow($mailable, array $data = [], $callback = null) {}

        public function failures()
        {
            return [];
        }
    };

    $notifier = new App\Infrastructure\Billing\Notifications\MailInvoiceNotifier($mailer, 'billing@example.test');
    $caught = null;

    try {
        $notifier->invoiceIssued(InvoiceId::fromString(NOTIFIED_INVOICE_ID), new InvoiceNumber(NOTIFIED_INVOICE_NUMBER));
    } catch (PersistenceFailure $failure) {
        $caught = $failure;
    }

    expect($caught)->toBeInstanceOf(PersistenceFailure::class)
        ->and($caught?->retryable)->toBe($expectedRetryable)
        ->and($caught?->ambiguous)->toBe($expectedAmbiguous);
})->with([
    'SMTP 451 temporary deferral is definite retryable' => [new Symfony\Component\Mailer\Exception\UnexpectedResponseException('Try again', 451), true, false],
    'SMTP 550 permanent rejection is terminal' => [new Symfony\Component\Mailer\Exception\UnexpectedResponseException('No such user', 550), false, false],
    'dropped socket transport error is ambiguous' => [new Symfony\Component\Mailer\Exception\TransportException('Connection timed out after DATA'), true, true],
    'invalid configuration logic error is terminal' => [new InvalidArgumentException('Invalid address'), false, false],
]);
