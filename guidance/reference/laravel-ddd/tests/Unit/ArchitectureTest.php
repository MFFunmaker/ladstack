<?php

declare(strict_types=1);

/*
 * Architecture baseline for the LAD Stack Laravel + DDD standard.
 *
 * Copy this file to tests/Unit/ArchitectureTest.php. It needs no Laravel
 * application and no configuration: it finds the bounded contexts from the
 * directories under app/Domain and app/Application, so a new context is
 * tested from the moment its directory exists.
 *
 * For incremental adoption (MAP-03), the optional file architecture-legacy.php
 * next to this file returns a list of paths from the repository root (for
 * example ['app/Models/LegacyOrder.php', 'app/Http/Controllers/Legacy']). A
 * listed file, or every file under a listed directory, is exempt from every
 * check in this file. Code that is not listed gets no exemption, also when it
 * imports a listed class. The suite fails when a listed path no longer exists,
 * so the list can only shrink.
 *
 * Each arch() expectation names one namespace. Run `composer verify` after
 * you change a rule: it plants one violation per rule and requires the
 * rule to fail.
 */

use App\Application\Shared\Attributes\NoAuthorization;
use App\Application\Shared\Contracts\AccessPort;
use App\Application\Shared\Contracts\IntegrationEvent;
use App\Application\Shared\Contracts\Outbox;
use App\Application\Shared\Contracts\ProcessedEvents;
use App\Application\Shared\Contracts\TransactionBoundary;
use App\Domain\Shared\AggregateRoot;
use App\Domain\Shared\Exceptions\BusinessRuleViolation;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Queue\Attributes\Backoff as BackoffAttribute;
use Illuminate\Queue\Attributes\RetryFor as RetryForAttribute;
use Illuminate\Queue\Attributes\Tries as TriesAttribute;
use Illuminate\Queue\InteractsWithQueue;
use PhpParser\Node;
use PhpParser\Node\Expr\ArrayDimFetch;
use PhpParser\Node\Expr\ArrowFunction;
use PhpParser\Node\Expr\Assign;
use PhpParser\Node\Expr\BinaryOp\Coalesce;
use PhpParser\Node\Expr\ClassConstFetch;
use PhpParser\Node\Expr\Closure as ClosureExpr;
use PhpParser\Node\Expr\FuncCall;
use PhpParser\Node\Expr\Instanceof_;
use PhpParser\Node\Expr\MethodCall;
use PhpParser\Node\Expr\New_;
use PhpParser\Node\Expr\NullsafeMethodCall;
use PhpParser\Node\Expr\NullsafePropertyFetch;
use PhpParser\Node\Expr\PropertyFetch;
use PhpParser\Node\Expr\ShellExec;
use PhpParser\Node\Expr\StaticCall;
use PhpParser\Node\Expr\Ternary;
use PhpParser\Node\Expr\Variable;
use PhpParser\Node\FunctionLike;
use PhpParser\Node\Identifier;
use PhpParser\Node\Name;
use PhpParser\Node\Name\FullyQualified;
use PhpParser\Node\Scalar\Int_;
use PhpParser\Node\Scalar\String_;
use PhpParser\Node\Stmt\Catch_;
use PhpParser\Node\Stmt\Class_;
use PhpParser\Node\Stmt\ClassLike;
use PhpParser\Node\Stmt\Declare_;
use PhpParser\Node\Stmt\Foreach_;
use PhpParser\Node\Stmt\GroupUse;
use PhpParser\Node\Stmt\Interface_;
use PhpParser\Node\Stmt\Use_;
use PhpParser\NodeTraverser;
use PhpParser\NodeVisitor\NameResolver;
use PhpParser\NodeVisitorAbstract;
use PhpParser\ParserFactory;
use Psr\Clock\ClockInterface;
use Psr\EventDispatcher\EventDispatcherInterface;
use Psr\Log\LoggerInterface;

$rootPath = dirname(__DIR__, 2);
$appPath = $rootPath.'/app';

$legacyFile = __DIR__.'/architecture-legacy.php';
$legacyPaths = is_file($legacyFile) ? require $legacyFile : [];

if (! is_array($legacyPaths) || array_filter($legacyPaths, static fn (mixed $path): bool => ! is_string($path) || trim($path, '/') === '') !== []) {
    throw new RuntimeException('tests/Unit/architecture-legacy.php must return a list of paths from the repository root.');
}

/** @var list<string> $legacyPaths */
$legacyPaths = array_values(array_map(static fn (string $path): string => trim($path, '/'), $legacyPaths));

$isLegacy = static function (string $relativeFromRoot) use ($legacyPaths): bool {
    $normalized = ltrim($relativeFromRoot, '/');

    foreach ($legacyPaths as $legacy) {
        if ($normalized === $legacy || str_starts_with($normalized, $legacy.'/')) {
            return true;
        }
    }

    return false;
};

/*
 * Pest matches an ignored name by its prefix. A listed directory therefore
 * becomes a namespace that ends with a backslash, which matches only what the
 * directory holds. A listed file becomes its class name; the test "every file
 * in architecture-legacy.php exempts only itself" fails when that class name is
 * also the start of the name of a class that is not listed.
 */
$legacyNames = [];

foreach ($legacyPaths as $legacy) {
    if (! str_starts_with($legacy, 'app/')) {
        continue;
    }

    $name = 'App\\'.str_replace('/', '\\', substr($legacy, 4));
    $legacyNames[] = str_ends_with($name, '.php') ? substr($name, 0, -4) : $name.'\\';
}

/**
 * The legacy names that an arch() expectation on $namespace passes to ->ignoring(): those inside
 * the namespace, and a listed directory that holds the namespace. A legacy class is never ignored
 * in an expectation on another namespace, so new code that imports legacy code is still reported.
 *
 * @return list<string>
 */
$legacyIn = static fn (string $namespace): array => array_values(array_filter(
    $legacyNames,
    static fn (string $name): bool => str_starts_with($name, $namespace.'\\')
        || (str_ends_with($name, '\\') && str_starts_with($namespace.'\\', $name)),
));

/** @return list<string> Names of the directories that match the pattern. */
$directories = static fn (string $pattern): array => array_map(basename(...), glob($pattern, GLOB_ONLYDIR) ?: []);

/** @return list<string> Names of the PHP files, without the extension, that match the pattern. */
$files = static fn (string $pattern): array => array_map(
    static fn (string $path): string => basename($path, '.php'),
    glob($pattern) ?: [],
);

/** @return list<string> The path, from app/, of every non-legacy PHP file under app/{$directory}. */
$phpFilesIn = static function (string $directory) use ($appPath, $isLegacy): array {
    $target = $directory === '' ? $appPath : $appPath.'/'.$directory;

    if (! is_dir($target)) {
        return [];
    }

    $paths = [];
    $iterator = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($target, FilesystemIterator::SKIP_DOTS | FilesystemIterator::UNIX_PATHS),
    );
    $normalizedAppPath = str_replace('\\', '/', $appPath);

    foreach ($iterator as $file) {
        if ($file->getExtension() !== 'php') {
            continue;
        }

        $relative = substr(str_replace('\\', '/', $file->getPathname()), strlen($normalizedAppPath) + 1);

        if ($isLegacy('app/'.$relative)) {
            continue;
        }

        $paths[] = $relative;
    }

    sort($paths);

    return $paths;
};

/** @return list<class-string> Every non-legacy class, interface, and enum under app/{$directory}. */
$classesIn = static fn (string $directory): array => array_map(
    static fn (string $path): string => 'App\\'.str_replace('/', '\\', substr($path, 0, -4)),
    $phpFilesIn($directory),
);

$definedByPhp = static function (string $name): bool {
    if (in_array(strtolower($name), ['true', 'false', 'null', 'self', 'parent', 'static'], true)) {
        return true;
    }

    if (function_exists($name)) {
        return (new ReflectionFunction($name))->isInternal();
    }

    if (class_exists($name) || interface_exists($name) || trait_exists($name) || enum_exists($name)) {
        return (new ReflectionClass($name))->isInternal();
    }

    return defined($name);
};

$parser = (new ParserFactory)->createForHostVersion();

/**
 * Parses a PHP file with nikic/php-parser + NameResolver to extract:
 * - rootNames: single-segment imports (including comma-separated) and \Name refs not defined by PHP
 * - referencedClasses: resolved FQNs of every referenced class/interface/enum (excluding own declaration)
 * - staticCalls: list of [resolvedClass, methodName] pairs
 * - newClasses: resolved FQNs instantiated with `new`
 * - userAccesses: what the file takes from the authenticated user other than ->uuid and the gate methods (ENT-06)
 *
 * @return array{
 *     rootNames: list<string>,
 *     referencedClasses: list<string>,
 *     staticCalls: list<array{string, string}>,
 *     methodCalls: list<string>,
 *     stringLiterals: list<string>,
 *     newClasses: list<string>,
 *     userAccesses: list<string>,
 *     hasStrictTypes: bool,
 *     hasShellExec: bool,
 *     nonInlineEvents: list<string>
 * }
 */
