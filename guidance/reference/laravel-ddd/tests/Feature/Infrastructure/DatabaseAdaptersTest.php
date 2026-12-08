<?php

declare(strict_types=1);

/*
 * Adapter tests through illuminate/database alone. They need no Laravel
 * application. They run on SQLite in memory unless these environment
 * variables name another database:
 *
 *   ADAPTER_TEST_DB_DRIVER    pgsql, mysql, or mariadb
 *   ADAPTER_TEST_DB_HOST      default 127.0.0.1
 *   ADAPTER_TEST_DB_PORT      default 5432 for pgsql, 3306 for mysql and mariadb
 *   ADAPTER_TEST_DB_DATABASE  default adapter_tests
 *   ADAPTER_TEST_DB_USERNAME  default adapter_tests
 *   ADAPTER_TEST_DB_PASSWORD  default empty
 *
 * Each test drops and creates billing_invoices, billing_role_assignments, and
 * processed_events. Give the tests a database that holds nothing else.
 *
 * On every engine the tests prove the mapping, the UTC storage, the version
 * check, and the exception translation of each database adapter. Three tests
 * need a second connection and run on PostgreSQL, MySQL, and MariaDB only:
 * the row lock of findForUpdateById(), and a retry after a real concurrency
 * error of the engine (TEST-06). No test here produces a deadlock, which
 * needs two sessions that wait for each other.
 */

use App\Application\Shared\Contracts\ProcessedEvents;
use App\Application\Shared\DTOs\Actor;
use App\Application\Shared\Exceptions\DuplicateIdentity;
use App\Application\Shared\Exceptions\PersistenceFailure;
use App\Domain\Billing\Entities\Invoice;
use App\Domain\Billing\Enums\BillingRole;
use App\Domain\Billing\Enums\InvoiceStatus;
use App\Domain\Billing\Enums\InvoiceVisibility;
use App\Domain\Billing\Exceptions\DuplicateInvoiceNumber;
use App\Domain\Billing\Repositories\InvoiceRepository;
use App\Domain\Billing\ValueObjects\InvoiceNumber;
use App\Domain\Shared\Exceptions\StaleRevision;
use App\Domain\Shared\ValueObjects\UserId;
use App\Infrastructure\Billing\Access\DatabaseBillingAccess;
use App\Infrastructure\Billing\Queries\DatabaseInvoiceQuery;
use App\Infrastructure\Billing\Repositories\EloquentInvoiceRepository;
use App\Infrastructure\Shared\Events\DatabaseProcessedEvents;
use App\Infrastructure\Shared\Persistence\DatabaseTransactionBoundary;
use App\Infrastructure\Shared\Persistence\TranslatesQueryExceptions;
use Carbon\CarbonImmutable;
use Illuminate\Container\Container;
use Illuminate\Database\Capsule\Manager as Capsule;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\QueryException;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Facade;
use Tests\Fakes\Billing\InMemoryInvoiceRepository;
use Tests\Fakes\Shared\InMemoryProcessedEvents;

const ADAPTER_TEST_USER = '01900000-0000-7000-8000-00000000aaaa';

function adapterTestDriver(): string
{
    return getenv('ADAPTER_TEST_DB_DRIVER') ?: 'sqlite';
}

/**
 * @return array<string, mixed>
 */
function adapterTestConnection(): array
{
    $driver = adapterTestDriver();

    if ($driver === 'sqlite') {
        return ['driver' => 'sqlite', 'database' => ':memory:'];
    }

    return [
        'driver' => $driver,
        'host' => getenv('ADAPTER_TEST_DB_HOST') ?: '127.0.0.1',
        'port' => getenv('ADAPTER_TEST_DB_PORT') ?: ($driver === 'pgsql' ? '5432' : '3306'),
        'database' => getenv('ADAPTER_TEST_DB_DATABASE') ?: 'adapter_tests',
        'username' => getenv('ADAPTER_TEST_DB_USERNAME') ?: 'adapter_tests',
        'password' => getenv('ADAPTER_TEST_DB_PASSWORD') ?: '',
        'charset' => $driver === 'pgsql' ? 'utf8' : 'utf8mb4',
        'prefix' => '',
        'strict' => true,
    ];
}

