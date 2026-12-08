<?php

declare(strict_types=1);

use App\Application\Shared\Attributes\NoAuthorization;
use App\Application\Shared\Contracts\ProcessedEvents;
use App\Application\Shared\DTOs\Actor;
use App\Application\Shared\DTOs\PageRequest;
use App\Application\Shared\DTOs\PageResult;
use App\Application\Shared\Exceptions\DuplicateIdentity;
use App\Application\Shared\Exceptions\PersistenceFailure;
use App\Domain\Billing\Entities\Invoice;
use App\Domain\Billing\Enums\BillingRole;
use App\Domain\Billing\Exceptions\DuplicateInvoiceNumber;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use App\Infrastructure\Shared\Casts\UtcImmutableDatetime;
use App\Models\Billing\Invoice as InvoiceModel;
use App\Models\User;
use Carbon\CarbonImmutable;
use Tests\Fakes\Billing\InMemoryInvoiceRepository;
use Tests\Fakes\Shared\InMemoryProcessedEvents;

it('validates PageRequest and PageResult bounds', function (): void {
    expect(fn () => new PageRequest(0, 25))->toThrow(InvalidArgumentException::class)
        ->and(fn () => new PageRequest(1, 0))->toThrow(InvalidArgumentException::class)
        ->and(fn () => new PageRequest(1, PageRequest::MAX_PER_PAGE + 1))->toThrow(InvalidArgumentException::class)
        ->and(fn () => new PageResult([], -1, 1, 25))->toThrow(InvalidArgumentException::class)
        ->and(fn () => new PageResult([], 0, 0, 25))->toThrow(InvalidArgumentException::class)
        ->and(fn () => new PageResult([], 0, 1, 0))->toThrow(InvalidArgumentException::class)
        ->and(fn () => new PageResult(['k' => 'v'], 1, 1, 25))->toThrow(InvalidArgumentException::class)
        ->and(fn () => new PageResult(['a', 'b'], 2, 1, 1))->toThrow(InvalidArgumentException::class);

    $request = new PageRequest(2, 50);
    $result = new PageResult(['a'], 1, 2, 50);

    expect($request->page)->toBe(2)
        ->and($request->perPage)->toBe(50)
        ->and($result->total)->toBe(1);
});

it('rejects empty NoAuthorization reasons and whitespace system actor sources', function (): void {
    expect(fn () => new NoAuthorization('   '))->toThrow(InvalidArgumentException::class)
        ->and(fn () => Actor::system(''))->toThrow(InvalidArgumentException::class)
        ->and(fn () => Actor::system('   '))->toThrow(InvalidArgumentException::class);
});

it('keeps InMemoryProcessedEvents tuple-safe and enforces key bounds', function (): void {
    $processed = new InMemoryProcessedEvents;

    expect($processed->recordIfUnprocessed('billing|mail', 'xx'))->toBeTrue()
        ->and($processed->recordIfUnprocessed('billing', 'mail|xx'))->toBeTrue()
        ->and($processed->recordIfUnprocessed('billing', 'mail|xx'))->toBeFalse();

    $processed->forget('billing', 'mail|xx');

    expect($processed->recordIfUnprocessed('billing', 'mail|xx'))->toBeTrue()
        ->and(fn () => $processed->recordIfUnprocessed('', 'x'))->toThrow(InvalidArgumentException::class)
        ->and(fn () => $processed->recordIfUnprocessed('c', str_repeat('a', ProcessedEvents::MAX_EVENT_ID_LENGTH + 1)))
            ->toThrow(InvalidArgumentException::class);
});

it('preserves stock User fillable, hidden, and uuid identity configuration', function (): void {
    $user = new User([
        'name' => 'Ada Lovelace',
        'email' => 'ada@example.test',
    ]);
    $user->setRawAttributes([
        'name' => 'Ada Lovelace',
        'email' => 'ada@example.test',
        'password' => '$2y$10$examplehashedvalue',
        'remember_token' => 'tok-123',
    ]);

    $serialized = $user->toArray();

    expect($user->getFillable())->toBe(['name', 'email', 'password'])
        ->and($user->getHidden())->toBe(['password', 'remember_token'])
        ->and($user->getCasts())->toHaveKey('email_verified_at', 'datetime')
        ->and($user->getCasts())->toHaveKey('password', 'hashed')
        ->and($user->uniqueIds())->toBe(['uuid'])
        ->and($user->getIncrementing())->toBeTrue()
        ->and($serialized)->not->toHaveKey('password')
        ->and($serialized)->not->toHaveKey('remember_token')
        ->and($serialized['email'])->toBe('ada@example.test');
});