$inspectFile = static function (string $absolutePath) use ($parser, $definedByPhp): array {
    $code = (string) file_get_contents($absolutePath);
    $ast = $parser->parse($code);

    if ($ast === null) {
        return [
            'rootNames' => [],
            'referencedClasses' => [],
            'staticCalls' => [],
            'methodCalls' => [],
            'stringLiterals' => [],
            'newClasses' => [],
            'userAccesses' => [],
            'hasStrictTypes' => false,
            'hasShellExec' => false,
            'nonInlineEvents' => [],
        ];
    }

    $rootNames = [];
    $rawImports = new class($rootNames) extends NodeVisitorAbstract
    {
        /** @param list<string> $rootNames */
        public function __construct(public array &$rootNames) {}

        public function enterNode(Node $node): ?Node
        {
            if ($node instanceof Use_ && $node->type === Use_::TYPE_NORMAL) {
                foreach ($node->uses as $use) {
                    $name = $use->name->toString();

                    if (! str_contains($name, '\\')) {
                        $this->rootNames[] = $name;
                    }
                }
            }

            if ($node instanceof FullyQualified) {
                $name = $node->toString();

                if (! str_contains($name, '\\')) {
                    $this->rootNames[] = $name;
                }
            }

            return null;
        }
    };

    $rawTraverser = new NodeTraverser;
    $rawTraverser->addVisitor($rawImports);
    $rawTraverser->traverse($ast);

    $resolver = new NodeTraverser;
    $resolver->addVisitor(new NameResolver);
    $resolvedAst = $resolver->traverse($ast);

    $referenced = [];
    $staticCalls = [];
    $methodCalls = [];
    $stringLiterals = [];
    $newClasses = [];
    $declared = [];
    $hasStrictTypes = false;
    $hasShellExec = false;
    $nonInlineEvents = [];
    $dbTransactionCalls = [];

    $collector = new class($referenced, $staticCalls, $methodCalls, $stringLiterals, $newClasses, $declared, $hasStrictTypes, $hasShellExec, $nonInlineEvents, $dbTransactionCalls) extends NodeVisitorAbstract
    {
        private const array DB_TYPES = [
            'PDO',
            'Pdo\Pgsql',
            'Pdo\Mysql',
            'Pdo\Sqlite',
            'Pdo\Dblib',
            'Pdo\Firebird',
            'Pdo\Odbc',
            'Illuminate\Database\Connection',
            'Illuminate\Database\ConnectionInterface',
            'Illuminate\Database\DatabaseManager',
            'Illuminate\Database\ConnectionResolverInterface',
        ];

        private const array DISPATCHER_TYPES = [
            'Psr\EventDispatcher\EventDispatcherInterface',
            'Illuminate\Contracts\Events\Dispatcher',
        ];

        private const array TXN_METHODS = ['transaction', 'begintransaction', 'commit', 'rollback'];

        private const array IMPLICIT_TXN_METHODS = ['saveorfail', 'deleteorfail'];

        /** @var list<string> Loop variables bound by foreach (...->releaseEvents() as $var). */
        private array $releaseLoopVars = [];

        /** @var list<array{isAggregate: bool, props: array<string, list<string>>}> */
        private array $classStack = [];

        /** @var list<array{releasedLists: array<string, true>, dbVars: array<string, true>, outboxVars: array<string, true>, dispatcherVars: array<string, true>}> */
        private array $fnStack = [['releasedLists' => [], 'dbVars' => [], 'outboxVars' => [], 'dispatcherVars' => []]];

        /**
         * @param  list<string>  $referenced
         * @param  list<array{string, string}>  $staticCalls
         * @param  list<string>  $methodCalls
         * @param  list<string>  $stringLiterals
         * @param  list<string>  $newClasses
         * @param  list<string>  $declared
         * @param  list<string>  $nonInlineEvents
         * @param  list<string>  $dbTransactionCalls
         */
        public function __construct(
            public array &$referenced,
            public array &$staticCalls,
            public array &$methodCalls,
            public array &$stringLiterals,
            public array &$newClasses,
            public array &$declared,
            public bool &$hasStrictTypes,
            public bool &$hasShellExec,
            public array &$nonInlineEvents,
            public array &$dbTransactionCalls,
        ) {}

        public function enterNode(Node $node): ?Node
        {
            if ($node instanceof ClassLike) {
                $props = [];

                foreach ($node->getProperties() as $property) {
                    $types = $this->typeNames($property->type);

                    foreach ($property->props as $item) {
                        $props[$item->name->toString()] = $types;
                    }
                }

                foreach ($node->getMethod('__construct')?->getParams() ?? [] as $param) {
                    if ($param->flags !== 0 && $param->var instanceof Variable && is_string($param->var->name)) {
                        $props[$param->var->name] = $this->typeNames($param->type);
                    }
                }

                $isAggregate = $node instanceof Class_
                    && $node->extends !== null
                    && $node->extends->toString() === AggregateRoot::class;

                $this->classStack[] = ['isAggregate' => $isAggregate, 'props' => $props];
            }

            if ($node instanceof FunctionLike) {
                $dbVars = [];
                $outboxVars = [];
                $dispatcherVars = [];

                foreach ($node->getParams() as $param) {
                    if (! $param->var instanceof Variable || ! is_string($param->var->name)) {
                        continue;
                    }

                    $types = $this->typeNames($param->type);
                    $varName = $param->var->name;

                    if (array_intersect($types, self::DB_TYPES) !== []) {
                        $dbVars[$varName] = true;
                    }

                    if (in_array(Outbox::class, $types, true)) {
                        $outboxVars[$varName] = true;
                    }

                    if (array_intersect($types, self::DISPATCHER_TYPES) !== []) {
                        $dispatcherVars[$varName] = true;
                    }
                }

                $this->fnStack[] = [
                    'releasedLists' => [],
                    'dbVars' => $dbVars,
                    'outboxVars' => $outboxVars,
                    'dispatcherVars' => $dispatcherVars,
                ];
            }

            if ($node instanceof Declare_) {
                foreach ($node->declares as $declare) {
                    if ($declare->key->toLowerString() === 'strict_types' && $declare->value instanceof Int_ && $declare->value->value === 1) {
                        $this->hasStrictTypes = true;
                    }
                }
            } elseif ($node instanceof ShellExec) {
                $this->hasShellExec = true;
            } elseif ($node instanceof String_) {
                $this->stringLiterals[] = $node->value;
            } elseif ($node instanceof Foreach_) {
                $isDirectRelease = $node->expr instanceof MethodCall
                    && $node->expr->name instanceof Identifier
                    && $node->expr->name->toString() === 'releaseEvents';
                $isReleasedVar = $node->expr instanceof Variable
                    && is_string($node->expr->name)
                    && isset($this->fnStack[array_key_last($this->fnStack)]['releasedLists'][$node->expr->name]);

                if (($isDirectRelease || $isReleasedVar) && $node->valueVar instanceof Variable && is_string($node->valueVar->name)) {
                    $this->releaseLoopVars[] = $node->valueVar->name;
                } else {
                    $this->releaseLoopVars[] = '';
                }
            } elseif ($node instanceof MethodCall && $node->name instanceof Identifier) {
                $method = $node->name->toString();
                $lower = strtolower($method);
                $this->methodCalls[] = $lower;

                if (in_array($lower, self::IMPLICIT_TXN_METHODS, true)) {
                    $this->dbTransactionCalls[] = "->{$method}()";
                } elseif (in_array($lower, self::TXN_METHODS, true) && $this->isDbReceiver($node->var)) {
                    $this->dbTransactionCalls[] = "->{$method}()";
                }

                if ($method === 'record' && count($node->args) === 1 && $node->args[0] instanceof Node\Arg) {
                    $inAggregate = $this->classStack !== [] && $this->classStack[array_key_last($this->classStack)]['isAggregate'];
                    $isAggregateRecord = $inAggregate && $node->var instanceof Variable;
                    $isOutboxRecord = $this->isTypedReceiver($node->var, [Outbox::class], 'outboxVars');

                    if (($isAggregateRecord || $isOutboxRecord) && ! $node->args[0]->value instanceof New_) {
                        $this->nonInlineEvents[] = 'record() must construct its event inline with new (EVT-01)';
                    }
                } elseif ($method === 'dispatch' && count($node->args) === 1 && $node->args[0] instanceof Node\Arg) {
                    if ($this->isTypedReceiver($node->var, self::DISPATCHER_TYPES, 'dispatcherVars')) {
                        $arg = $node->args[0]->value;
                        $isReleaseVar = $arg instanceof Variable
                            && is_string($arg->name)
                            && in_array($arg->name, $this->releaseLoopVars, true);

                        if (! $arg instanceof New_ && ! $isReleaseVar) {
                            $this->nonInlineEvents[] = 'dispatch() must construct an integration event inline with new or release recorded domain events in a foreach loop (EVT-01)';
                        }
                    }
                }
            }

            if ($node instanceof ClassLike && $node->namespacedName !== null) {
                $this->declared[] = $node->namespacedName->toString();
            }

            if ($node instanceof Use_ && $node->type === Use_::TYPE_NORMAL) {
                foreach ($node->uses as $use) {
                    $this->referenced[] = $use->name->toString();
                }
            } elseif ($node instanceof GroupUse) {
                $prefix = $node->prefix->toString();

                foreach ($node->uses as $use) {
                    if ($node->type === Use_::TYPE_NORMAL || $use->type === Use_::TYPE_NORMAL) {
                        $this->referenced[] = $prefix.'\\'.$use->name->toString();
                    }
                }
            } elseif ($node instanceof New_ && $node->class instanceof Name) {
                $resolved = $node->class->toString();
                $this->referenced[] = $resolved;
                $this->newClasses[] = $resolved;
            } elseif ($node instanceof StaticCall && $node->class instanceof Name) {
                $resolved = $node->class->toString();
                $this->referenced[] = $resolved;

                if ($node->name instanceof Identifier) {
                    $this->staticCalls[] = [$resolved, $node->name->toString()];
                }
            } elseif ($node instanceof ClassConstFetch && $node->class instanceof Name) {
                $this->referenced[] = $node->class->toString();
            } elseif ($node instanceof Instanceof_ && $node->class instanceof Name) {
                $this->referenced[] = $node->class->toString();
            } elseif ($node instanceof Catch_) {
                foreach ($node->types as $type) {
                    $this->referenced[] = $type->toString();
                }
            } elseif ($node instanceof Class_) {
                if ($node->extends !== null) {
                    $this->referenced[] = $node->extends->toString();
                }

                foreach ($node->implements as $iface) {
                    $this->referenced[] = $iface->toString();
                }
            } elseif ($node instanceof Interface_) {
                foreach ($node->extends as $iface) {
                    $this->referenced[] = $iface->toString();
                }
            } elseif ($node instanceof Node\Param && $node->type !== null) {
                $this->collectType($node->type);
            } elseif ($node instanceof Node\Stmt\Property && $node->type !== null) {
                $this->collectType($node->type);
            } elseif ($node instanceof Node\FunctionLike && $node->getReturnType() !== null) {
                $this->collectType($node->getReturnType());
            } elseif ($node instanceof Node\Attribute) {
                $this->referenced[] = $node->name->toString();
            } elseif ($node instanceof Node\Stmt\TraitUse) {
                foreach ($node->traits as $trait) {
                    $this->referenced[] = $trait->toString();
                }
            }

            return null;
        }

        public function leaveNode(Node $node): ?Node
        {
            if ($node instanceof Assign && $node->var instanceof Variable && is_string($node->var->name)) {
                $idx = array_key_last($this->fnStack);
                $var = $node->var->name;

                if (
                    $node->expr instanceof MethodCall
                    && $node->expr->name instanceof Identifier
                    && $node->expr->name->toString() === 'releaseEvents'
                ) {
                    $this->fnStack[$idx]['releasedLists'][$var] = true;
                } else {
                    unset($this->fnStack[$idx]['releasedLists'][$var]);
                }

                if ($this->isDbReceiver($node->expr)) {
                    $this->fnStack[$idx]['dbVars'][$var] = true;
                } else {
                    unset($this->fnStack[$idx]['dbVars'][$var]);
                }

                if ($this->isTypedReceiver($node->expr, [Outbox::class], 'outboxVars')) {
                    $this->fnStack[$idx]['outboxVars'][$var] = true;
                } else {
                    unset($this->fnStack[$idx]['outboxVars'][$var]);
                }

                if ($this->isTypedReceiver($node->expr, self::DISPATCHER_TYPES, 'dispatcherVars')) {
                    $this->fnStack[$idx]['dispatcherVars'][$var] = true;
                } else {
                    unset($this->fnStack[$idx]['dispatcherVars'][$var]);
                }
            }

            if ($node instanceof Foreach_) {
                array_pop($this->releaseLoopVars);
            }

            if ($node instanceof FunctionLike) {
                array_pop($this->fnStack);
            }

            if ($node instanceof ClassLike) {
                array_pop($this->classStack);
            }

            return null;
        }

        /** @return list<string> */
        private function typeNames(?Node $type): array
        {
            if ($type instanceof Name) {
                return [$type->toString()];
            }

            if ($type instanceof Node\NullableType) {
                return $this->typeNames($type->type);
            }

            if ($type instanceof Node\UnionType || $type instanceof Node\IntersectionType) {
                $names = [];

                foreach ($type->types as $inner) {
                    $names = [...$names, ...$this->typeNames($inner)];
                }

                return $names;
            }

            return [];
        }

        /** @param list<string> $targetTypes */
        private function isTypedReceiver(Node $expr, array $targetTypes, string $varBucket): bool
        {
            if ($expr instanceof Variable && is_string($expr->name)) {
                return isset($this->fnStack[array_key_last($this->fnStack)][$varBucket][$expr->name]);
            }

            if (
                $expr instanceof PropertyFetch
                && $expr->var instanceof Variable
                && $expr->var->name === 'this'
                && $expr->name instanceof Identifier
                && $this->classStack !== []
            ) {
                $propTypes = $this->classStack[array_key_last($this->classStack)]['props'][$expr->name->toString()] ?? [];

                return array_intersect($propTypes, $targetTypes) !== [];
            }

            return false;
        }

        private function isDbReceiver(Node $expr): bool
        {
            if ($this->isTypedReceiver($expr, self::DB_TYPES, 'dbVars')) {
                return true;
            }

            if (
                $expr instanceof StaticCall
                && $expr->class instanceof Name
                && in_array($expr->class->toString(), ['Illuminate\Support\Facades\DB', 'DB'], true)
                && $expr->name instanceof Identifier
                && strtolower($expr->name->toString()) === 'connection'
            ) {
                return true;
            }

            if (
                $expr instanceof FuncCall
                && $expr->name instanceof Name
                && in_array(strtolower($expr->name->toString()), ['app', 'resolve'], true)
                && isset($expr->args[0])
                && $expr->args[0] instanceof Node\Arg
                && $expr->args[0]->value instanceof String_
                && strtolower($expr->args[0]->value->value) === 'db'
            ) {
                return true;
            }

            if (
                $expr instanceof MethodCall
                && $expr->name instanceof Identifier
                && in_array(strtolower($expr->name->toString()), ['getconnection', 'getpdo', 'getreadpdo', 'connection'], true)
            ) {
                return strtolower($expr->name->toString()) !== 'connection' || $this->isDbReceiver($expr->var);
            }

            return false;
        }

        private function collectType(Node $type): void
        {
            if ($type instanceof Name) {
                $this->referenced[] = $type->toString();
            } elseif ($type instanceof Node\NullableType) {
                $this->collectType($type->type);
            } elseif ($type instanceof Node\UnionType || $type instanceof Node\IntersectionType) {
                foreach ($type->types as $inner) {
                    $this->collectType($inner);
                }
            }
        }
    };

    /*
     * ENT-06: an entrypoint takes only ->uuid and the gate methods of AUTH-10 from the
     * authenticated user. This visitor reports every other property read, method call,
     * and array access on that user. It recognizes the user in these forms only:
     *
     * - user() called on $request, on a parameter or a property of $this whose type name
     *   ends with "Request", on request(), on auth(), on the Auth facade, or on guard()
     *   of the last two;
     * - $this->user() in a class that extends a class whose name ends with "Request";
     * - a variable that holds the result of one of these calls (assigned directly,
     *   through ?? or ?:, or as a copy of such a variable), inside one function;
     * - a parameter, or a property of $this, that has the type App\Models\User.
     *
     * A call named user() on any other object is not the authenticated user: a class
     * can have its own user() method, and a package can return its own user object.
     */
    $userAccesses = [];
    $userAccessCollector = new class($userAccesses) extends NodeVisitorAbstract
    {
        private const string USER_MODEL = 'App\Models\User';

        private const array GATE_METHODS = ['can', 'cannot', 'cant', 'canany'];

        private const array AUTH_FACADES = ['Illuminate\Support\Facades\Auth', 'Auth'];

        private const array REQUEST_FACADES = ['Illuminate\Support\Facades\Request', 'Request'];

        private const array NEW_SCOPE = ['users' => [], 'requests' => ['request' => true]];

        /** @var list<array{users: array<string, true>, requests: array<string, true>}> The user and request variables of each open function. */
        private array $scopes = [self::NEW_SCOPE];

        /** @var list<array{isRequest: bool, userProperties: array<string, true>, requestProperties: array<string, true>}> One entry for each open class. */
        private array $classes = [];

        /** @param list<string> $accesses */
        public function __construct(public array &$accesses) {}

        public function enterNode(Node $node): ?Node
        {
            if ($node instanceof ClassLike) {
                $this->classes[] = $this->describeClass($node);
            }

            if ($node instanceof FunctionLike) {
                $this->scopes[] = $this->scopeOf($node);
            }

            if ($node instanceof Assign && $node->var instanceof PropertyFetch && $this->containsUser($node->var->var)) {
                $property = $node->var->name instanceof Identifier ? $node->var->name->toString() : '{dynamic}';
                $this->accesses[] = "->{$property} = ...";
            }

            if ($this->isAuthIdCall($node)) {
                $this->accesses[] = '->id()';
            }

            if (($node instanceof MethodCall || $node instanceof NullsafeMethodCall) && $this->containsUser($node->var)) {
                $method = $node->name instanceof Identifier ? $node->name->toString() : '{dynamic}';

                if (! in_array(strtolower($method), self::GATE_METHODS, true)) {
                    $this->accesses[] = "->{$method}()";
                }
            } elseif (($node instanceof PropertyFetch || $node instanceof NullsafePropertyFetch) && $this->containsUser($node->var)) {
                $property = $node->name instanceof Identifier ? $node->name->toString() : '{dynamic}';

                if ($property !== 'uuid') {
                    $this->accesses[] = "->{$property}";
                }
            } elseif ($node instanceof ArrayDimFetch && $this->containsUser($node->var)) {
                $this->accesses[] = '[...]';
            }

            return null;
        }

        public function leaveNode(Node $node): ?Node
        {
            // Update variable taint on leaveNode so self-reassignment ($user = $user->email)
            // checks the right-hand side while $user is still marked as holding User (ENT-06).
            if ($node instanceof Assign && $node->var instanceof Variable && is_string($node->var->name)) {
                if ($this->containsUser($node->expr)) {
                    $this->scopes[array_key_last($this->scopes)]['users'][$node->var->name] = true;
                } else {
                    unset($this->scopes[array_key_last($this->scopes)]['users'][$node->var->name]);
                }
            }

            if ($node instanceof FunctionLike) {
                array_pop($this->scopes);
            }

            if ($node instanceof ClassLike) {
                array_pop($this->classes);
            }

            return null;
        }

        /**
         * @return array{isRequest: bool, userProperties: array<string, true>, requestProperties: array<string, true>}
         */
        private function describeClass(ClassLike $class): array
        {
            /** @var list<array{string, ?Node}> $typed The name and the type of each property. */
            $typed = [];

            foreach ($class->getProperties() as $property) {
                foreach ($property->props as $item) {
                    $typed[] = [$item->name->toString(), $property->type];
                }
            }

            // A constructor parameter with a visibility is also a property.
            foreach ($class->getMethod('__construct')?->getParams() ?? [] as $parameter) {
                if ($parameter->flags !== 0 && $parameter->var instanceof Variable && is_string($parameter->var->name)) {
                    $typed[] = [$parameter->var->name, $parameter->type];
                }
            }

            $userProperties = [];
            $requestProperties = [];

            foreach ($typed as [$name, $type]) {
                if ($this->isUserType($type)) {
                    $userProperties[$name] = true;
                } elseif ($this->isRequestType($type)) {
                    $requestProperties[$name] = true;
                }
            }

            return [
                'isRequest' => $class instanceof Class_ && $class->extends !== null && str_ends_with($class->extends->getLast(), 'Request'),
                'userProperties' => $userProperties,
                'requestProperties' => $requestProperties,
            ];
        }

        /**
         * @return array{users: array<string, true>, requests: array<string, true>}
         */
        private function scopeOf(FunctionLike $function): array
        {
            // A closure and an arrow function can read the variables of the function that holds them.
            $inherits = $function instanceof ClosureExpr || $function instanceof ArrowFunction;
            $scope = $inherits ? $this->scopes[array_key_last($this->scopes)] : self::NEW_SCOPE;

            foreach ($function->getParams() as $parameter) {
                if (! $parameter->var instanceof Variable || ! is_string($parameter->var->name)) {
                    continue;
                }

                $name = $parameter->var->name;
                unset($scope['users'][$name]);

                if ($name !== 'request') {
                    unset($scope['requests'][$name]);
                }

                if ($this->isUserType($parameter->type)) {
                    $scope['users'][$name] = true;
                } elseif ($this->isRequestType($parameter->type)) {
                    $scope['requests'][$name] = true;
                }
            }

            return $scope;
        }

        private function isUserType(?Node $type): bool
        {
            if ($type instanceof Node\NullableType) {
                return $this->isUserType($type->type);
            }

            if ($type instanceof Node\UnionType || $type instanceof Node\IntersectionType) {
                foreach ($type->types as $inner) {
                    if ($this->isUserType($inner)) {
                        return true;
                    }
                }

                return false;
            }

            return $type instanceof Name && $type->toString() === self::USER_MODEL;
        }

        private function isRequestType(?Node $type): bool
        {
            if ($type instanceof Node\NullableType) {
                return $this->isRequestType($type->type);
            }

            if ($type instanceof Node\UnionType || $type instanceof Node\IntersectionType) {
                foreach ($type->types as $inner) {
                    if ($this->isRequestType($inner)) {
                        return true;
                    }
                }

                return false;
            }

            return $type instanceof Name && str_ends_with($type->getLast(), 'Request');
        }

        /** Tells whether the expression is $this->{name} and the open class lists the name under the key. */
        private function isOwnProperty(Node $expression, string $key): bool
        {
            return ($expression instanceof PropertyFetch || $expression instanceof NullsafePropertyFetch)
                && $expression->var instanceof Variable
                && $expression->var->name === 'this'
                && $expression->name instanceof Identifier
                && $this->classes !== []
                && isset($this->classes[array_key_last($this->classes)][$key][$expression->name->toString()]);
        }

        /** Tells whether an expression can evaluate to the authenticated user (including ??, ?:, and full ternaries). */
        private function containsUser(Node $expression): bool
        {
            if ($expression instanceof Coalesce) {
                return $this->containsUser($expression->left) || $this->containsUser($expression->right);
            }

            if ($expression instanceof Ternary) {
                return $expression->if === null
                    ? ($this->containsUser($expression->cond) || $this->containsUser($expression->else))
                    : ($this->containsUser($expression->if) || $this->containsUser($expression->else));
            }

            return $this->isUser($expression);
        }

        private function isAuthIdCall(Node $expression): bool
        {
            $isCall = $expression instanceof MethodCall || $expression instanceof NullsafeMethodCall || $expression instanceof StaticCall;

            if (! $isCall || ! $expression->name instanceof Identifier || strtolower($expression->name->toString()) !== 'id') {
                return false;
            }

            if ($expression instanceof StaticCall) {
                return $this->isAuthFacade($expression->class);
            }

            $receiver = $expression->var;

            if ($this->isHelper($receiver, ['auth'])) {
                return true;
            }

            $isGuardCall = ($receiver instanceof MethodCall || $receiver instanceof NullsafeMethodCall || $receiver instanceof StaticCall)
                && $receiver->name instanceof Identifier
                && strtolower($receiver->name->toString()) === 'guard';

            if (! $isGuardCall) {
                return false;
            }

            return $receiver instanceof StaticCall
                ? $this->isAuthFacade($receiver->class)
                : $this->isHelper($receiver->var, ['auth']);
        }

        private function isUser(Node $expression): bool
        {
            if ($this->isUserCall($expression)) {
                return true;
            }

            if ($expression instanceof Variable && is_string($expression->name)) {
                return isset($this->scopes[array_key_last($this->scopes)]['users'][$expression->name]);
            }

            return $this->isOwnProperty($expression, 'userProperties');
        }

        private function isUserCall(Node $expression): bool
        {
            $isCall = $expression instanceof MethodCall || $expression instanceof NullsafeMethodCall || $expression instanceof StaticCall;

            if (! $isCall || ! $expression->name instanceof Identifier || strtolower($expression->name->toString()) !== 'user') {
                return false;
            }

            if ($expression instanceof StaticCall) {
                return $this->isAuthFacade($expression->class) || $this->isRequestFacade($expression->class);
            }

            $receiver = $expression->var;

            if ($receiver instanceof Variable && is_string($receiver->name)) {
                return $receiver->name === 'this'
                    ? $this->classes !== [] && $this->classes[array_key_last($this->classes)]['isRequest']
                    : isset($this->scopes[array_key_last($this->scopes)]['requests'][$receiver->name]);
            }

            if ($this->isHelper($receiver, ['request', 'auth']) || $this->isOwnProperty($receiver, 'requestProperties')) {
                return true;
            }

            // auth()->guard('web')->user() and Auth::guard('web')->user()
            $isGuardCall = ($receiver instanceof MethodCall || $receiver instanceof NullsafeMethodCall || $receiver instanceof StaticCall)
                && $receiver->name instanceof Identifier
                && strtolower($receiver->name->toString()) === 'guard';

            if (! $isGuardCall) {
                return false;
            }

            return $receiver instanceof StaticCall
                ? $this->isAuthFacade($receiver->class)
                : $this->isHelper($receiver->var, ['auth']);
        }

        /** @param list<string> $names */
        private function isHelper(Node $expression, array $names): bool
        {
            return $expression instanceof FuncCall
                && $expression->name instanceof Name
                && in_array(strtolower($expression->name->getLast()), $names, true);
        }

        private function isAuthFacade(Node $class): bool
        {
            return $class instanceof Name && in_array($class->toString(), self::AUTH_FACADES, true);
        }

        private function isRequestFacade(Node $class): bool
        {
            return $class instanceof Name && in_array($class->toString(), self::REQUEST_FACADES, true);
        }
    };

    $collectTraverser = new NodeTraverser;
    $collectTraverser->addVisitor($collector);
    $collectTraverser->addVisitor($userAccessCollector);
    $collectTraverser->traverse($resolvedAst);

    $rootNames = array_values(array_unique(array_filter($rootNames, static fn (string $name): bool => ! $definedByPhp($name))));
    $referenced = array_values(array_unique(array_diff($referenced, $declared)));
    $newClasses = array_values(array_unique($newClasses));

    return [
        'rootNames' => $rootNames,
        'referencedClasses' => $referenced,
        'staticCalls' => $staticCalls,
        'methodCalls' => array_values(array_unique($methodCalls)),
        'stringLiterals' => $stringLiterals,
        'newClasses' => $newClasses,
        'userAccesses' => array_values(array_unique($userAccesses)),
        'declared' => $declared,
        'hasStrictTypes' => $hasStrictTypes,
        'hasShellExec' => $hasShellExec,
        'nonInlineEvents' => array_values(array_unique($nonInlineEvents)),
        'dbTransactionCalls' => array_values(array_unique($dbTransactionCalls)),
    ];
};