beforeEach(function (): void {
    // A time zone other than UTC shows any code that relies on the PHP default (TIME-05).
    $this->timezone = date_default_timezone_get();
    date_default_timezone_set('America/Denver');

    $container = new Container;
    $capsule = new Capsule($container);
    $capsule->addConnection(adapterTestConnection());
    // The lock tests use this connection as a second database session.
    $capsule->addConnection(adapterTestConnection(), 'second');
    $capsule->bootEloquent();
    $container->instance('db', $capsule->getDatabaseManager());
    Facade::clearResolvedInstances();
    Facade::setFacadeApplication($container);
    $this->database = $capsule->getDatabaseManager();

    $schema = $capsule->getConnection()->getSchemaBuilder();
    $schema->dropIfExists('billing_invoices');
    $schema->dropIfExists('billing_role_assignments');
    $schema->dropIfExists('processed_events');
    $schema->create('billing_invoices', function (Blueprint $table): void {
        $table->uuid('id')->primary();
        $table->string('number')->unique();
        $table->string('status');
        if (adapterTestDriver() === 'pgsql') {
            $table->timestampTz('issued_at', precision: 6);
            $table->timestampTz('voided_at', precision: 6)->nullable();
        } else {
            $table->dateTime('issued_at', precision: 6);
            $table->dateTime('voided_at', precision: 6)->nullable();
        }
        $table->unsignedInteger('version');
    });
    if (in_array(adapterTestDriver(), ['pgsql', 'mysql', 'mariadb'], true)) {
        DB::statement('alter table billing_invoices add constraint billing_invoices_version_positive check (version >= 1)');
    }
    $schema->create('billing_role_assignments', function (Blueprint $table): void {
        $table->uuid('user_uuid')->primary();
        $table->string('role');
    });
    $schema->create('processed_events', function (Blueprint $table): void {
        $consumer = $table->string('consumer', 128);
        $eventId = $table->string('event_id', 191);

        // DUR-06: the unique index is case-sensitive. The default collation of MySQL and MariaDB is not.
        if (in_array(adapterTestDriver(), ['mysql', 'mariadb'], true)) {
            $consumer->collation('utf8mb4_bin');
            $eventId->collation('utf8mb4_bin');
        }

        if (adapterTestDriver() === 'pgsql') {
            $table->timestampTz('processed_at', precision: 6)->index();
        } else {
            $table->dateTime('processed_at', precision: 6)->index();
        }
        $table->unique(['consumer', 'event_id']);
    });
});

afterEach(function (): void {
    foreach ($this->database->getConnections() as $connection) {
        $connection->disconnect();
    }

    date_default_timezone_set($this->timezone);
    Model::unsetConnectionResolver();
    Facade::clearResolvedInstances();
    Facade::setFacadeApplication(null);
});

function issuedInvoice(InvoiceRepository $repository, string $number, string $time = '2026-01-15 10:00:00.123456'): Invoice
{
    return Invoice::issue(
        $repository->nextIdentity(),
        new InvoiceNumber($number),
        CarbonImmutable::parse($time, 'UTC'),
    );
}

it('satisfies the InvoiceRepository contract across fake and Eloquent adapters (TEST-03)', function (Closure $makeRepository): void {
    /** @var InvoiceRepository $repository */
    $repository = $makeRepository();
    $invoice = issuedInvoice($repository, 'INV-000001');

    expect($repository->save($invoice))->toBe(1);

    $loaded = $repository->findById($invoice->id());

    expect($loaded)->not->toBeNull()
        ->and($loaded->version())->toBe(1)
        ->and($loaded->status())->toBe(InvoiceStatus::Issued)
        ->and($loaded->issuedAt()->equalTo($invoice->issuedAt()))->toBeTrue()
        ->and($loaded->issuedAt()->isUtc())->toBeTrue();

    $stale = $repository->findById($invoice->id());
    $loaded->void(CarbonImmutable::parse('2026-01-16 04:30:00.654321', 'America/Denver'));

    expect($repository->save($loaded))->toBe(2);

    $reloaded = $repository->findForUpdateById($invoice->id());
    expect($reloaded?->voidedAt()?->format('Y-m-d H:i:s.u'))->toBe('2026-01-16 11:30:00.654321')
        ->and($reloaded?->voidedAt()?->isUtc())->toBeTrue();

    expect(fn () => $repository->save($stale))->toThrow(StaleRevision::class)
        ->and(fn () => $repository->save(issuedInvoice($repository, 'INV-000001')))->toThrow(DuplicateInvoiceNumber::class)
        ->and(fn () => $repository->save(Invoice::issue($invoice->id(), new InvoiceNumber('INV-000002'), $invoice->issuedAt())))
            ->toThrow(DuplicateIdentity::class);
})->with([
    'in-memory fake' => [static fn (): InvoiceRepository => new InMemoryInvoiceRepository],
    'eloquent adapter' => [static fn (): InvoiceRepository => new EloquentInvoiceRepository],
]);

