<?php

declare(strict_types=1);

/*
 * Proves that every rule of the reference works. Run it with `composer verify`.
 *
 * 1. Pest and PHPStan must pass on the clean tree.
 * 2. The CarbonImmutable allowlist of phpstan.neon is expanded into every
 *    method that its patterns permit. Each method is called under two fixed
 *    test clocks, and the two results must be equal. A pattern that permits
 *    no method, and a method that no argument set can call, fail the proof.
 *    When a permitted method returns a Carbon object that is not a date (a
 *    time zone or an interval), every method of that object that phpstan.neon
 *    does not forbid, and that needs no argument, gets the same test.
 * 3. For each file in violations/ (requiring at least MIN_VIOLATION_FILES so
 *    an emptied control suite cannot silently pass), this script copies the
 *    file to the path in its "plant" header, runs the one check in its "check"
 *    header, and removes the file again. A "legacy" header puts its paths in
 *    tests/Unit/architecture-legacy.php while the check runs.
 */

use Carbon\CarbonImmutable;
use Carbon\CarbonInterface;

require __DIR__.'/vendor/autoload.php';

chdir(__DIR__);

const MIN_VIOLATION_FILES = 202;

/** A planted file goes under one of these directories. */
const PLANT_ROOTS = ['app/', 'routes/', 'resources/views/'];

const LEGACY_LIST = __DIR__.'/tests/Unit/architecture-legacy.php';

/**
 * @return array{int, string} Exit code and output of the command.
 */
function run(string $command): array
{
    exec($command.' 2>&1', $output, $exitCode);

    return [$exitCode, implode("\n", $output)];
}

/**
 * @return array<string, string> The "// key: value" lines at the top of a violation file.
 */
function headers(string $file): array
{
    $headers = [];

    foreach (file($file, FILE_IGNORE_NEW_LINES) ?: [] as $line) {
        if (preg_match('/^\/\/ (plant|check|expect|by|detail|rule|legacy): (.+)$/', $line, $match) === 1) {
            $headers[$match[1]] = trim($match[2]);
        }
    }

    return $headers;
}

/**
 * Tells whether the intended rule reported the planted file.
 */
function reportedBy(string $check, string $output, string $by, string $plant, ?string $detail = null): bool
{
    if ($check === 'pest') {
        $matchedTitle = false;

        foreach (explode("\n", $output) as $line) {
            if (str_contains($line, '⨯') && str_contains($line, $by)) {
                $matchedTitle = true;

                break;
            }
        }

        if (! $matchedTitle) {
            return false;
        }

        return $detail === null || str_contains($output, $detail);
    }

    $start = strpos($output, '{"totals"');
    $report = $start === false ? null : json_decode(substr($output, $start), true);

    foreach ($report['files'] ?? [] as $file => $result) {
        if (! str_ends_with($file, '/'.$plant)) {
            continue;
        }

        foreach ($result['messages'] as $message) {
            if (($message['identifier'] ?? '') === $by && ($detail === null || str_contains((string) ($message['message'] ?? ''), $detail))) {
                return true;
            }
        }
    }

    return false;
}

/**
 * @return list<string> The rule entries of phpstan.neon that have the error identifier.
 */
function neonRules(string $identifier): array
{
    $rules = preg_split('/^ {8}-\s*$/m', (string) file_get_contents(__DIR__.'/phpstan.neon')) ?: [];

    return array_values(array_filter(
        $rules,
        static fn (string $rule): bool => str_contains($rule, "errorIdentifier: '{$identifier}'"),
    ));
}

/**
 * @return array{
 *     patterns: list<string>,
 *     instants: array<string, list<int>>,
 *     weekBoundary: array<string, true>,
 *     deniedMethods: array<string, true>,
 *     deniedProperties: array<string, true>
 * }
 */