/**
 * Returns every type that the constructor of a class is certain to receive.
 * A named type that does not permit null, and each member of an intersection
 * type, is certain. A nullable type and a union type are not certain.
 *
 * @return list<string>
 */
$guaranteedInjectedTypes = static function (ReflectionClass $class): array {
    $guaranteed = [];

    foreach ($class->getConstructor()?->getParameters() ?? [] as $parameter) {
        $type = $parameter->getType();

        if ($type instanceof ReflectionNamedType && ! $type->isBuiltin() && ! $type->allowsNull()) {
            $guaranteed[] = $type->getName();
        } elseif ($type instanceof ReflectionIntersectionType) {
            foreach ($type->getTypes() as $member) {
                if ($member instanceof ReflectionNamedType && ! $member->isBuiltin()) {
                    $guaranteed[] = $member->getName();
                }
            }
        }
    }

    return $guaranteed;
};

/** @return list<string> Every non-builtin type appearing anywhere in a reflection type (including PHP 8.2+ DNF types). */
$extractNamedTypes = static function (?ReflectionType $type) use (&$extractNamedTypes): array {
    if ($type instanceof ReflectionNamedType) {
        return $type->isBuiltin() ? [] : [$type->getName()];
    }

    if ($type instanceof ReflectionIntersectionType || $type instanceof ReflectionUnionType) {
        $types = [];

        foreach ($type->getTypes() as $member) {
            $types = [...$types, ...$extractNamedTypes($member)];
        }

        return $types;
    }

    return [];
};