it('satisfies the ProcessedEvents contract across fake and database adapters (TEST-03)', function (Closure $makeStore): void {
    /** @var ProcessedEvents $store */
    $store = $makeStore();

    expect($store->recordIfUnprocessed('billing.notice', 'invoice-issued:a'))->toBeTrue()
        ->and($store->recordIfUnprocessed('billing.notice', 'invoice-issued:a'))->toBeFalse()
        ->and($store->recordIfUnprocessed('billing.notice', 'invoice-issued:A'))->toBeTrue()
        ->and($store->recordIfUnprocessed('Billing.Notice', 'invoice-issued:a'))->toBeTrue();

    $store->forget('billing.notice', 'invoice-issued:a');

    expect($store->recordIfUnprocessed('billing.notice', 'invoice-issued:a'))->toBeTrue()
        ->and(fn () => $store->recordIfUnprocessed('', 'invoice-issued:a'))->toThrow(InvalidArgumentException::class);
})->with([
    'in-memory fake' => [static fn (): ProcessedEvents => new InMemoryProcessedEvents],
    'database adapter' => [static fn (): ProcessedEvents => new DatabaseProcessedEvents],
]);

it('stores a new invoice at version 1 and rebuilds it with microsecond UTC instants', function (): void {
    $repository = new EloquentInvoiceRepository;
    $invoice = issuedInvoice($repository, 'INV-000001');

    expect($repository->save($invoice))->toBe(1);

    $loaded = $repository->findById($invoice->id());

    expect($loaded->version())->toBe(1)
        ->and($loaded->status())->toBe(InvoiceStatus::Issued)
        ->and($loaded->issuedAt()->format('Y-m-d\TH:i:s.uP'))->toBe('2026-01-15T10:00:00.123456+00:00');

    if (adapterTestDriver() !== 'pgsql') {
        expect(DB::table('billing_invoices')->value('issued_at'))->toBe('2026-01-15 10:00:00.123456');
    }
});

it('stores an instant from another time zone in UTC on the update path', function (): void {
    $repository = new EloquentInvoiceRepository;
    $invoice = issuedInvoice($repository, 'INV-000001');
    $repository->save($invoice);

    $loaded = $repository->findForUpdateById($invoice->id());
    $loaded->void(CarbonImmutable::parse('2026-01-16 04:30:00.654321', 'America/Denver'));

    expect($repository->save($loaded))->toBe(2)
        ->and(DB::table('billing_invoices')->value('status'))->toBe(InvoiceStatus::Voided->value)
        ->and($repository->findById($invoice->id())?->voidedAt()?->format('Y-m-d\TH:i:s.uP'))
        ->toBe('2026-01-16T11:30:00.654321+00:00');

    if (adapterTestDriver() !== 'pgsql') {
        expect(DB::table('billing_invoices')->value('voided_at'))->toBe('2026-01-16 11:30:00.654321');
    }
});

it('preserves UTC instants on PostgreSQL timestamptz under a non-UTC session time zone', function (): void {
    DB::statement("set session time zone 'America/Denver'");
    $repository = new EloquentInvoiceRepository;
    $invoice = issuedInvoice($repository, 'INV-000099');
    $repository->save($invoice);

    $first = $repository->findById($invoice->id());
    expect($first?->issuedAt()->format('Y-m-d\TH:i:s.uP'))->toBe('2026-01-15T10:00:00.123456+00:00');

    // Re-saving must not drift the stored instant by the session offset.
    $repository->save($first);
    $second = $repository->findById($invoice->id());
    expect($second?->issuedAt()->format('Y-m-d\TH:i:s.uP'))->toBe('2026-01-15T10:00:00.123456+00:00');
})->skip(adapterTestDriver() !== 'pgsql', 'This test needs PostgreSQL.');