function carbonAllowlist(): array
{
    $patterns = [];
    $instants = [];
    $weekBoundary = [];
    $deniedMethods = [];
    $deniedProperties = [];

    foreach (neonRules('ddd.clock.method') as $rule) {
        preg_match_all("/^\s+- '\*::([A-Za-z_*]+)\(\)'/m", $rule, $match);
        $patterns = [...$patterns, ...array_diff($match[1], ['__construct'])];
    }

    foreach (neonRules('ddd.clock.implicitNow') as $rule) {
        preg_match_all("/'Carbon\\\\CarbonImmutable::([A-Za-z_]+)\(\)'/", $rule, $methods);
        preg_match_all('/position: (\d+)/', $rule, $positions);

        foreach ($methods[1] as $method) {
            $instants[$method] = array_map(intval(...), $positions[1]);
        }
    }

    foreach (neonRules('ddd.clock.locale') as $rule) {
        preg_match_all("/'Carbon\\\\CarbonImmutable::([A-Za-z_]+)\(\)'/", $rule, $methods);

        if (str_contains($rule, 'allowParamsInAllowed:')) {
            foreach ($methods[1] as $method) {
                $weekBoundary[$method] = true;
            }
        } else {
            foreach ($methods[1] as $method) {
                $deniedMethods[$method] = true;
            }
        }
    }

    foreach (neonRules('ddd.clock.property') as $rule) {
        preg_match_all("/'Carbon\\\\CarbonImmutable::\\\$([A-Za-z_]+)'/", $rule, $props);

        foreach ($props[1] as $prop) {
            $deniedProperties[$prop] = true;
        }
    }

    return [
        'patterns' => array_values(array_unique($patterns)),
        'instants' => $instants,
        'weekBoundary' => $weekBoundary,
        'deniedMethods' => $deniedMethods,
        'deniedProperties' => $deniedProperties,
    ];
}

/**
 * @return list<string> Every public method of CarbonImmutable: the declared ones, and the
 *     ones that Carbon answers through __call() and documents with @method.
 */
function carbonMethods(): array
{
    $names = [];

    foreach ((new ReflectionClass(CarbonImmutable::class))->getMethods(ReflectionMethod::IS_PUBLIC) as $method) {
        if (! str_starts_with($method->getName(), '__')) {
            $names[$method->getName()] = true;
        }
    }

    foreach ([CarbonImmutable::class, CarbonInterface::class] as $class) {
        preg_match_all('/@method\s+(?!static\s)\S+\s+(\w+)\(/', (string) (new ReflectionClass($class))->getDocComment(), $match);

        foreach ($match[1] as $name) {
            $names[$name] = true;
        }
    }

    return array_keys($names);
}

function comparable(mixed $value): string
{
    if ($value instanceof DateTimeInterface) {
        return $value->format('Y-m-d\TH:i:s.u e');
    }

    // A period can have no end. Compare its start date and never iterate it.
    if ($value instanceof DatePeriod) {
        return $value::class.' from '.comparable($value->getStartDate());
    }

    if ($value instanceof DateInterval) {
        return $value->format('%R %y %m %d %h %i %s %f');
    }

    if (is_object($value)) {
        return $value::class.':'.(method_exists($value, 'getName') ? $value->getName() : json_encode($value));
    }

    return var_export($value, true);
}

/**
 * @return list<array{string, string}> The class and the method pattern of each entry of the
 *     rule that forbids methods of the Carbon objects that a permitted method returns.
 */
function returnedObjectDenylist(): array
{
    $entries = [];

    foreach (neonRules('ddd.clock.returned') as $rule) {
        preg_match_all("/^\s+- '([A-Za-z_\\\\]+)::([A-Za-z_*]+)\(\)'/m", $rule, $match, PREG_SET_ORDER);

        foreach ($match as [, $class, $method]) {
            $entries[] = [$class, $method];
        }
    }

    return $entries;
}

/**
 * A date is not such an object: the allowlist itself covers the methods of a date.
 */
function isReturnedCarbonObject(mixed $value): bool
{
    return is_object($value) && str_starts_with($value::class, 'Carbon\\') && ! $value instanceof DateTimeInterface;
}

/**
 * @return list<array{string, string}> The declaring class and the name of every method that can
 *     be called on the object: the public instance methods, and the ones that the class answers
 *     through __call() and documents with @method.
 */