it('hydrates stored wall times as UTC regardless of PHP process timezone', function (): void {
    $previous = date_default_timezone_get();
    date_default_timezone_set('America/Denver');

    try {
        $cast = new UtcImmutableDatetime;
        $model = new InvoiceModel;
        $hydrated = $cast->get($model, 'issued_at', '2026-01-15 10:00:00.123456', []);

        expect($hydrated?->format('Y-m-d\TH:i:s.uP'))->toBe('2026-01-15T10:00:00.123456+00:00')
            ->and($cast->set($model, 'issued_at', CarbonImmutable::parse('2026-01-15 03:00:00.654321', 'America/Denver'), []))
            ->toBe('2026-01-15 10:00:00.654321')
            ->and(UtcImmutableDatetime::formatForStorage(CarbonImmutable::parse('2026-01-15 03:00:00.654321', 'America/Denver'), 'pgsql'))
            ->toBe('2026-01-15 10:00:00.654321+00:00')
            ->and($cast->compare($model, 'issued_at', '2026-01-15 10:00:00', '2026-01-15 10:00:00.000000'))->toBeTrue()
            ->and($cast->compare($model, 'issued_at', '2026-01-15 10:00:00+00', '2026-01-15 10:00:00.000000+00:00'))->toBeTrue()
            ->and($cast->compare($model, 'issued_at', '2026-01-15 10:00:00', '2026-01-15 10:00:01'))->toBeFalse()
            ->and(fn () => $cast->get($model, 'issued_at', '', []))->toThrow(PersistenceFailure::class)
            ->and(fn () => $cast->get($model, 'issued_at', '   ', []))->toThrow(PersistenceFailure::class)
            ->and(fn () => $cast->get($model, 'issued_at', 'today', []))->toThrow(PersistenceFailure::class)
            ->and(fn () => $cast->get($model, 'issued_at', '10:30', []))->toThrow(PersistenceFailure::class)
            ->and(fn () => $cast->get($model, 'issued_at', '2026-02-30 10:00:00', []))->toThrow(PersistenceFailure::class)
            ->and(fn () => $cast->get($model, 'issued_at', 'not-a-date', []))->toThrow(PersistenceFailure::class);
    } finally {
        date_default_timezone_set($previous);
    }
});

it('never resolves stored user role strings to a reserved system role', function (): void {
    expect(BillingRole::fromStoredUserRole('admin'))->toBe(BillingRole::Admin)
        ->and(BillingRole::fromStoredUserRole('clerk'))->toBe(BillingRole::Clerk)
        ->and(BillingRole::fromStoredUserRole('system'))->toBe(BillingRole::None)
        ->and(BillingRole::fromStoredUserRole('notice_sender'))->toBe(BillingRole::None)
        ->and(BillingRole::fromStoredUserRole(null))->toBe(BillingRole::None);
});

it('distinguishes DuplicateIdentity and DuplicateInvoiceNumber in InMemoryInvoiceRepository', function (): void {
    $repo = new InMemoryInvoiceRepository;
    $id = $repo->nextIdentity();
    $now = CarbonImmutable::parse('2026-01-15 10:00:00', 'UTC');

    $first = Invoice::issue($id, new InvoiceNumber('INV-000001'), $now);
    $repo->save($first);

    expect(fn () => $repo->save(Invoice::issue($id, new InvoiceNumber('INV-000002'), $now)))
        ->toThrow(DuplicateIdentity::class)
        ->and(fn () => $repo->save(Invoice::issue($repo->nextIdentity(), new InvoiceNumber('INV-000001'), $now)))
        ->toThrow(DuplicateInvoiceNumber::class);
});