it('wraps corrupt persisted rows in PersistenceFailure instead of BusinessRuleViolation or ValueError', function (): void {
    $repository = new EloquentInvoiceRepository;
    $id = $repository->nextIdentity();

    DB::table('billing_invoices')->insert([
        'id' => $id->value,
        'number' => 'BAD-ROW',
        'status' => 'issued',
        'issued_at' => '2026-01-15 10:00:00.000000',
        'voided_at' => null,
        'version' => 1,
    ]);

    expect(fn () => $repository->findById($id))->toThrow(PersistenceFailure::class);

    DB::table('billing_invoices')->where('id', $id->value)->update(['status' => 'unknown_status']);

    expect(fn () => (new DatabaseInvoiceQuery)->findRow($id, InvoiceVisibility::All))
        ->toThrow(PersistenceFailure::class);
});

it('reports a second invoice with the same number as DuplicateInvoiceNumber', function (): void {
    $repository = new EloquentInvoiceRepository;
    $repository->save(issuedInvoice($repository, 'INV-000001'));

    expect(fn () => $repository->save(issuedInvoice($repository, 'INV-000001')))
        ->toThrow(DuplicateInvoiceNumber::class);
});

it('reports a second invoice with the same ID and another number as DuplicateIdentity', function (): void {
    $repository = new EloquentInvoiceRepository;
    $first = issuedInvoice($repository, 'INV-000001');
    $repository->save($first);

    $sameId = Invoice::issue($first->id(), new InvoiceNumber('INV-000002'), CarbonImmutable::parse('2026-01-15 10:00:00', 'UTC'));

    expect(fn () => $repository->save($sameId))->toThrow(DuplicateIdentity::class);
});

it('refuses to save a copy that was loaded before another change', function (): void {
    $repository = new EloquentInvoiceRepository;
    $invoice = issuedInvoice($repository, 'INV-000001');
    $repository->save($invoice);

    $stale = $repository->findById($invoice->id());
    $repository->save($repository->findById($invoice->id()));

    expect(fn () => $repository->save($stale))->toThrow(StaleRevision::class);
});

it('wraps a query failure and keeps no framework exception as the thrown type', function (): void {
    DB::connection()->getSchemaBuilder()->drop('billing_invoices');
    $repository = new EloquentInvoiceRepository;

    expect(fn () => $repository->findById($repository->nextIdentity()))->toThrow(PersistenceFailure::class);
});

it('marks only a concurrency error as retryable', function (): void {
    $adapter = new class
    {
        use TranslatesQueryExceptions;

        public function translate(string $driverMessage): PersistenceFailure
        {
            return $this->persistenceFailure(
                new QueryException('testing', 'select 1', [], new RuntimeException($driverMessage)),
                'Could not run the statement.',
            );
        }
    };

    expect($adapter->translate('SQLSTATE[40001]: Serialization failure: 1213 Deadlock found when trying to get lock; try restarting transaction')->retryable)->toBeTrue()
        ->and($adapter->translate('SQLSTATE[42S02]: Base table or view not found')->retryable)->toBeFalse();
});

it('reads an invoice row as a DTO with UTC instants', function (): void {
    $repository = new EloquentInvoiceRepository;
    $invoice = issuedInvoice($repository, 'INV-000001');
    $repository->save($invoice);

    $query = new DatabaseInvoiceQuery;
    $row = $query->findRow($invoice->id(), InvoiceVisibility::All);

    expect($row->number)->toBe('INV-000001')
        ->and($row->issuedAt->format('Y-m-d\TH:i:s.uP'))->toBe('2026-01-15T10:00:00.123456+00:00')
        ->and($row->voidedAt)->toBeNull()
        ->and($row->version)->toBe(1)
        ->and($query->findRow($invoice->id(), InvoiceVisibility::None))->toBeNull();
});

it('records a processed event once and records it again after forget()', function (): void {
    $processedEvents = new DatabaseProcessedEvents;

    expect($processedEvents->recordIfUnprocessed('billing.notice', 'invoice-issued:1'))->toBeTrue()
        ->and($processedEvents->recordIfUnprocessed('billing.notice', 'invoice-issued:1'))->toBeFalse()
        ->and($processedEvents->recordIfUnprocessed('billing.other', 'invoice-issued:1'))->toBeTrue();

    $processedEvents->forget('billing.notice', 'invoice-issued:1');

    expect($processedEvents->recordIfUnprocessed('billing.notice', 'invoice-issued:1'))->toBeTrue()
        ->and(fn () => $processedEvents->recordIfUnprocessed('', 'invoice-issued:1'))->toThrow(InvalidArgumentException::class);
});