function instanceMethods(object $object): array
{
    $methods = [];

    foreach ((new ReflectionObject($object))->getMethods(ReflectionMethod::IS_PUBLIC) as $method) {
        if (! $method->isStatic() && ! str_starts_with($method->getName(), '__')) {
            $methods[$method->getName()] = [$method->getDeclaringClass()->getName(), $method->getName()];
        }
    }

    for ($class = new ReflectionObject($object); $class !== false; $class = $class->getParentClass()) {
        preg_match_all('/@method\s+(?!static\s)\S+\s+(\w+)\(/', (string) $class->getDocComment(), $match);

        foreach ($match[1] as $name) {
            $methods[$name] ??= [$class->getName(), $name];
        }
    }

    return array_values($methods);
}

/**
 * Calls, with no argument and under both clocks, every method that phpstan.neon does not forbid
 * on a Carbon object that a permitted method returned. A method that refuses a call with no
 * argument is not tested.
 *
 * @param  Closure(): object  $make  Builds the object again, so that each call gets a new object.
 * @param  list<array{string, string}>  $denylist
 * @param  array<string, true>  $seen  The classes that this chain of calls already tested.
 * @param  array<string, true>  $tested  Collects each tested method as Class::method.
 * @return list<string> The failures.
 */
function verifyReturnedObject(Closure $make, string $origin, array $denylist, CarbonImmutable $clock1, CarbonImmutable $clock2, array $seen, array &$tested): array
{
    $failures = [];

    foreach (instanceMethods($make()) as [$declaringClass, $name]) {
        foreach ($denylist as [$class, $pattern]) {
            if ($class === $declaringClass && preg_match('/^'.str_replace('\*', '.*', preg_quote($pattern, '/')).'$/i', $name) === 1) {
                continue 2;
            }
        }

        try {
            CarbonImmutable::setTestNow($clock1);
            CarbonImmutable::setLocale('en');
            $obj1 = $make();
            $first = comparable((method_exists($obj1, 'locale') ? $obj1->locale('en') : $obj1)->{$name}());

            CarbonImmutable::setTestNow($clock2);
            CarbonImmutable::setLocale('en');
            $obj2 = $make();
            $result = (method_exists($obj2, 'locale') ? $obj2->locale('en') : $obj2)->{$name}();
            $second = comparable($result);

            CarbonImmutable::setTestNow($clock1);
            CarbonImmutable::setLocale('en_US');
            $obj3 = $make();
            $third = comparable((method_exists($obj3, 'locale') ? $obj3->locale('en_US') : $obj3)->{$name}());

            CarbonImmutable::setLocale('ar');
            $obj4 = $make();
            $fourth = comparable((method_exists($obj4, 'locale') ? $obj4->locale('ar') : $obj4)->{$name}());
        } catch (Throwable) {
            continue;
        } finally {
            CarbonImmutable::setTestNow();
            CarbonImmutable::setLocale('en');
        }

        $tested["{$declaringClass}::{$name}"] = true;

        if ($first !== $second) {
            $failures[] = "{$origin}->{$name}() gave a result that changed with the system clock. Forbid {$declaringClass}::{$name}() in the ddd.clock.returned rule of phpstan.neon";
        } elseif ($first !== $third || $first !== $fourth) {
            $failures[] = "{$origin}->{$name}() gave a result that changed with the ambient locale. Forbid {$declaringClass}::{$name}() in the ddd.clock.returned rule of phpstan.neon";
        } elseif (isReturnedCarbonObject($result) && ! isset($seen[$result::class])) {
            $failures = [...$failures, ...verifyReturnedObject(
                static fn (): object => $make()->{$name}(),
                "{$origin}->{$name}()",
                $denylist,
                $clock1,
                $clock2,
                [...$seen, $result::class => true],
                $tested,
            )];
        }
    }

    return $failures;
}

/**
 * Proves that no method that the allowlist of phpstan.neon permits reads the clock.
 */