/** @return list<string> Every non-builtin type appearing anywhere in constructor parameters (including union and DNF branches). */
$allInjectedTypes = static function (ReflectionClass $class) use ($extractNamedTypes): array {
    $types = [];

    foreach ($class->getConstructor()?->getParameters() ?? [] as $parameter) {
        $types = [...$types, ...$extractNamedTypes($parameter->getType())];
    }

    return array_values(array_unique($types));
};

$contexts = array_values(array_unique([
    ...$directories($appPath.'/Domain/*'),
    ...$directories($appPath.'/Application/*'),
]));
$contexts = array_values(array_diff($contexts, ['Shared']));
$contexts = array_values(array_filter(
    $contexts,
    static function (string $context) use ($appPath, $isLegacy): bool {
        $domainExists = is_dir("{$appPath}/Domain/{$context}");
        $applicationExists = is_dir("{$appPath}/Application/{$context}");

        return ($domainExists && ! $isLegacy("app/Domain/{$context}"))
            || ($applicationExists && ! $isLegacy("app/Application/{$context}"));
    },
));
sort($contexts);

$in = static fn (string $layer, string $suffix = ''): array => array_map(
    static fn (string $context): string => "App\\{$layer}\\{$context}{$suffix}",
    $contexts,
);

/**
 * States why a route file or a view must not reference a class (IMP-08), or returns null when it
 * may. From the Domain of a context, both may reference only Enums and Exceptions (ENT-03).
 */
$entrypointViolation = static function (string $class): ?string {
    if ($class === 'Illuminate\Support\Facades\DB' || str_starts_with($class, 'Illuminate\Database\\')) {
        return 'the database';
    }

    if (str_starts_with($class, 'App\Infrastructure\\')) {
        return 'an Infrastructure class';
    }

    if (str_starts_with($class, 'App\Models\\') && $class !== 'App\Models\User') {
        return 'a model other than App\Models\User';
    }

    if (preg_match('/^App\\\\Application\\\\[^\\\\]+\\\\(Published\\\\)?Contracts\\\\/', $class) === 1) {
        return 'a port';
    }

    if (str_starts_with($class, 'App\Domain\\') && ! str_starts_with($class, 'App\Domain\Shared\\')) {
        if (! in_array(explode('\\', $class)[3] ?? '', ['Enums', 'Exceptions'], true)) {
            return 'a Domain class that ENT-03 does not permit';
        }
    }

    return null;
};

$carbon = ['Carbon\CarbonImmutable', 'Carbon\WeekDay'];
$psr = ['Psr\Clock\ClockInterface', 'Psr\EventDispatcher\EventDispatcherInterface', 'Psr\Log\LoggerInterface'];

test('at least one bounded context exists')
    ->skip($contexts === [], 'No bounded context exists yet. The context rules start when app/Domain/{Context} or app/Application/{Context} exists.')
    ->expect($contexts)->not->toBeEmpty();

test('every path in architecture-legacy.php still exists', function () use ($rootPath, $legacyPaths): void {
    $stale = array_values(array_filter(
        $legacyPaths,
        static fn (string $path): bool => ! file_exists($rootPath.'/'.ltrim($path, '/')),
    ));

    expect($stale)->toBe([]);
})->skip($legacyPaths === [], 'No architecture-legacy.php entries exist.');

test('every file in architecture-legacy.php exempts only itself', function () use ($legacyNames, $classesIn): void {
    $offenders = [];

    foreach ($legacyNames as $name) {
        if (str_ends_with($name, '\\')) {
            continue;
        }

        foreach ($classesIn('') as $class) {
            if (str_starts_with($class, $name)) {
                $offenders[] = "The entry for {$name} also exempts {$class}, because Pest matches a class name by its prefix. List the directory, or rename one of the two classes.";
            }
        }
    }

    expect($offenders)->toBe([]);
})->skip($legacyNames === [], 'No architecture-legacy.php entry under app/ exists.');

test('app/ contains only documented top-level directories (TEST-08)', function () use ($appPath, $directories, $isLegacy): void {
    $permitted = [
        'Actions', 'Application', 'Console', 'Domain', 'Events', 'Http',
        'Infrastructure', 'Jobs', 'Listeners', 'Livewire', 'Mail', 'Models',
        'Notifications', 'Policies', 'Providers', 'Rules', 'View',
    ];

    $unknown = array_values(array_filter(
        array_diff($directories($appPath.'/*'), $permitted),
        static fn (string $dir): bool => ! $isLegacy('app/'.$dir),
    ));

    expect($unknown)->toBe([]);
});

test('core layer directories contain only documented subdirectories and no stray files (DIR-03)', function () use ($appPath, $directories, $files, $contexts, $isLegacy): void {
    $offenders = [];

    $checkDirs = static function (string $relativeParent, array $allowedDirs, array $allowedFiles = []) use ($appPath, $directories, $files, $isLegacy, &$offenders): void {
        if (! is_dir("{$appPath}/{$relativeParent}")) {
            return;
        }

        foreach (array_diff($directories("{$appPath}/{$relativeParent}/*"), $allowedDirs) as $dir) {
            if (! $isLegacy("app/{$relativeParent}/{$dir}")) {
                $offenders[] = "app/{$relativeParent}/{$dir}";
            }
        }

        foreach (array_diff($files("{$appPath}/{$relativeParent}/*.php"), $allowedFiles) as $fileName) {
            if (! $isLegacy("app/{$relativeParent}/{$fileName}.php")) {
                $offenders[] = "app/{$relativeParent}/{$fileName}.php";
            }
        }
    };

    $checkDirs('Domain', ['Shared', ...$contexts]);
    $checkDirs('Domain/Shared', ['Enums', 'Exceptions', 'ValueObjects'], ['AggregateRoot']);
    $checkDirs('Application', ['Shared', ...$contexts]);
    $checkDirs('Application/Shared', ['Attributes', 'Contracts', 'DTOs', 'Exceptions', 'Flows']);
    $checkDirs('Infrastructure', ['Shared', ...$contexts]);

    foreach ($contexts as $context) {
        $checkDirs("Domain/{$context}", ['Entities', 'Enums', 'Events', 'Exceptions', 'Repositories', 'Services', 'ValueObjects']);
        $checkDirs("Application/{$context}", ['Contracts', 'DTOs', 'Exceptions', 'Flows', 'Published', 'UseCases']);
        $checkDirs("Application/{$context}/Published", ['Contracts', 'DTOs', 'Events']);
    }

    expect($offenders)->toBe([]);
});

test('Contracts directories hold interfaces only and Flows hold no services or ports (DIR-03, AUTH-03)', function () use ($appPath, $contexts, $classesIn, $phpFilesIn, $inspectFile): void {
    $offenders = [];
    $contractDirs = ['Application/Shared/Contracts'];

    foreach ($contexts as $context) {
        $contractDirs[] = "Application/{$context}/Contracts";
        $contractDirs[] = "Application/{$context}/Published/Contracts";
    }

    foreach ($contractDirs as $dir) {
        foreach ($classesIn($dir) as $name) {
            $class = new ReflectionClass($name);

            if (! $class->isInterface()) {
                $offenders[] = "{$name} must be an interface";
            }
        }
    }

    foreach (['Application/Shared/Flows', ...array_map(static fn (string $c): string => "Application/{$c}/Flows", $contexts)] as $flowDir) {
        foreach ($phpFilesIn($flowDir) as $path) {
            $info = $inspectFile($appPath.'/'.$path);

            foreach ($info['referencedClasses'] as $ref) {
                if (
                    preg_match('/^App\\\\(Application\\\\[^\\\\]+\\\\(Contracts|Published\\\\Contracts)|Domain\\\\[^\\\\]+\\\\Repositories|Infrastructure)\\\\/', $ref) === 1
                    || str_starts_with($ref, 'Illuminate\Database\\')
                ) {
                    $offenders[] = "app/{$path} references {$ref} (Flows hold metadata only)";
                }
            }
        }
    }

    foreach ($contexts as $context) {
        foreach ($classesIn("Application/{$context}/Flows") as $name) {
            $class = new ReflectionClass($name);

            if ($class->isEnum() || $class->isInterface() || $class->isTrait()) {
                continue;
            }

            $publicMethods = array_filter(
                $class->getMethods(ReflectionMethod::IS_PUBLIC),
                static fn (ReflectionMethod $method): bool => ! $method->isConstructor(),
            );

            if ($publicMethods !== []) {
                $offenders[] = "{$name} must not declare public behavior methods in Flows/";
            }
        }
    }

    expect($offenders)->toBe([]);
});

test('every PHP file under app/ declares strict_types=1 (DOM-16)', function () use ($appPath, $phpFilesIn, $inspectFile): void {
    $offenders = [];

    foreach ($phpFilesIn('') as $path) {
        if (! $inspectFile($appPath.'/'.$path)['hasStrictTypes']) {
            $offenders[] = "app/{$path} is missing declare(strict_types=1);";
        }
    }

    expect($offenders)->toBe([]);
});

/*
 * 1. Allowlists for Domain and Application.
 *
 * toOnlyUse() ignores what PHP itself defines. It reports every other class
 * and every other function that exists, so it also forbids Laravel helper
 * functions, facades, and every vendor package. Root aliases (such as \DB or
 * comma-separated `use DB, Str;`) and static `Thing::dispatch()` calls are
 * caught by the PHP-Parser inspection test below.
 */

test('Domain and Application use no root alias such as \DB and never call ::dispatch() (DOM-01, APP-01, EVT-03)', function () use ($appPath, $phpFilesIn, $inspectFile): void {
    $offenders = [];
    $dispatchMethods = ['dispatch', 'dispatchsync', 'dispatchif', 'dispatchunless', 'dispatchafterresponse'];

    foreach ([...$phpFilesIn('Domain'), ...$phpFilesIn('Application')] as $path) {
        $info = $inspectFile($appPath.'/'.$path);

        foreach ($info['rootNames'] as $name) {
            $offenders[] = "app/{$path} uses \\{$name}";
        }

        if ($info['hasShellExec']) {
            $offenders[] = "app/{$path} uses backtick shell execution";
        }

        foreach ($info['staticCalls'] as [$class, $method]) {
            if (in_array(strtolower($method), $dispatchMethods, true)) {
                $offenders[] = "app/{$path} calls {$class}::{$method}()";
            }
        }
    }

    expect($offenders)->toBe([]);
});