it('treats two keys that differ only by case as two keys', function (): void {
    $processedEvents = new DatabaseProcessedEvents;

    expect($processedEvents->recordIfUnprocessed('billing.notice', 'invoice-issued:a'))->toBeTrue()
        ->and($processedEvents->recordIfUnprocessed('billing.notice', 'invoice-issued:A'))->toBeTrue()
        ->and($processedEvents->recordIfUnprocessed('Billing.Notice', 'invoice-issued:a'))->toBeTrue()
        ->and($processedEvents->recordIfUnprocessed('billing.notice', 'invoice-issued:a'))->toBeFalse();
});

it('returns the stored role of a user and never a reserved system role', function (string $storedRole, BillingRole $expected): void {
    DB::table('billing_role_assignments')->insert(['user_uuid' => ADAPTER_TEST_USER, 'role' => $storedRole]);

    expect((new DatabaseBillingAccess)->roleOf(Actor::user(UserId::fromString(ADAPTER_TEST_USER))))->toBe($expected);
})->with([
    'a clerk' => ['clerk', BillingRole::Clerk],
    'a stored system role' => ['notice_sender', BillingRole::None],
]);

it('gives a system actor a role only for a known source', function (): void {
    $access = new DatabaseBillingAccess;

    expect($access->roleOf(Actor::system('listener:billing:send-invoice-issued-notice')))->toBe(BillingRole::NoticeSender)
        ->and($access->roleOf(Actor::system('cli:billing:unrelated')))->toBe(BillingRole::None)
        ->and($access->roleOf(Actor::guest()))->toBe(BillingRole::None)
        ->and($access->roleOf(Actor::user(UserId::fromString(ADAPTER_TEST_USER))))->toBe(BillingRole::None);
});

it('refuses to open a transaction inside an open transaction', function (): void {
    $boundary = new DatabaseTransactionBoundary;

    expect(fn () => DB::transaction(fn () => $boundary->run(fn () => 'ran')))->toThrow(PersistenceFailure::class);
});

it('does not retry inside an already-open outer transaction when forbidNesting is false', function (): void {
    $calls = 0;
    $boundary = new DatabaseTransactionBoundary(attempts: 3, forbidNesting: false);

    DB::transaction(function () use ($boundary, &$calls): void {
        expect(function () use ($boundary, &$calls): void {
            $boundary->run(function () use (&$calls): never {
                $calls++;

                throw new PersistenceFailure('Serialization failure.', retryable: true);
            });
        })->toThrow(PersistenceFailure::class);
    });

    expect($calls)->toBe(1);
});

it('runs the callback again after a retryable failure and rolls back each failed attempt', function (): void {
    $calls = 0;

    $result = (new DatabaseTransactionBoundary(attempts: 3))->run(function () use (&$calls): string {
        $calls++;
        DB::table('processed_events')->insert([
            'consumer' => 'test',
            'event_id' => "attempt-{$calls}",
            'processed_at' => '2026-01-15 10:00:00.000000',
        ]);

        if ($calls < 3) {
            throw new PersistenceFailure('Deadlock.', retryable: true);
        }

        return 'committed';
    });

    expect($result)->toBe('committed')
        ->and($calls)->toBe(3)
        ->and(DB::table('processed_events')->pluck('event_id')->all())->toBe(['attempt-3']);
});

it('does not run the callback again after a failure that is not retryable', function (): void {
    $calls = 0;
    $boundary = new DatabaseTransactionBoundary(attempts: 3);

    expect(function () use ($boundary, &$calls): void {
        $boundary->run(function () use (&$calls): never {
            $calls++;

            throw new PersistenceFailure('A constraint refused the row.');
        });
    })->toThrow(PersistenceFailure::class);

    expect($calls)->toBe(1)
        ->and(DB::transactionLevel())->toBe(0);
});

it('never re-runs the callback when an after-commit hook throws a retryable failure', function (): void {
    $calls = 0;
    $connection = DB::connection();
    $connection->setTransactionManager(new Illuminate\Database\DatabaseTransactionsManager);
    $boundary = new DatabaseTransactionBoundary(attempts: 3);

    expect(function () use ($boundary, $connection, &$calls): void {
        $boundary->run(function () use ($connection, &$calls): void {
            $calls++;
            $connection->table('processed_events')->insert([
                'consumer' => 'after-commit-test',
                'event_id' => "attempt-{$calls}",
                'processed_at' => '2026-01-15 10:00:00.000000',
            ]);
            $connection->afterCommit(static function (): never {
                throw new PersistenceFailure('Simulated deadlock in after-commit queue insert.', retryable: true);
            });
        });
    })->toThrow(PersistenceFailure::class, 'Simulated deadlock');

    expect($calls)->toBe(1)
        ->and($connection->transactionLevel())->toBe(0)
        ->and($connection->table('processed_events')->where('consumer', 'after-commit-test')->count())->toBe(1);
});