function verifyCarbonAllowlistClockInvariance(): int
{
    $a = CarbonImmutable::parse('2026-01-31 10:15:30', 'UTC');
    // The offset of this zone differs between the two test clocks (winter and summer).
    $d = CarbonImmutable::parse('2026-01-31 10:15:30', 'America/Denver');
    $b = CarbonImmutable::parse('2026-02-14 18:45:00', 'UTC');
    $c = CarbonImmutable::parse('2026-03-01 00:00:00', 'UTC');
    $clock1 = CarbonImmutable::parse('2020-01-01 00:00:00', 'UTC');
    $clock2 = CarbonImmutable::parse('2030-06-15 12:30:45', 'UTC');

    // A method is called with every set that it accepts.
    $argumentSets = [
        [], [2], ['day'], ['week'], ['weekday'], ['UTC'], ['Y-m-d'], ['12:30'], [12, 30],
        ['day', 3], ['week', 1], ['weekday', 2], ['hour', 25, 'day'],
        [2026, 5, 6], [2026, 5, 6, 7, 8, 9], [$b],
    ];

    // The allowlist permits these methods only with explicit instants at the listed positions.
    $instantSets = [
        '1' => [[$b]],
        '1,2' => [[$b, $c]],
        '2' => [['day', $b], ['week', $b], ['Y-m-d', $b]],
    ];

    [
        'patterns' => $patterns,
        'instants' => $instants,
        'weekBoundary' => $weekBoundary,
        'deniedMethods' => $deniedMethods,
        'deniedProperties' => $deniedProperties,
    ] = carbonAllowlist();
    $methods = carbonMethods();
    $denylist = returnedObjectDenylist();
    $failures = [];
    $permitted = [];
    $testedOnReturnedObjects = [];
    $testedProperties = 0;

    foreach ($denylist as [$class, $pattern]) {
        $regex = '/^'.str_replace('\*', '.*', preg_quote($pattern, '/')).'$/i';
        $names = class_exists($class) ? array_map(static fn (ReflectionMethod $method): string => $method->getName(), (new ReflectionClass($class))->getMethods(ReflectionMethod::IS_PUBLIC)) : [];

        if (array_filter($names, static fn (string $name): bool => preg_match($regex, $name) === 1) === []) {
            $failures[] = "the ddd.clock.returned entry {$class}::{$pattern}() matches no method";
        }
    }

    foreach ($patterns as $pattern) {
        $regex = '/^'.str_replace('\*', '.*', preg_quote($pattern, '/')).'$/';
        $matched = array_values(array_filter($methods, static fn (string $name): bool => preg_match($regex, $name) === 1));

        if ($matched === []) {
            $failures[] = "the allowlist pattern {$pattern}() permits no CarbonImmutable method";
        }

        foreach ($matched as $name) {
            if (! isset($deniedMethods[$name])) {
                $permitted[$name] = true;
            }
        }
    }

    // A warning or a deprecation notice from a call with unsuitable arguments counts as a refused call.
    set_error_handler(static function (int $severity, string $message): never {
        throw new ErrorException($message, 0, $severity);
    });

    $e = CarbonImmutable::parse('2026-01-30 10:15:30', 'UTC'); // Friday (catches weekend-setting drift)

    foreach (array_keys($permitted) as $name) {
        $sets = isset($weekBoundary[$name])
            ? [[1], [CarbonInterface::SUNDAY]]
            : (isset($instants[$name]) ? ($instantSets[implode(',', $instants[$name])] ?? []) : $argumentSets);
        $called = false;

        foreach ([$a, $d, $e] as $subject) {
            $returnedObjectTested = false;

            foreach ($sets as $arguments) {
                try {
                    CarbonImmutable::setWeekendDays([CarbonInterface::SATURDAY, CarbonInterface::SUNDAY]);
                    CarbonImmutable::setLocale('en');
                    CarbonImmutable::setTestNow($clock1);
                    $first = comparable($subject->locale('en')->{$name}(...$arguments));

                    CarbonImmutable::setTestNow($clock2);
                    $result = $subject->locale('en')->{$name}(...$arguments);
                    $second = comparable($result);

                    CarbonImmutable::setTestNow($clock1);
                    CarbonImmutable::setLocale('en_US');
                    $usLocale = comparable($subject->locale('en_US')->{$name}(...$arguments));

                    CarbonImmutable::setLocale('ar');
                    $arLocale = comparable($subject->locale('ar')->{$name}(...$arguments));

                    CarbonImmutable::setLocale('en');
                    CarbonImmutable::setWeekendDays([CarbonInterface::FRIDAY, CarbonInterface::SATURDAY]);
                    $altWeekend = comparable($subject->locale('en')->{$name}(...$arguments));
                } catch (Throwable) {
                    continue;
                } finally {
                    CarbonImmutable::setTestNow();
                    CarbonImmutable::setLocale('en');
                    CarbonImmutable::setWeekendDays([CarbonInterface::SATURDAY, CarbonInterface::SUNDAY]);
                }

                $called = true;

                if ($first !== $second) {
                    $failures[] = "CarbonImmutable::{$name}() gave a result that changed with the system clock";
                } elseif ($first !== $usLocale || $first !== $arLocale) {
                    $failures[] = "CarbonImmutable::{$name}() gave a result that changed with the ambient locale";
                } elseif ($first !== $altWeekend) {
                    $failures[] = "CarbonImmutable::{$name}() gave a result that changed with global weekend days";
                } elseif (isReturnedCarbonObject($result) && ! $returnedObjectTested) {
                    $returnedObjectTested = true;
                    $failures = [...$failures, ...verifyReturnedObject(
                        static fn (): object => $subject->{$name}(...$arguments),
                        "CarbonImmutable::{$name}()",
                        $denylist,
                        $clock1,
                        $clock2,
                        [$result::class => true],
                        $testedOnReturnedObjects,
                    )];
                }
            }
        }

        if (! $called) {
            $failures[] = "no argument set in verify.php can call CarbonImmutable::{$name}(), so it is not proved";
        }
    }

    // Prove every non-forbidden documented CarbonImmutable @property is clock- and locale-invariant.
    $docProperties = [];

    foreach ([CarbonImmutable::class, CarbonInterface::class] as $class) {
        preg_match_all('/@property(?:-read)?\s+\S+\s+\$(\w+)/', (string) (new ReflectionClass($class))->getDocComment(), $match);

        foreach ($match[1] as $prop) {
            $docProperties[$prop] = true;
        }
    }

    foreach (array_keys($docProperties) as $prop) {
        if (isset($deniedProperties[$prop])) {
            continue;
        }

        try {
            CarbonImmutable::setTestNow($clock1);
            CarbonImmutable::setLocale('en');
            $p1 = comparable($a->locale('en')->{$prop});
            CarbonImmutable::setTestNow($clock2);
            $p2 = comparable($a->locale('en')->{$prop});
            CarbonImmutable::setTestNow($clock1);
            CarbonImmutable::setLocale('en_US');
            $p3 = comparable($a->locale('en_US')->{$prop});
            CarbonImmutable::setLocale('ar');
            $p4 = comparable($a->locale('ar')->{$prop});
        } catch (Throwable) {
            continue;
        } finally {
            CarbonImmutable::setTestNow();
            CarbonImmutable::setLocale('en');
        }

        $testedProperties++;

        if ($p1 !== $p2) {
            $failures[] = "CarbonImmutable::\${$prop} changed with the system clock. Add it to ddd.clock.property in phpstan.neon";
        } elseif ($p1 !== $p3 || $p1 !== $p4) {
            $failures[] = "CarbonImmutable::\${$prop} changed with the ambient locale. Add it to ddd.clock.property in phpstan.neon";
        }
    }

    restore_error_handler();

    foreach (array_unique($failures) as $failure) {
        echo "  FAILED  {$failure}\n";
    }

    if ($failures === []) {
        echo '  passed  carbon allowlist determinism ('.count($patterns).' patterns permit '.count($permitted).' methods; '.$testedProperties.' properties; '.count($testedOnReturnedObjects)." methods of returned objects; clock + locale + weekend invariant)\n";
    }

    return count(array_unique($failures));
}