arch('Domain\Shared uses only itself and CarbonImmutable (IMP-02, TIME-01)')
    ->skip(! is_dir($appPath.'/Domain/Shared'), 'app/Domain/Shared does not exist.')
    ->expect('App\Domain\Shared')
    ->toOnlyUse(['App\Domain\Shared', ...$carbon])
    ->ignoring($legacyIn('App\Domain\Shared'));

arch('Application\Shared uses only itself, Domain\Shared, CarbonImmutable, and the PSR interfaces (IMP-04)')
    ->skip(! is_dir($appPath.'/Application/Shared'), 'app/Application/Shared does not exist.')
    ->expect('App\Application\Shared')
    ->toOnlyUse(['App\Application\Shared', 'App\Domain\Shared', ...$carbon, ...$psr])
    ->ignoring($legacyIn('App\Application\Shared'));

foreach ($contexts as $context) {
    arch("Domain\\{$context} uses only its own context, Domain\\Shared, and CarbonImmutable (DOM-01, IMP-01, TIME-01, CTX-02)")
        ->skip(! is_dir("{$appPath}/Domain/{$context}"), "app/Domain/{$context} does not exist.")
        ->expect("App\\Domain\\{$context}")
        ->toOnlyUse(["App\\Domain\\{$context}", 'App\Domain\Shared', ...$carbon])
        ->ignoring($legacyIn("App\\Domain\\{$context}"));

    arch("Application\\{$context} uses only its own context, the Shared namespaces, CarbonImmutable, and the PSR interfaces (APP-01, IMP-03, CTX-02)")
        ->skip(! is_dir("{$appPath}/Application/{$context}"), "app/Application/{$context} does not exist.")
        ->expect("App\\Application\\{$context}")
        ->toOnlyUse([
            "App\\Application\\{$context}",
            'App\Application\Shared',
            "App\\Domain\\{$context}",
            'App\Domain\Shared',
            ...$carbon,
            ...$psr,
        ])
        ->ignoring($legacyIn("App\\Application\\{$context}"));
    arch("Application\\{$context}\\Published uses only itself, Domain\\Shared, CarbonImmutable, IntegrationEvent, and pagination DTOs (PUB-04)")
        ->skip(! is_dir("{$appPath}/Application/{$context}/Published"), "app/Application/{$context}/Published does not exist.")
        ->expect("App\\Application\\{$context}\\Published")
        ->toOnlyUse([
            "App\\Application\\{$context}\\Published",
            'App\Application\Shared\Contracts\IntegrationEvent',
            'App\Application\Shared\DTOs\PageRequest',
            'App\Application\Shared\DTOs\PageResult',
            'App\Domain\Shared',
            ...$carbon,
        ])
        ->ignoring($legacyIn("App\\Application\\{$context}\\Published"));

    arch("Infrastructure\\Shared imports nothing from {$context} (IMP-05)")
        ->skip(! is_dir($appPath.'/Infrastructure/Shared'), 'app/Infrastructure/Shared does not exist.')
        ->expect('App\Infrastructure\Shared')
        ->not->toUse([
            "App\\Domain\\{$context}",
            "App\\Application\\{$context}",
            "App\\Infrastructure\\{$context}",
            "App\\Models\\{$context}",
        ])
        ->ignoring($legacyIn('App\Infrastructure\Shared'));
}

/*
 * 2. Infrastructure, listeners, jobs, and context-scoped outer directories do not reach into another context.
 */

foreach ($contexts as $context) {
    $others = array_values(array_diff($contexts, [$context]));

    foreach ($others as $other) {
        arch("Infrastructure\\{$context} imports no Domain class and no model of {$other}")
            ->skip(! is_dir("{$appPath}/Infrastructure/{$context}"), "app/Infrastructure/{$context} does not exist.")
            ->expect("App\\Infrastructure\\{$context}")
            ->not->toUse(["App\\Domain\\{$other}", "App\\Models\\{$other}"])
            ->ignoring($legacyIn("App\\Infrastructure\\{$context}"));

        arch("Infrastructure\\{$context} imports no Infrastructure class of {$other}")
            ->skip(! is_dir("{$appPath}/Infrastructure/{$context}"), "app/Infrastructure/{$context} does not exist.")
            ->expect("App\\Infrastructure\\{$context}")
            ->not->toUse("App\\Infrastructure\\{$other}")
            ->ignoring($legacyIn("App\\Infrastructure\\{$context}"));

        arch("Infrastructure\\{$context} imports from Application\\{$other} only its Published Language")
            ->skip(! is_dir("{$appPath}/Infrastructure/{$context}"), "app/Infrastructure/{$context} does not exist.")
            ->expect("App\\Infrastructure\\{$context}")
            ->not->toUse("App\\Application\\{$other}")
            ->ignoring(["App\\Application\\{$other}\\Published", ...$legacyIn("App\\Infrastructure\\{$context}")]);

        arch("Listeners\\{$context} imports from {$other} only its integration events (IMP-06)")
            ->skip(! is_dir("{$appPath}/Listeners/{$context}"), "app/Listeners/{$context} does not exist.")
            ->expect("App\\Listeners\\{$context}")
            ->not->toUse(["App\\Domain\\{$other}", "App\\Application\\{$other}"])
            ->ignoring(["App\\Application\\{$other}\\Published\\Events", ...$legacyIn("App\\Listeners\\{$context}")]);

        arch("Jobs\\{$context} imports nothing from {$other} (IMP-07)")
            ->skip(! is_dir("{$appPath}/Jobs/{$context}"), "app/Jobs/{$context} does not exist.")
            ->expect("App\\Jobs\\{$context}")
            ->not->toUse(["App\\Domain\\{$other}", "App\\Application\\{$other}"])
            ->ignoring($legacyIn("App\\Jobs\\{$context}"));

        foreach (['Http\Controllers', 'Http\Requests', 'Mail', 'Notifications'] as $outerDir) {
            $fsPath = $appPath.'/'.str_replace('\\', '/', $outerDir).'/'.$context;

            arch("{$outerDir}\\{$context} imports nothing from {$other}")
                ->skip(! is_dir($fsPath), "app/".str_replace('\\', '/', $outerDir)."/{$context} does not exist.")
                ->expect("App\\{$outerDir}\\{$context}")
                ->not->toUse(["App\\Domain\\{$other}", "App\\Application\\{$other}", "App\\Models\\{$other}"])
                ->ignoring($legacyIn("App\\{$outerDir}\\{$context}"));
        }
    }

    arch("the Published Language of {$context} is imported only by its own context, Integrations adapters, listeners, and providers (PUB-01, CTX-01)")
        ->skip(! is_dir("{$appPath}/Application/{$context}/Published"), "app/Application/{$context}/Published does not exist.")
        ->expect("App\\Application\\{$context}\\Published")
        ->toOnlyBeUsedIn([
            "App\\Application\\{$context}",
            "App\\Infrastructure\\{$context}",
            ...array_map(static fn (string $other): string => "App\\Infrastructure\\{$other}\\Integrations", $others),
            'App\Listeners',
            'App\Providers',
            'Tests',
            ...$legacyNames,
        ]);

    arch("listeners import no Open Host Service type of {$context}")
        ->skip(! is_dir($appPath.'/Listeners'), 'app/Listeners does not exist.')
        ->expect('App\Listeners')
        ->not->toUse(["App\\Application\\{$context}\\Published\\Contracts", "App\\Application\\{$context}\\Published\\DTOs"])
        ->ignoring($legacyIn('App\Listeners'));
}

/*
 * 3. Entrypoints (and app/Rules) reach no database, no adapter, no port, no context model,
 *    and from Domain only what ENT-03 (or ENT-07 for Rules) permits. app/View holds class
 *    components and view composers; it obeys the same rules as app/Http. Route files and
 *    views obey the same list (IMP-08). Every one of these files takes only ->uuid and the
 *    gate methods from the authenticated user (ENT-06).
 */

foreach (['Http', 'Livewire', 'View', 'Console', 'Jobs', 'Listeners', 'Policies', 'Events', 'Mail', 'Notifications'] as $entrypoint) {
    $missing = ! is_dir("{$appPath}/{$entrypoint}");
    $reason = "app/{$entrypoint} does not exist.";

    arch("{$entrypoint} reaches no database and no Infrastructure class (IMP-08)")
        ->skip($missing, $reason)
        ->expect("App\\{$entrypoint}")
        ->not->toUse(['Illuminate\Database', 'Illuminate\Support\Facades\DB', 'App\Infrastructure'])
        ->ignoring($legacyIn("App\\{$entrypoint}"));

    arch("{$entrypoint} imports no port (ENT-02, IMP-08)")
        ->skip($missing || $contexts === [], $reason)
        ->expect("App\\{$entrypoint}")
        ->not->toUse([
            'App\Application\Shared\Contracts',
            ...$in('Application', '\Contracts'),
            ...$in('Application', '\Published\Contracts'),
            ...$in('Domain', '\Repositories'),
        ])
        ->ignoring($legacyIn("App\\{$entrypoint}"));

    arch("{$entrypoint} imports no context model (ENT-02, IMP-08)")
        ->skip($missing || $contexts === [], $reason)
        ->expect("App\\{$entrypoint}")
        ->not->toUse($in('Models'))
        ->ignoring($legacyIn("App\\{$entrypoint}"));

    arch("{$entrypoint} imports no entity, value object, or domain service (ENT-03, IMP-08)")
        ->skip($missing || $contexts === [], $reason)
        ->expect("App\\{$entrypoint}")
        ->not->toUse([
            ...$in('Domain', '\Entities'),
            ...$in('Domain', '\ValueObjects'),
            ...$in('Domain', '\Services'),
        ])
        ->ignoring($legacyIn("App\\{$entrypoint}"));

    if ($entrypoint !== 'Listeners') {
        arch("{$entrypoint} imports no domain event (ENT-03, IMP-08)")
            ->skip($missing || $contexts === [], $reason)
            ->expect("App\\{$entrypoint}")
            ->not->toUse($in('Domain', '\Events'))
            ->ignoring($legacyIn("App\\{$entrypoint}"));
    }
}

arch('Rules reaches no database, Infrastructure, context model, port, entity, service, or event (IMP-08)')
    ->skip(! is_dir($appPath.'/Rules') || $contexts === [], 'app/Rules does not exist.')
    ->expect('App\Rules')
    ->not->toUse([
        'Illuminate\Database',
        'Illuminate\Support\Facades\DB',
        'App\Infrastructure',
        'App\Application\Shared\Contracts',
        ...$in('Models'),
        ...$in('Application', '\Contracts'),
        ...$in('Application', '\Published\Contracts'),
        ...$in('Domain', '\Repositories'),
        ...$in('Domain', '\Entities'),
        ...$in('Domain', '\Services'),
        ...$in('Domain', '\Events'),
    ])
    ->ignoring($legacyIn('App\Rules'));

test('Mail and Notifications classes live in a context directory (IMP-08)', function () use ($appPath, $directories, $files, $contexts, $isLegacy): void {
    foreach (['Mail', 'Notifications'] as $deliveryDir) {
        if (! is_dir("{$appPath}/{$deliveryDir}")) {
            continue;
        }

        $rootFiles = array_values(array_filter(
            $files("{$appPath}/{$deliveryDir}/*.php"),
            static fn (string $name): bool => ! $isLegacy("app/{$deliveryDir}/{$name}.php"),
        ));
        $extraDirs = array_values(array_filter(
            array_diff($directories("{$appPath}/{$deliveryDir}/*"), $contexts),
            static fn (string $dir): bool => ! $isLegacy("app/{$deliveryDir}/{$dir}"),
        ));

        expect($rootFiles)->toBe([])
            ->and($extraDirs)->toBe([]);
    }
})->skip(! is_dir($appPath.'/Mail') && ! is_dir($appPath.'/Notifications'), 'app/Mail and app/Notifications do not exist.');