it('wraps raw database exceptions crossing DatabaseTransactionBoundary in PersistenceFailure', function (): void {
    $boundary = new DatabaseTransactionBoundary(attempts: 1);

    expect(fn () => $boundary->run(static function (): never {
        throw new PDOException('Simulated connection error.');
    }))->toThrow(PersistenceFailure::class);
});

it('keeps the row lock of findForUpdateById() until the transaction ends', function (): void {
    $repository = new EloquentInvoiceRepository;
    $invoice = issuedInvoice($repository, 'INV-000001');
    $repository->save($invoice);

    // A second session asks for the row lock and does not wait for it.
    $lockInSecondSession = static fn (): array => DB::connection('second')
        ->select('select id from billing_invoices where id = ? for update nowait', [$invoice->id()->value]);

    // A plain read takes no row lock.
    DB::beginTransaction();
    $repository->findById($invoice->id());
    $afterPlainRead = $lockInSecondSession();
    DB::rollBack();

    DB::beginTransaction();
    $repository->findForUpdateById($invoice->id());

    try {
        expect($lockInSecondSession)->toThrow(QueryException::class);
    } finally {
        DB::rollBack();
    }

    expect($afterPlainRead)->toHaveCount(1)
        ->and($lockInSecondSession())->toHaveCount(1);
})->skip(adapterTestDriver() === 'sqlite', 'SQLite has no row locks.');

it('runs the callback again after PostgreSQL refuses a concurrent update', function (): void {
    $repository = new EloquentInvoiceRepository;
    $invoice = issuedInvoice($repository, 'INV-000001');
    $repository->save($invoice);
    $id = $invoice->id();
    $attempts = 0;

    $version = (new DatabaseTransactionBoundary(attempts: 2))->run(function () use ($repository, $id, &$attempts): int {
        $attempts++;
        DB::statement('set transaction isolation level repeatable read');
        $loaded = $repository->findById($id);

        if ($attempts === 1) {
            // Another session changes the row after this transaction read it.
            DB::connection('second')->update('update billing_invoices set status = status where id = ?', [$id->value]);
        }

        $loaded->void(CarbonImmutable::parse('2026-01-16 11:30:00', 'UTC'));

        // On the first attempt PostgreSQL answers with SQLSTATE 40001, and the repository throws a retryable PersistenceFailure.
        return $repository->save($loaded);
    });

    expect($attempts)->toBe(2)
        ->and($version)->toBe(2)
        ->and(DB::table('billing_invoices')->value('status'))->toBe(InvoiceStatus::Voided->value);
})->skip(adapterTestDriver() !== 'pgsql', 'This test needs PostgreSQL.');

it('runs the callback again after MySQL or MariaDB reports a lock wait timeout', function (): void {
    $repository = new EloquentInvoiceRepository;
    $invoice = issuedInvoice($repository, 'INV-000001');
    $repository->save($invoice);
    $id = $invoice->id();
    $attempts = 0;
    $second = DB::connection('second');
    DB::statement('set session innodb_lock_wait_timeout = 1');

    try {
        $version = (new DatabaseTransactionBoundary(attempts: 2))->run(function () use ($repository, $id, $second, &$attempts): int {
            $attempts++;

            if ($attempts === 1) {
                // Another session locks the row and keeps the lock.
                $second->beginTransaction();
                $second->select('select id from billing_invoices where id = ? for update', [$id->value]);
            } else {
                $second->rollBack();
            }

            $loaded = $repository->findById($id);
            $loaded->void(CarbonImmutable::parse('2026-01-16 11:30:00', 'UTC'));

            // On the first attempt the engine answers with error 1205, and the repository throws a retryable PersistenceFailure.
            return $repository->save($loaded);
        });
    } finally {
        if ($second->transactionLevel() > 0) {
            $second->rollBack();
        }
    }

    expect($attempts)->toBe(2)
        ->and($version)->toBe(2)
        ->and(DB::table('billing_invoices')->value('status'))->toBe(InvoiceStatus::Voided->value);
})->skip(! in_array(adapterTestDriver(), ['mysql', 'mariadb'], true), 'This test needs MySQL or MariaDB.');