$php = escapeshellarg(PHP_BINARY);

$checks = [
    'pest' => "COLUMNS=300 {$php} vendor/bin/pest tests/Unit/ArchitectureTest.php --colors=never",
    'phpstan' => "{$php} vendor/bin/phpstan analyse --no-progress --error-format=json --memory-limit=1G",
];

$failures = 0;

echo "Clean tree\n";

foreach ([
    'pest (all tests)' => "COLUMNS=300 {$php} vendor/bin/pest --colors=never",
    'phpstan' => $checks['phpstan'],
] as $name => $command) {
    [$exitCode, $output] = run($command);

    if ($exitCode === 0) {
        echo "  passed  {$name}\n";

        continue;
    }

    echo "  FAILED  {$name}\n{$output}\n";
    exit(1);
}

$failures += verifyCarbonAllowlistClockInvariance();

echo "\nPlanted violations\n";

$files = glob(__DIR__.'/violations/*.php') ?: [];
sort($files);

if (count($files) < MIN_VIOLATION_FILES) {
    echo '  FAILED  expected at least '.MIN_VIOLATION_FILES.' planted violation files, found '.count($files)."\n";
    exit(1);
}

// The legacy list is optional. When it does not exist, a control that writes it removes it again.
$legacyList = is_file(LEGACY_LIST) ? (string) file_get_contents(LEGACY_LIST) : null;