test('entrypoints do not use the root alias \DB', function () use ($appPath, $phpFilesIn, $inspectFile): void {
    $offenders = [];

    foreach (['Http', 'Livewire', 'View', 'Console', 'Jobs', 'Listeners', 'Rules', 'Policies', 'Events', 'Mail', 'Notifications'] as $entrypoint) {
        foreach ($phpFilesIn($entrypoint) as $path) {
            $info = $inspectFile($appPath.'/'.$path);

            if (in_array('db', array_map(strtolower(...), $info['rootNames']), true)) {
                $offenders[] = "app/{$path} uses \\DB";
            }
        }
    }

    expect($offenders)->toBe([]);
});

test('entrypoints enforce the ENT-03 Domain allowlist and never query App\Models\User (ENT-06)', function () use ($appPath, $phpFilesIn, $inspectFile): void {
    $offenders = [];

    foreach (['Http', 'Livewire', 'View', 'Console', 'Jobs', 'Listeners', 'Rules', 'Policies', 'Events', 'Mail', 'Notifications'] as $entrypoint) {
        foreach ($phpFilesIn($entrypoint) as $path) {
            $info = $inspectFile($appPath.'/'.$path);

            foreach ($info['staticCalls'] as [$class, $method]) {
                if ($class === 'App\Models\User') {
                    $offenders[] = "app/{$path} calls App\\Models\\User::{$method}()";
                }
            }

            foreach ($info['userAccesses'] as $access) {
                $offenders[] = "app/{$path} takes {$access} from the authenticated user (only ->uuid and the gate methods are permitted)";
            }

            foreach ($info['referencedClasses'] as $ref) {
                if (! str_starts_with($ref, 'App\Domain\\') || str_starts_with($ref, 'App\Domain\Shared\\')) {
                    continue;
                }

                $parts = explode('\\', $ref);
                $context = $parts[2] ?? '';
                $category = $parts[3] ?? '';

                $allowed = in_array($category, ['Enums', 'Exceptions'], true)
                    || ($entrypoint === 'Rules' && $category === 'ValueObjects')
                    || ($entrypoint === 'Listeners' && $category === 'Events' && str_starts_with($path, "Listeners/{$context}/"));

                if (! $allowed) {
                    $offenders[] = "app/{$path} imports disallowed Domain class {$ref}";
                }
            }
        }
    }

    expect($offenders)->toBe([]);
});

test('app/View calls only read use cases (ENT-14)', function () use ($appPath, $phpFilesIn, $inspectFile): void {
    $offenders = [];

    foreach ($phpFilesIn('View') as $path) {
        $info = $inspectFile($appPath.'/'.$path);

        foreach ($info['referencedClasses'] as $ref) {
            if (preg_match('/^App\\\\Application\\\\[^\\\\]+\\\\UseCases\\\\([^\\\\]+)$/', $ref, $match) === 1) {
                if (preg_match('/^(Show|List|Search|Find|Count|Check)(?![a-z])/', $match[1]) !== 1) {
                    $offenders[] = "app/{$path} references non-read use case {$ref}";
                }
            }
        }
    }

    expect($offenders)->toBe([]);
})->skip(! is_dir($appPath.'/View'), 'app/View does not exist.');

test('only DatabaseTransactionBoundary opens, commits, or rolls back a database transaction (TXN-01)', function () use ($appPath, $phpFilesIn, $inspectFile): void {
    $offenders = [];
    $txnMethods = ['transaction', 'begintransaction', 'commit', 'rollback'];
    $boundaryPaths = [];

    foreach ($phpFilesIn('') as $path) {
        $info = $inspectFile($appPath.'/'.$path);
        $class = 'App\\'.str_replace('/', '\\', substr($path, 0, -4));

        if (
            in_array($class, $info['declared'], true)
            && class_exists($class)
            && ! (new ReflectionClass($class))->isInterface()
            && is_a($class, TransactionBoundary::class, true)
        ) {
            if (! str_starts_with($path, 'Infrastructure/Shared/')) {
                $offenders[] = "app/{$path} implements TransactionBoundary outside app/Infrastructure/Shared/";
            } else {
                $boundaryPaths[$path] = true;
            }
        }
    }

    if (count($boundaryPaths) > 1) {
        $offenders[] = 'Multiple TransactionBoundary adapters exist: '.implode(', ', array_keys($boundaryPaths));
    }

    foreach ($phpFilesIn('') as $path) {
        if (isset($boundaryPaths[$path]) || str_starts_with($path, 'Domain/') || str_starts_with($path, 'Application/')) {
            continue;
        }

        $info = $inspectFile($appPath.'/'.$path);

        foreach ($info['staticCalls'] as [$class, $method]) {
            if (in_array($class, ['Illuminate\Support\Facades\DB', 'DB'], true) && in_array(strtolower($method), $txnMethods, true)) {
                $offenders[] = "app/{$path} calls {$class}::{$method}()";
            }
        }

        foreach ($info['dbTransactionCalls'] as $call) {
            $offenders[] = "app/{$path} calls {$call} outside TransactionBoundary adapter";
        }
    }

    expect($offenders)->toBe([]);
});

test('route files reach nothing that IMP-08 forbids (ENT-05, ENT-06)', function () use ($rootPath, $inspectFile, $isLegacy, $entrypointViolation): void {
    $offenders = [];
    $routesRoot = str_replace('\\', '/', $rootPath.'/routes');
    $iterator = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($rootPath.'/routes', FilesystemIterator::SKIP_DOTS | FilesystemIterator::UNIX_PATHS),
    );

    foreach ($iterator as $file) {
        $relative = 'routes/'.substr(str_replace('\\', '/', $file->getPathname()), strlen($routesRoot) + 1);

        if ($file->getExtension() !== 'php' || $isLegacy($relative)) {
            continue;
        }

        $info = $inspectFile($file->getPathname());

        if (in_array('db', array_map(strtolower(...), $info['rootNames']), true)) {
            $offenders[] = "{$relative} uses \\DB";
        }

        foreach ($info['referencedClasses'] as $class) {
            $reason = $entrypointViolation($class);

            if ($reason !== null) {
                $offenders[] = "{$relative} references {$class}: {$reason}";
            }
        }

        foreach ($info['staticCalls'] as [$class, $method]) {
            if ($class === 'App\Models\User') {
                $offenders[] = "{$relative} calls App\\Models\\User::{$method}()";
            }

            if ($relative !== 'routes/console.php' && $class === 'App\Application\Shared\DTOs\Actor' && strtolower($method) === 'system') {
                $offenders[] = "{$relative} calls Actor::system() (ENT-05: only commands, jobs, listeners, or verified webhook controllers may build a system actor)";
            }
        }

        foreach ($info['userAccesses'] as $access) {
            $offenders[] = "{$relative} takes {$access} from the authenticated user (only ->uuid and the gate methods are permitted)";
        }
    }

    sort($offenders);

    expect($offenders)->toBe([]);
})->skip(! is_dir($rootPath.'/routes'), 'routes/ does not exist.');

/**
 * ENT-06 in a view. Lists what the text of a view takes from the authenticated user other than
 * ->uuid and the gate methods. The search recognizes the user in these forms: auth()->user(),
 * auth()->guard(...)->user(), Auth::user(), Auth::guard(...)->user(), request()->user(),
 * $request->user(), and a variable that the view assigns from one of them.
 *
 * @return list<string>
 */
$viewUserAccesses = static function (string $text): array {
    $start = '(?<![A-Za-z0-9_\\\\$:])(?<!->)\\\\?';
    $arrow = '\s*\??->\s*';
    $guard = '(?:guard\s*\([^()]*\)'.$arrow.')?';
    $userCall = '(?:'
        .$start.'auth\s*\([^()]*\)'.$arrow.$guard
        .'|'.$start.'request\s*\(\s*\)'.$arrow
        .'|'.$start.'(?:Illuminate\\\\Support\\\\Facades\\\\)?Auth\s*::\s*'.$guard
        .'|'.$start.'(?:Illuminate\\\\Support\\\\Facades\\\\)?Request\s*::\s*'
        .'|\$request'.$arrow
        .')user\s*\([^()]*\)';

    $idCall = '(?:'
        .$start.'auth\s*\([^()]*\)'.$arrow.$guard
        .'|'.$start.'(?:Illuminate\\\\Support\\\\Facades\\\\)?Auth\s*::\s*'.$guard
        .')id\s*\(\s*\)';

    // Exclude immediate dereference, array index, full ternary (? a : b, NOT Elvis ?:),
    // comparisons, and instanceof so `$profile = auth()->user() ? $userDto : $guestDto`
    // does not taint $profile while `$u = auth()->user() ?: abort(401)` does.
    $notDerived = '(?!\s*(?:\??->|\[|\?(?!\?|:|->)|[=!]=|<=>|instanceof\b))';

    preg_match_all('/\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*'.$userCall.$notDerived.'/i', $text, $assigned);

    $vars = array_fill_keys($assigned[1], true);
    $changed = true;

    while ($changed) {
        $changed = false;

        foreach (array_keys($vars) as $known) {
            preg_match_all('/\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\$'.$known.'(?![A-Za-z0-9_])'.$notDerived.'/i', $text, $copies);

            foreach ($copies[1] as $copy) {
                if (! isset($vars[$copy])) {
                    $vars[$copy] = true;
                    $changed = true;
                }
            }
        }
    }

    $subjects = [$userCall];

    foreach (array_keys($vars) as $variable) {
        $subjects[] = '\$'.$variable.'(?![A-Za-z0-9_])';
    }

    $accesses = [];

    if (preg_match('/'.$idCall.'/i', $text) === 1) {
        $accesses[] = '->id()';
    }

    foreach ($subjects as $subject) {
        preg_match_all('/'.$subject.'(?:'.$arrow.'([A-Za-z_][A-Za-z0-9_]*|[{$])(\s*\()?|\s*(\[))/', $text, $matches, PREG_SET_ORDER);

        foreach ($matches as $match) {
            $name = $match[1];
            $isCall = ($match[2] ?? '') !== '';

            if (($match[3] ?? '') !== '') {
                $accesses[] = '[...]';
            } elseif ($name === '{' || $name === '$') {
                $accesses[] = '->{dynamic}';
            } elseif ($isCall && ! in_array(strtolower($name), ['can', 'cannot', 'cant', 'canany'], true)) {
                $accesses[] = "->{$name}()";
            } elseif (! $isCall && $name !== 'uuid') {
                $accesses[] = "->{$name}";
            }
        }
    }

    return array_values(array_unique($accesses));
};

/*
 * A Blade view is not PHP that a parser can read, so this test reads the text.
 * A view can name a class only by its full name (in an expression, in @use, in
 * @inject, or in a PHP block), or through a root alias such as DB. The test
 * therefore finds every full class name and the two aliases that IMP-08 covers.
 * It also finds what the view takes from the authenticated user (ENT-06).
 */
test('views reach nothing that IMP-08 forbids (ENT-06, ENT-13)', function () use ($rootPath, $isLegacy, $entrypointViolation, $viewUserAccesses): void {
    $offenders = [];
    $viewsRoot = str_replace('\\', '/', $rootPath.'/resources/views');
    $iterator = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($rootPath.'/resources/views', FilesystemIterator::SKIP_DOTS | FilesystemIterator::UNIX_PATHS),
    );

    foreach ($iterator as $file) {
        $relative = 'resources/views/'.substr(str_replace('\\', '/', $file->getPathname()), strlen($viewsRoot) + 1);

        if ($file->getExtension() !== 'php' || $isLegacy($relative)) {
            continue;
        }

        // A class name inside a string can have doubled backslashes.
        $text = str_replace('\\\\', '\\', (string) file_get_contents($file->getPathname()));

        // Expand group imports such as `use App\Models\{Billing\Invoice, User}` or `@use('App\Models\{Billing\Invoice}')`.
        $expandedText = preg_replace_callback(
            '/\\\\?((?:App|Illuminate)(?:\\\\[A-Za-z_][A-Za-z0-9_]*)*)\\\\\{([^{}]+)\}/',
            static function (array $match): string {
                $prefix = $match[1];
                $items = array_filter(array_map('trim', explode(',', $match[2])), static fn (string $s): bool => $s !== '');

                return implode(' ', array_map(
                    static fn (string $item): string => $prefix.'\\'.preg_replace('/\s+as\s+[A-Za-z_][A-Za-z0-9_]*$/i', '', $item),
                    $items,
                ));
            },
            $text,
        ) ?? $text;

        preg_match_all('/(?<![A-Za-z0-9_\\\\])\\\\?((?:App|Illuminate)(?:\\\\[A-Za-z_][A-Za-z0-9_]*)+)/', $expandedText, $classes);

        foreach (array_unique($classes[1]) as $class) {
            $reason = $entrypointViolation($class);

            if ($reason !== null) {
                $offenders[] = "{$relative} references {$class}: {$reason}";
            }
        }

        if (preg_match('/(?<![A-Za-z0-9_\\\\$>:])\\\\?DB::/', $text) === 1) {
            $offenders[] = "{$relative} uses the DB alias";
        }

        if (preg_match('/(?<![A-Za-z0-9_\\\\$>:])(?:app|resolve)\s*\(\s*[\'"]db[\'"]\s*\)/i', $text) === 1) {
            $offenders[] = "{$relative} resolves the db service from the container";
        }

        if (preg_match('/App\\\\Application\\\\[A-Za-z_][A-Za-z0-9_]*\\\\UseCases\\\\/', $expandedText) === 1) {
            $offenders[] = "{$relative} references a UseCase directly (ENT-01)";
        }

        if (preg_match('/Livewire\\\\Volt|\bnew\s+(?:#\[(?:[^\[\]]|\[[^\[\]]*\])*\]\s*)*class\b[^{]*\bextends\s+(?:\\\\?Livewire\\\\)?Component\b/', $text) === 1) {
            $offenders[] = "{$relative} defines an inline Livewire single-file/Volt component instead of a class in app/Livewire (ENT-13)";
        }

        $importsUser = preg_match('/App\\\\Models\\\\User(?![A-Za-z0-9_\\\\])/', $text) === 1;
        $userAliases = $importsUser ? ['User'] : [];

        if (preg_match_all('/use\s+\\\\?App\\\\Models\\\\User\s+as\s+([A-Za-z_][A-Za-z0-9_]*)/i', $text, $aliasMatches) > 0) {
            $userAliases = [...$userAliases, ...$aliasMatches[1]];
        }

        if (preg_match_all('/@use\s*\(\s*[\'"]\\\\?App\\\\Models\\\\User[\'"]\s*,\s*[\'"]([A-Za-z_][A-Za-z0-9_]*)[\'"]\s*\)/i', $text, $bladeAliases) > 0) {
            $userAliases = [...$userAliases, ...$bladeAliases[1]];
        }

        foreach (array_unique($userAliases) as $alias) {
            if (preg_match('/(?<![A-Za-z0-9_$>:])'.preg_quote($alias, '/').'::(?!class\b)/', $text) === 1) {
                $offenders[] = "{$relative} calls a static method on App\\Models\\User";
                break;
            }
        }

        foreach ($viewUserAccesses($text) as $access) {
            $offenders[] = "{$relative} takes {$access} from the authenticated user (only ->uuid and the gate methods are permitted)";
        }
    }

    sort($offenders);

    expect($offenders)->toBe([]);
})->skip(! is_dir($rootPath.'/resources/views'), 'resources/views does not exist.');

test('app/Models holds only User.php and one directory for each context', function () use ($appPath, $directories, $files, $contexts, $isLegacy): void {
    $extraFiles = array_values(array_filter(
        array_diff($files($appPath.'/Models/*.php'), ['User']),
        static fn (string $name): bool => ! $isLegacy("app/Models/{$name}.php"),
    ));
    $extraDirs = array_values(array_filter(
        array_diff($directories($appPath.'/Models/*'), $contexts),
        static fn (string $dir): bool => ! $isLegacy("app/Models/{$dir}"),
    ));

    expect($extraFiles)->toBe([])
        ->and($extraDirs)->toBe([]);
})->skip(! is_dir($appPath.'/Models'), 'app/Models does not exist.');

test('no Eloquent model lives outside app/Models (DATA-05)', function () use ($appPath, $phpFilesIn, $inspectFile): void {
    $offenders = [];

    foreach ($phpFilesIn('') as $path) {
        if (str_starts_with($path, 'Models/')) {
            continue;
        }

        $class = 'App\\'.str_replace('/', '\\', substr($path, 0, -4));
        $declared = $inspectFile($appPath.'/'.$path)['declared'];

        if (in_array($class, $declared, true) && class_exists($class) && is_subclass_of($class, Model::class)) {
            $offenders[] = $class;
        }
    }

    expect($offenders)->toBe([]);
});

test('every listener and every job is in a context directory and every listener handle() returns void', function () use ($appPath, $directories, $files, $contexts, $classesIn, $isLegacy): void {
    foreach (['Listeners', 'Jobs'] as $entrypoint) {
        $rootFiles = array_values(array_filter(
            $files("{$appPath}/{$entrypoint}/*.php"),
            static fn (string $name): bool => ! $isLegacy("app/{$entrypoint}/{$name}.php"),
        ));
        $extraDirs = array_values(array_filter(
            array_diff($directories("{$appPath}/{$entrypoint}/*"), $contexts),
            static fn (string $dir): bool => ! $isLegacy("app/{$entrypoint}/{$dir}"),
        ));

        expect($rootFiles)->toBe([])
            ->and($extraDirs)->toBe([]);
    }

    $badReturn = [];

    foreach ($contexts as $context) {
        foreach ($classesIn("Listeners/{$context}") as $listener) {
            $class = new ReflectionClass($listener);

            if ($class->isInterface() || $class->isTrait()) {
                continue;
            }

            // Laravel also calls __invoke() on a listener. ENT-08 permits handle() only,
            // so that one check covers the return type of every listener.
            if (! $class->hasMethod('handle') || $class->hasMethod('__invoke')) {
                $badReturn[] = "{$listener} must declare handle(): void and no __invoke()";

                continue;
            }

            $returnType = $class->getMethod('handle')->getReturnType();

            if (! $returnType instanceof ReflectionNamedType || $returnType->getName() !== 'void') {
                $badReturn[] = "{$listener}::handle() must declare return type void";
            }
        }
    }

    expect($badReturn)->toBe([]);
})->skip(! is_dir($appPath.'/Listeners') && ! is_dir($appPath.'/Jobs'), 'app/Listeners and app/Jobs do not exist.');

/*
 * 4. Use cases.
 */

$useCases = [];

foreach ($contexts as $context) {
    $useCases = [...$useCases, ...$classesIn("Application/{$context}/UseCases")];
}

test('no use case references another use case (APP-10)', function () use ($useCases, $inspectFile): void {
    $useCaseSet = array_fill_keys($useCases, true);
    $offenders = [];

    foreach ($useCases as $useCase) {
        $file = (string) (new ReflectionClass($useCase))->getFileName();
        $info = $inspectFile($file);

        foreach ($info['referencedClasses'] as $ref) {
            if ($ref !== $useCase && isset($useCaseSet[$ref])) {
                $offenders[] = "{$useCase} references {$ref}";
            }
        }
    }

    expect($offenders)->toBe([]);
})->skip($useCases === [], 'No use case exists yet.');

test('every use case is final and its only public method is execute (APP-02)', function () use ($useCases): void {
    $offenders = [];

    foreach ($useCases as $useCase) {
        $class = new ReflectionClass($useCase);
        $publicMethods = array_map(
            static fn (ReflectionMethod $method): string => $method->getName(),
            array_filter(
                $class->getMethods(ReflectionMethod::IS_PUBLIC),
                static fn (ReflectionMethod $method): bool => ! $method->isConstructor(),
            ),
        );

        if (! $class->isFinal() || ! $class->isReadOnly()) {
            $offenders[] = "{$useCase} must be final readonly";
        }

        if (str_ends_with($class->getShortName(), 'UseCase')) {
            $offenders[] = "{$useCase} must not end with UseCase";
        }

        if (array_values($publicMethods) !== ['execute']) {
            $offenders[] = "{$useCase} must have exactly one public method, execute";
        }
    }

    expect($offenders)->toBe([]);
})->skip($useCases === [], 'No use case exists yet.');

test('every use case injects an access port or carries #[NoAuthorization] (AUTH-03)', function () use ($useCases, $guaranteedInjectedTypes): void {
    $offenders = [];

    foreach ($useCases as $useCase) {
        $class = new ReflectionClass($useCase);
        $accessPorts = array_filter(
            $guaranteedInjectedTypes($class),
            static fn (string $type): bool => is_a($type, AccessPort::class, true),
        );

        if ($accessPorts !== []) {
            continue;
        }

        $attributes = $class->getAttributes(NoAuthorization::class);

        if ($attributes === []) {
            $offenders[] = "{$useCase} needs an AccessPort or #[NoAuthorization]";

            continue;
        }

        try {
            $attributes[0]->newInstance();
        } catch (Throwable $exception) {
            $offenders[] = "{$useCase} has invalid #[NoAuthorization]: {$exception->getMessage()}";
        }
    }

    expect($offenders)->toBe([]);
})->skip($useCases === [], 'No use case exists yet.');

test('a read use case injects no transaction, no dispatcher, and no repository or side-effect port (APP-06, APP-07)', function () use ($useCases, $allInjectedTypes, $inspectFile): void {
    $offenders = [];

    foreach ($useCases as $useCase) {
        $class = new ReflectionClass($useCase);
        $shortName = $class->getShortName();

        // The first word of the name decides (APP-06). The word must end where the pattern ends,
        // so CheckoutCart, ListenForPayments, and CounterOffer are not read use cases.
        if (preg_match('/^(Show|List|Search|Find|Count|Check)(?![a-z])/', $shortName) !== 1) {
            continue;
        }

        preg_match('/^App\\\\Application\\\\([^\\\\]+)\\\\UseCases\\\\/', $useCase, $contextMatch);
        $ownContext = $contextMatch[1] ?? '';

        foreach ($allInjectedTypes($class) as $type) {
            $isAllowed = is_a($type, AccessPort::class, true)
                || $type === ClockInterface::class
                || $type === LoggerInterface::class
                || preg_match('/^App\\\\Application\\\\'.preg_quote($ownContext, '/').'\\\\Contracts\\\\.*Query$/', $type) === 1
                || str_starts_with($type, "App\\Domain\\{$ownContext}\\Services\\");

            if (! $isAllowed) {
                $offenders[] = "{$useCase} injects {$type} (read use cases allow only *Query, AccessPort, Domain services, ClockInterface, and LoggerInterface)";
            }
        }

        $info = $inspectFile((string) $class->getFileName());

        foreach ($info['referencedClasses'] as $ref) {
            if (
                (class_exists($ref) && is_subclass_of($ref, AggregateRoot::class))
                || preg_match('/^App\\\\Domain\\\\[^\\\\]+\\\\Entities\\\\/', $ref) === 1
            ) {
                $offenders[] = "{$useCase} references entity {$ref}";
            }
        }
    }

    expect($offenders)->toBe([]);
})->skip($useCases === [], 'No use case exists yet.');

/*
 * 5. Class shapes.
 */

$finalReadonly = [
    'Domain/Shared/ValueObjects',
    'Application/Shared/DTOs',
];

foreach ($contexts as $context) {
    $finalReadonly = [
        ...$finalReadonly,
        "Domain/{$context}/ValueObjects",
        "Application/{$context}/DTOs",
        "Application/{$context}/Published/DTOs",
    ];
}

test('value objects, DTOs, and events are final readonly classes (DOM-09, APP-05)', function () use ($finalReadonly, $classesIn): void {
    $offenders = [];

    foreach ($finalReadonly as $directory) {
        foreach ($classesIn($directory) as $name) {
            $class = new ReflectionClass($name);

            if ($class->isEnum() || $class->isInterface()) {
                continue;
            }

            if (! $class->isFinal() || ! $class->isReadOnly()) {
                $offenders[] = $name;
            }
        }
    }

    expect($offenders)->toBe([]);
});

test('domain events are plain final readonly classes with no parent class and no trait (DOM-12)', function () use ($contexts, $classesIn): void {
    $offenders = [];

    foreach ($contexts as $context) {
        foreach ($classesIn("Domain/{$context}/Events") as $name) {
            $class = new ReflectionClass($name);

            if ($class->isEnum() || $class->isInterface() || $class->isTrait()) {
                $offenders[] = "{$name} must be a concrete class";

                continue;
            }

            if (! $class->isFinal() || ! $class->isReadOnly()) {
                $offenders[] = "{$name} must be final readonly";
            }

            if ($class->getParentClass() !== false) {
                $offenders[] = "{$name} must not extend a base class";
            }

            if ($class->getTraitNames() !== []) {
                $offenders[] = "{$name} must not use any trait";
            }
        }
    }

    expect($offenders)->toBe([]);
});