foreach ($files as $file) {
    $name = basename($file);
    $headers = headers($file);
    $expect = $headers['expect'] ?? 'fail';
    $check = $headers['check'] ?? '';
    $plant = $headers['plant'] ?? '';
    $rule = $headers['rule'] ?? $name;
    $underPlantRoot = array_filter(PLANT_ROOTS, static fn (string $root): bool => str_starts_with($plant, $root)) !== [];

    if (! isset($checks[$check]) || ! $underPlantRoot || str_contains($plant, '..') || ($expect === 'fail' && ! isset($headers['by']))) {
        echo "  INVALID {$name}: it needs plant (under ".implode(', ', PLANT_ROOTS).'), check, and (for expect: fail) by headers'."\n";
        $failures++;

        continue;
    }

    $target = __DIR__.'/'.$plant;

    if (file_exists($target)) {
        echo "  INVALID {$name}: {$plant} already exists\n";
        $failures++;

        continue;
    }

    $created = [];

    for ($directory = dirname($target); ! is_dir($directory); $directory = dirname($directory)) {
        $created[] = $directory;
    }

    if ($created !== []) {
        mkdir(dirname($target), recursive: true);
    }

    copy($file, $target);

    if (isset($headers['legacy'])) {
        $paths = array_map(trim(...), explode(',', $headers['legacy']));
        file_put_contents(LEGACY_LIST, "<?php\n\ndeclare(strict_types=1);\n\nreturn ".var_export($paths, true).";\n");
    }

    try {
        [$exitCode, $output] = run($checks[$check]);
    } finally {
        unlink($target);

        foreach ($created as $directory) {
            rmdir($directory);
        }

        if (isset($headers['legacy']) && $legacyList !== null) {
            file_put_contents(LEGACY_LIST, $legacyList);
        } elseif (isset($headers['legacy'])) {
            unlink(LEGACY_LIST);
        }
    }

    if ($expect === 'pass') {
        $ok = $exitCode === 0;
        $result = $ok ? 'allowed' : 'WRONGLY REPORTED';
    } else {
        $ok = $exitCode !== 0 && reportedBy($check, $output, $headers['by'], $plant, $headers['detail'] ?? null);
        $result = $ok ? 'caught ' : 'MISSED ';
    }

    echo "  {$result} [{$check}] {$rule}\n";

    if (! $ok) {
        $failures++;
        echo '          expected '.($expect === 'pass' ? 'the check to pass' : "a failure reported by \"{$headers['by']}\"")."\n";
        echo preg_replace('/^/m', '          | ', $output)."\n";
    }
}

echo "\n".count($files).' planted files, '.$failures." wrong results\n";

exit($failures === 0 ? 0 : 1);