test('every integration event implements IntegrationEvent (PUB-02)', function () use ($appPath, $contexts, $classesIn, $phpFilesIn, $inspectFile): void {
    $offenders = [];

    foreach ($contexts as $context) {
        foreach ($classesIn("Application/{$context}/Published/Events") as $name) {
            $class = new ReflectionClass($name);

            if ($class->isInterface() || $class->isEnum() || $class->isAbstract()) {
                $offenders[] = "{$name} must be a concrete class";

                continue;
            }

            if (! $class->isFinal() || ! $class->isReadOnly()) {
                $offenders[] = "{$name} must be final readonly";
            }

            if (! is_a($name, IntegrationEvent::class, true)) {
                $offenders[] = "{$name} must implement IntegrationEvent";
            }
        }
    }

    foreach ($phpFilesIn('') as $path) {
        if (preg_match('#^Application/[^/]+/Published/Events/#', $path) === 1 || $path === 'Application/Shared/Contracts/IntegrationEvent.php') {
            continue;
        }

        $class = 'App\\'.str_replace('/', '\\', substr($path, 0, -4));
        $declared = $inspectFile($appPath.'/'.$path)['declared'];

        if (in_array($class, $declared, true) && class_exists($class) && is_a($class, IntegrationEvent::class, true)) {
            $offenders[] = "{$class} implements IntegrationEvent outside Published/Events";
        }
    }

    expect($offenders)->toBe([]);
});

test('every repository port supplies identity and stores an aggregate root (DOM-02, PORT-02)', function () use ($contexts, $classesIn): void {
    $offenders = [];

    foreach ($contexts as $context) {
        foreach ($classesIn("Domain/{$context}/Repositories") as $name) {
            $port = new ReflectionClass($name);

            if (! $port->isInterface()) {
                $offenders[] = "{$name} is not an interface";

                continue;
            }

            if (! $port->hasMethod('nextIdentity') || ! $port->hasMethod('save')) {
                $offenders[] = "{$name} must declare nextIdentity() and save()";

                continue;
            }

            $aggregateParams = 0;

            foreach ($port->getMethod('save')->getParameters() as $parameter) {
                $type = $parameter->getType();

                if ($type instanceof ReflectionNamedType && ! $type->isBuiltin() && is_subclass_of($type->getName(), AggregateRoot::class)) {
                    $aggregateParams++;
                }
            }

            if ($aggregateParams !== 1) {
                $offenders[] = "{$name}::save() must take exactly one parameter extending AggregateRoot";
            }
        }
    }

    expect($offenders)->toBe([]);
});

test('domain enums are backed enums (DOM-10)', function () use ($appPath, $contexts, $classesIn, $phpFilesIn, $inspectFile): void {
    $offenders = [];
    $enumDirs = ['Domain/Shared/Enums', ...array_map(static fn (string $c): string => "Domain/{$c}/Enums", $contexts)];

    foreach ($enumDirs as $dir) {
        foreach ($classesIn($dir) as $name) {
            $class = new ReflectionClass($name);

            if (! $class->isEnum()) {
                $offenders[] = "{$name} must be a backed enum";

                continue;
            }

            if (! (new ReflectionEnum($name))->isBacked()) {
                $offenders[] = "{$name} must be a backed enum (string or int)";
            }
        }
    }

    // Check every enum anywhere under app/Domain/ so a pure unit enum cannot hide in ValueObjects/, Entities/, or Services/.
    foreach ($phpFilesIn('Domain') as $path) {
        $declared = $inspectFile($appPath.'/'.$path)['declared'];

        foreach ($declared as $name) {
            if (enum_exists($name) && ! (new ReflectionEnum($name))->isBacked()) {
                $offenders[] = "{$name} must be a backed enum (string or int)";
            }
        }
    }

    expect(array_values(array_unique($offenders)))->toBe([]);
});

test('domain services are final readonly classes (DOM-11)', function () use ($contexts, $classesIn): void {
    $offenders = [];

    foreach ($contexts as $context) {
        foreach ($classesIn("Domain/{$context}/Services") as $name) {
            $class = new ReflectionClass($name);

            if ($class->isInterface() || $class->isTrait() || $class->isEnum()) {
                continue;
            }

            if (! $class->isFinal() || ! $class->isReadOnly()) {
                $offenders[] = "{$name} must be final readonly";
            }
        }
    }

    expect($offenders)->toBe([]);
});

test('context domain exceptions extend BusinessRuleViolation (DOM-15)', function () use ($contexts, $classesIn): void {
    $offenders = [];

    foreach ($contexts as $context) {
        foreach ($classesIn("Domain/{$context}/Exceptions") as $name) {
            $class = new ReflectionClass($name);

            if ($class->isAbstract() || $class->isInterface() || $class->isTrait()) {
                continue;
            }

            if (! is_subclass_of($name, BusinessRuleViolation::class)) {
                $offenders[] = "{$name} must extend BusinessRuleViolation";
            }
        }
    }

    expect($offenders)->toBe([]);
});

test('DTOs hold no entity, context value object, or Eloquent model (APP-05)', function () use ($appPath, $contexts, $classesIn, $extractNamedTypes, $inspectFile): void {
    $offenders = [];
    $allowedBuiltins = ['string', 'int', 'float', 'bool', 'array', 'null', 'true', 'false', 'self', 'static'];
    $dirs = ['Application/Shared/DTOs'];

    foreach ($contexts as $context) {
        $dirs[] = "Application/{$context}/DTOs";
        $dirs[] = "Application/{$context}/Published/DTOs";
    }

    foreach ($dirs as $dir) {
        foreach ($classesIn($dir) as $name) {
            $class = new ReflectionClass($name);

            if ($class->isEnum() || $class->isInterface() || $class->isTrait()) {
                continue;
            }

            foreach ($class->getProperties() as $property) {
                if (! $property->isPublic()) {
                    $offenders[] = "{$name}::\${$property->getName()} must be public (DTOs hold plain data, not injected dependencies)";
                }

                $type = $property->getType();

                if ($type === null) {
                    $offenders[] = "{$name}::\${$property->getName()} must declare a typed allowlisted value";

                    continue;
                }

                foreach ($extractNamedTypes($type) as $propType) {
                    $isAllowed = in_array($propType, $allowedBuiltins, true)
                        || $propType === Carbon\CarbonImmutable::class
                        || enum_exists($propType)
                        || str_starts_with($propType, 'App\Domain\Shared\\')
                        || preg_match('/^App\\\\Application\\\\(Shared|[^\\\\]+|[^\\\\]+\\\\Published)\\\\DTOs\\\\/', $propType) === 1;

                    if (! $isAllowed) {
                        $offenders[] = "{$name}::\${$property->getName()} uses disallowed type {$propType}";
                    }
                }
            }

            $file = (string) $class->getFileName();

            if ($file !== '' && str_starts_with(str_replace('\\', '/', $file), str_replace('\\', '/', $appPath).'/' )) {
                foreach ($inspectFile($file)['referencedClasses'] as $ref) {
                    if (
                        preg_match('/^App\\\\(Application\\\\[^\\\\]+\\\\(Contracts|Published\\\\Contracts|UseCases)|Domain\\\\[^\\\\]+\\\\(Repositories|Services)|Infrastructure)\\\\/', $ref) === 1
                        || str_starts_with($ref, 'Illuminate\Database\\')
                    ) {
                        $offenders[] = "{$name} references {$ref} (DTOs cannot act as services)";
                    }
                }
            }
        }
    }

    expect($offenders)->toBe([]);
});

test('form requests end with FormRequest (ENT-07)', function () use ($appPath, $classesIn): void {
    $offenders = [];

    foreach ($classesIn('Http/Requests') as $name) {
        $class = new ReflectionClass($name);

        if ($class->isAbstract() || $class->isInterface() || $class->isTrait()) {
            continue;
        }

        if (! str_ends_with($class->getShortName(), 'FormRequest')) {
            $offenders[] = "{$name} must end with FormRequest";
        }
    }

    expect($offenders)->toBe([]);
})->skip(! is_dir($appPath.'/Http/Requests'), 'app/Http/Requests does not exist.');

test('queued jobs and listeners use InteractsWithQueue and declare attempts and backoff (ENT-10)', function () use ($contexts, $classesIn): void {
    $offenders = [];

    foreach ($contexts as $context) {
        foreach ([...$classesIn("Listeners/{$context}"), ...$classesIn("Jobs/{$context}")] as $name) {
            $class = new ReflectionClass($name);

            if ($class->isAbstract() || $class->isInterface() || $class->isTrait() || ! is_a($name, ShouldQueue::class, true)) {
                continue;
            }

            if (! in_array(InteractsWithQueue::class, class_uses_recursive($name), true)) {
                $offenders[] = "{$name} must use InteractsWithQueue";
            }

            $hasAttempts = $class->hasProperty('tries')
                || $class->hasMethod('tries')
                || $class->hasMethod('retryUntil')
                || $class->getAttributes(TriesAttribute::class) !== []
                || $class->getAttributes(RetryForAttribute::class) !== [];

            if (! $hasAttempts) {
                $offenders[] = "{$name} must declare \$tries, tries(), retryUntil(), #[Tries], or #[RetryFor]";
            }

            $hasBackoff = $class->hasProperty('backoff')
                || $class->hasMethod('backoff')
                || $class->getAttributes(BackoffAttribute::class) !== [];

            if (! $hasBackoff) {
                $offenders[] = "{$name} must declare \$backoff, backoff(), or #[Backoff]";
            }
        }
    }

    expect($offenders)->toBe([]);
});

test('validation rules never query database tables with unique or exists (ENT-12)', function () use ($appPath, $rootPath, $phpFilesIn, $isLegacy, $inspectFile): void {
    $offenders = [];

    $scanValidation = static function (string $label, string $fullPath) use ($inspectFile, &$offenders): void {
        $info = $inspectFile($fullPath);

        foreach ($info['staticCalls'] as [$class, $method]) {
            if (
                in_array($class, ['Illuminate\Validation\Rule', 'Rule'], true)
                && in_array(strtolower($method), ['unique', 'exists'], true)
            ) {
                $offenders[] = "{$label} calls Rule::{$method}()";
            }
        }

        foreach ($info['stringLiterals'] as $literal) {
            if (preg_match('/(?:^|\|)(unique|exists):/i', $literal) === 1) {
                $offenders[] = "{$label} uses database validation rule '{$literal}'";
            }
        }
    };

    foreach (['Http', 'Livewire', 'Rules'] as $dir) {
        foreach ($phpFilesIn($dir) as $path) {
            $scanValidation("app/{$path}", $appPath.'/'.$path);
        }
    }

    if (is_dir($rootPath.'/routes')) {
        $routesRoot = str_replace('\\', '/', $rootPath.'/routes');
        $iterator = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($rootPath.'/routes', FilesystemIterator::SKIP_DOTS | FilesystemIterator::UNIX_PATHS),
        );

        foreach ($iterator as $file) {
            $relative = 'routes/'.substr(str_replace('\\', '/', $file->getPathname()), strlen($routesRoot) + 1);

            if ($file->getExtension() !== 'php' || $isLegacy($relative)) {
                continue;
            }

            $scanValidation($relative, $file->getPathname());
        }
    }

    expect($offenders)->toBe([]);
});

test('domain and integration events are constructed inline with new (EVT-01)', function () use ($appPath, $contexts, $phpFilesIn, $inspectFile): void {
    $offenders = [];

    foreach ($contexts as $context) {
        foreach ([...$phpFilesIn("Domain/{$context}/Entities"), ...$phpFilesIn("Application/{$context}/UseCases")] as $path) {
            $info = $inspectFile($appPath.'/'.$path);

            foreach ($info['nonInlineEvents'] as $problem) {
                $offenders[] = "app/{$path}: {$problem}";
            }
        }
    }

    expect($offenders)->toBe([]);
});
