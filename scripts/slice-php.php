<?php
declare(strict_types=1);

/**
 * Zero-daemon PHP/Laravel context slicer (PL-2 R-4).
 * Reads a single bounded JSON request on stdin and emits one bounded JSON SliceEnvelope
 * (<= 8 entries, <= 8 callers/entry, <= 64 KiB) on stdout.
 *
 * Uses PHP's native tokenizer (`token_get_all`) for exact half-open byte spans plus
 * Blade/route/Livewire indexing. NEVER loads untrusted project `vendor/autoload.php`.
 */

const MAX_ITEMS = 8;
const MAX_CALLERS = 8;
const MAX_OUTPUT_BYTES = 65536;
const DEFAULT_TIMEOUT_MS = 5000;

$stdin = stream_get_contents(STDIN);
if ($stdin === false || trim($stdin) === '') {
    fwrite(STDERR, "slice-php.php: empty stdin request\n");
    exit(2);
}

$req = json_decode($stdin, true);
if (!is_array($req)) {
    fwrite(STDERR, "slice-php.php: invalid JSON request\n");
    exit(2);
}

$root = isset($req['root']) && is_string($req['root']) ? rtrim($req['root'], '/') : getcwd();
$query = isset($req['query']) && is_string($req['query']) ? trim($req['query']) : '';
$registeredCases = isset($req['registeredCases']) && is_array($req['registeredCases'])
    ? array_values(array_filter($req['registeredCases'], 'is_string'))
    : [];
$trackedFiles = isset($req['trackedFiles']) && is_array($req['trackedFiles'])
    ? array_values(array_filter($req['trackedFiles'], 'is_string'))
    : null;
$timeoutMs = isset($req['timeoutMs']) && is_int($req['timeoutMs'])
    ? min(DEFAULT_TIMEOUT_MS, max(100, $req['timeoutMs']))
    : DEFAULT_TIMEOUT_MS;
$deadlineSec = microtime(true) + ($timeoutMs / 1000.0);

if ($root === false || !is_dir($root)) {
    fwrite(STDERR, "slice-php.php: invalid root directory\n");
    exit(2);
}

$realRoot = realpath($root);
if ($realRoot === false || !is_dir($realRoot)) {
    fwrite(STDERR, "slice-php.php: unable to resolve root directory\n");
    exit(2);
}
$realRoot = rtrim($realRoot, '/');

function checkDeadline(float $deadlineSec): void {
    if (microtime(true) > $deadlineSec) {
        fwrite(STDERR, "slice-php.php: timed out\n");
        exit(124);
    }
}

function gitBlobSha1(string $bytes): string {
    return sha1('blob ' . strlen($bytes) . "\0" . $bytes);
}

/**
 * Validates that every path component from $realRoot down to $norm is free of symlinks,
 * stays inside $realRoot, has only directories for parents, and ends at a regular file.
 */
function isRegularWithinRoot(string $realRoot, string $norm): bool {
    if ($norm === '' || str_starts_with($norm, '/') || str_contains($norm, "\0")) {
        return false;
    }
    $parts = explode('/', $norm);
    $cur = $realRoot;
    $lastIdx = count($parts) - 1;
    foreach ($parts as $idx => $seg) {
        if ($seg === '' || $seg === '.' || $seg === '..') {
            return false;
        }
        $cur .= '/' . $seg;
        $st = @lstat($cur);
        if ($st === false) {
            return false;
        }
        $mode = $st['mode'] & 0170000;
        if ($mode === 0120000) {
            // Symlink at any segment is forbidden!
            return false;
        }
        if ($idx < $lastIdx) {
            if ($mode !== 0040000) {
                return false;
            }
        } else {
            if ($mode !== 0100000) {
                return false;
            }
        }
    }
    $resolved = realpath($cur);
    if ($resolved === false) {
        return false;
    }
    return str_starts_with($resolved, $realRoot . '/');
}

function collectFiles(string $realRoot, ?array $trackedFiles, float $deadlineSec): array {
    $files = [];
    if ($trackedFiles !== null) {
        foreach ($trackedFiles as $rel) {
            checkDeadline($deadlineSec);
            $norm = preg_replace('#^\./+#', '', str_replace('\\', '/', $rel));
            if ($norm !== null && isRegularWithinRoot($realRoot, $norm)) {
                $files[] = $norm;
            }
        }
        sort($files, SORT_STRING);
        return array_values(array_unique($files));
    }

    $walk = static function (string $absDir, string $relPrefix) use (&$walk, &$files, $realRoot, $deadlineSec): void {
        checkDeadline($deadlineSec);
        $entries = @scandir($absDir);
        if ($entries === false) {
            return;
        }
        sort($entries, SORT_STRING);
        foreach ($entries as $entry) {
            if ($entry === '.' || $entry === '..') {
                continue;
            }
            if ($relPrefix === '' && ($entry === '.git' || $entry === 'vendor' || $entry === 'node_modules')) {
                continue;
            }
            $full = $absDir . '/' . $entry;
            $st = @lstat($full);
            if ($st === false) {
                continue;
            }
            $mode = $st['mode'] & 0170000;
            if ($mode === 0120000) {
                continue;
            }
            $rel = $relPrefix === '' ? $entry : ($relPrefix . '/' . $entry);
            if ($mode === 0040000) {
                $walk($full, $rel);
            } elseif ($mode === 0100000) {
                $files[] = $rel;
            }
        }
    };

    $walk($realRoot, '');
    sort($files, SORT_STRING);
    return $files;
}

/** Parses Composer PSR-4 (autoload + autoload-dev) and classmap roots if composer.json exists. */
function readComposerMaps(string $realRoot): array {
    if (!isRegularWithinRoot($realRoot, 'composer.json')) {
        return ['psr4' => [], 'classmap' => []];
    }
    $decoded = json_decode((string) file_get_contents($realRoot . '/composer.json'), true);
    if (!is_array($decoded)) {
        return ['psr4' => [], 'classmap' => []];
    }
    $psr4 = [];
    foreach (['autoload', 'autoload-dev'] as $section) {
        if (isset($decoded[$section]['psr-4']) && is_array($decoded[$section]['psr-4'])) {
            foreach ($decoded[$section]['psr-4'] as $ns => $dirs) {
                $dirList = is_array($dirs) ? $dirs : [$dirs];
                foreach ($dirList as $d) {
                    if (is_string($d)) {
                        $psr4[$ns][] = rtrim($d, '/') . '/';
                    }
                }
            }
        }
    }
    $classmap = [];
    foreach (['autoload', 'autoload-dev'] as $section) {
        if (isset($decoded[$section]['classmap']) && is_array($decoded[$section]['classmap'])) {
            foreach ($decoded[$section]['classmap'] as $d) {
                if (is_string($d)) {
                    $classmap[] = rtrim($d, '/');
                }
            }
        }
    }
    return ['psr4' => $psr4, 'classmap' => $classmap];
}

/** Resolves a PHP class reference against the current namespace and file-level `use` import map. */
function resolvePhpClassName(string $raw, string $namespace, array $importMap): string {
    $trimmed = trim($raw);
    if ($trimmed === '') {
        return '';
    }
    if (str_starts_with($trimmed, '\\')) {
        return ltrim($trimmed, '\\');
    }
    $slashPos = strpos($trimmed, '\\');
    if ($slashPos === false) {
        if (isset($importMap[$trimmed])) {
            return $importMap[$trimmed];
        }
        return $namespace !== '' ? ($namespace . '\\' . $trimmed) : $trimmed;
    }
    $head = substr($trimmed, 0, $slashPos);
    $tail = substr($trimmed, $slashPos + 1);
    if (isset($importMap[$head])) {
        return $importMap[$head] . '\\' . $tail;
    }
    return $namespace !== '' ? ($namespace . '\\' . $trimmed) : $trimmed;
}

/** Parses file-level PHP `use` clause(s) into alias => FQCN entries. */
function parseUseClause(string $clause, array &$importMap): void {
    $clause = trim($clause);
    // Skip `use function ...` and `use const ...`
    if (preg_match('/^(?:function|const)\s+/i', $clause)) {
        return;
    }
    // Group use: `App\Http\{Alpha, Sub\Beta as B}`
    if (preg_match('/^([A-Za-z0-9_\\\\]+\\\\)\{([^}]+)\}$/', $clause, $gm)) {
        $prefix = ltrim($gm[1], '\\');
        foreach (explode(',', $gm[2]) as $part) {
            $part = trim($part);
            if ($part === '' || preg_match('/^(?:function|const)\s+/i', $part)) {
                continue;
            }
            if (preg_match('/^([A-Za-z0-9_\\\\]+)\s+as\s+([A-Za-z0-9_]+)$/i', $part, $am)) {
                $importMap[$am[2]] = $prefix . ltrim($am[1], '\\');
            } else {
                $fqcn = $prefix . ltrim($part, '\\');
                $short = basename(str_replace('\\', '/', $fqcn));
                $importMap[$short] = $fqcn;
            }
        }
        return;
    }
    // Single or comma-separated use: `App\A, App\B as C`
    foreach (explode(',', $clause) as $part) {
        $part = trim($part);
        if ($part === '') {
            continue;
        }
        if (preg_match('/^([A-Za-z0-9_\\\\]+)\s+as\s+([A-Za-z0-9_]+)$/i', $part, $am)) {
            $importMap[$am[2]] = ltrim($am[1], '\\');
        } else {
            $fqcn = ltrim($part, '\\');
            $short = basename(str_replace('\\', '/', $fqcn));
            $importMap[$short] = $fqcn;
        }
    }
}

/**
 * Extracts PHP declarations (classes, traits, interfaces, methods, top-level functions)
 * with exact half-open UTF-8 byte spans using PHP's native tokenizer (`token_get_all`).
 * Isolates anonymous classes on a scope stack and resolves `use` imports for routes/Livewire.
 */
function indexPhpFile(string $relPath, string $bytes): array {
    $blobSha = gitBlobSha1($bytes);
    $tokens = @token_get_all($bytes);
    $offset = 0;
    $tokenStream = [];
    foreach ($tokens as $tok) {
        if (is_array($tok)) {
            $tokenStream[] = ['id' => $tok[0], 'text' => $tok[1], 'start' => $offset, 'end' => $offset + strlen($tok[1])];
            $offset += strlen($tok[1]);
        } else {
            $tokenStream[] = ['id' => null, 'text' => $tok, 'start' => $offset, 'end' => $offset + strlen($tok)];
            $offset += strlen($tok);
        }
    }

    $namespace = '';
    $importMap = [];
    $declarations = [];
    $traits = [];
    $calls = [];
    $routes = [];
    $livewire = [];

    $count = count($tokenStream);
    $braceDepth = 0;
    /** @var array<int, array{kind: string, fqcn: ?string, depth: int}> */
    $classStack = [];

    $nextSignificant = static function (int $idx) use ($tokenStream, $count): int {
        for ($j = $idx; $j < $count; $j++) {
            $id = $tokenStream[$j]['id'];
            if ($id !== T_WHITESPACE && $id !== T_COMMENT && $id !== T_DOC_COMMENT) {
                return $j;
            }
        }
        return -1;
    };

    $prevSignificant = static function (int $idx) use ($tokenStream): int {
        for ($j = $idx; $j >= 0; $j--) {
            $id = $tokenStream[$j]['id'];
            if ($id !== T_WHITESPACE && $id !== T_COMMENT && $id !== T_DOC_COMMENT) {
                return $j;
            }
        }
        return -1;
    };

    $findBlockEnd = static function (int $startIdx) use ($tokenStream, $count): int {
        $depth = 0;
        $seenOpen = false;
        for ($j = $startIdx; $j < $count; $j++) {
            $txt = $tokenStream[$j]['text'];
            if ($txt === '{') {
                $depth++;
                $seenOpen = true;
            } elseif ($txt === '}') {
                $depth--;
                if ($seenOpen && $depth === 0) {
                    return $tokenStream[$j]['end'];
                }
            } elseif ($txt === ';' && !$seenOpen) {
                return $tokenStream[$j]['end'];
            }
        }
        return $tokenStream[$count - 1]['end'] ?? 0;
    };

    for ($i = 0; $i < $count; $i++) {
        $tok = $tokenStream[$i];
        $id = $tok['id'];
        $text = $tok['text'];

        if ($text === '{') {
            $braceDepth++;
        } elseif ($text === '}') {
            $braceDepth--;
            while (count($classStack) > 0 && $classStack[count($classStack) - 1]['depth'] > $braceDepth) {
                array_pop($classStack);
            }
        }

        $topClass = count($classStack) > 0 ? $classStack[count($classStack) - 1] : null;

        if ($id === T_NAMESPACE) {
            // Skip namespace-relative name like `namespace\Foo`
            $nxt = $nextSignificant($i + 1);
            if ($nxt >= 0 && $tokenStream[$nxt]['text'] === '\\') {
                continue;
            }
            $nsParts = [];
            for ($j = $i + 1; $j < $count; $j++) {
                if ($tokenStream[$j]['text'] === ';' || $tokenStream[$j]['text'] === '{') {
                    break;
                }
                if ($tokenStream[$j]['id'] !== T_WHITESPACE && $tokenStream[$j]['id'] !== T_COMMENT && $tokenStream[$j]['id'] !== T_DOC_COMMENT) {
                    $nsParts[] = $tokenStream[$j]['text'];
                }
            }
            $namespace = trim(implode('', $nsParts), '\\');
        } elseif ($id === T_USE) {
            // Skip closure `function () use ($x)`
            $nxt = $nextSignificant($i + 1);
            if ($nxt >= 0 && $tokenStream[$nxt]['text'] === '(') {
                continue;
            }
            $useText = '';
            for ($j = $i + 1; $j < $count; $j++) {
                if ($tokenStream[$j]['text'] === ';') {
                    break;
                }
                if ($tokenStream[$j]['id'] !== T_COMMENT && $tokenStream[$j]['id'] !== T_DOC_COMMENT) {
                    $useText .= $tokenStream[$j]['text'];
                }
            }
            $useText = trim($useText);
            if ($topClass !== null) {
                $traits[] = $useText;
            } else {
                parseUseClause($useText, $importMap);
            }
        } elseif ($id === T_CLASS || $id === T_INTERFACE || $id === T_TRAIT) {
            // Skip `Foo::class`!
            $prevIdx = $prevSignificant($i - 1);
            if ($prevIdx >= 0 && $tokenStream[$prevIdx]['id'] === T_DOUBLE_COLON) {
                continue;
            }
            $nameIdx = $nextSignificant($i + 1);
            // Anonymous class: `new class { ... }`, `new class($x) { ... }`, `new class extends Foo { ... }`, `new readonly class { ... }`
            $isAnonymous = ($id === T_CLASS) && ($nameIdx < 0 || $tokenStream[$nameIdx]['id'] !== T_STRING);
            if ($isAnonymous) {
                $classStack[] = [
                    'kind' => 'anonymous',
                    'fqcn' => null,
                    'depth' => $braceDepth + 1,
                ];
            } elseif ($nameIdx >= 0 && $tokenStream[$nameIdx]['id'] === T_STRING) {
                $short = $tokenStream[$nameIdx]['text'];
                $fqcn = $namespace !== '' ? ($namespace . '\\' . $short) : $short;
                $endByte = $findBlockEnd($nameIdx);
                $classStack[] = [
                    'kind' => 'named',
                    'fqcn' => $fqcn,
                    'depth' => $braceDepth + 1,
                ];
                $declarations[] = [
                    'kind' => $id === T_TRAIT ? 'trait' : ($id === T_INTERFACE ? 'interface' : 'class'),
                    'shortName' => $short,
                    'ownerFqcn' => null,
                    'qualifiedSymbol' => $fqcn,
                    'path' => $relPath,
                    'blobSha' => $blobSha,
                    'byteSpan' => [$tok['start'], $endByte],
                ];
            }
        } elseif ($id === T_FUNCTION) {
            $nameIdx = $nextSignificant($i + 1);
            if ($nameIdx >= 0 && $tokenStream[$nameIdx]['text'] === '&') {
                $nameIdx = $nextSignificant($nameIdx + 1);
            }
            if ($nameIdx >= 0 && $tokenStream[$nameIdx]['id'] === T_STRING) {
                // NEVER attribute methods inside an anonymous class to any enclosing named class!
                if ($topClass !== null && $topClass['kind'] === 'anonymous') {
                    continue;
                }
                $fnName = $tokenStream[$nameIdx]['text'];
                $ownerFqcn = ($topClass !== null && $topClass['kind'] === 'named') ? $topClass['fqcn'] : null;
                $qual = $ownerFqcn !== null
                    ? ($ownerFqcn . '::' . $fnName)
                    : ($namespace !== '' ? ($namespace . '\\' . $fnName) : $fnName);
                $endByte = $findBlockEnd($nameIdx);
                $declarations[] = [
                    'kind' => $ownerFqcn !== null ? 'method' : 'function',
                    'shortName' => $fnName,
                    'ownerFqcn' => $ownerFqcn,
                    'qualifiedSymbol' => $qual,
                    'path' => $relPath,
                    'blobSha' => $blobSha,
                    'byteSpan' => [$tok['start'], $endByte],
                ];
            }
        } elseif ($id === T_STRING) {
            // Direct method/static calls: Foo::bar( or ->bar(
            $nextIdx = $nextSignificant($i + 1);
            if ($nextIdx >= 0 && $tokenStream[$nextIdx]['text'] === '(') {
                $prevIdx = $prevSignificant($i - 1);
                if ($prevIdx >= 0 && ($tokenStream[$prevIdx]['id'] === T_DOUBLE_COLON || $tokenStream[$prevIdx]['id'] === T_OBJECT_OPERATOR)) {
                    $callerFqcn = ($topClass !== null && $topClass['kind'] === 'named') ? $topClass['fqcn'] : null;
                    $calls[] = [
                        'callee' => $text,
                        'path' => $relPath,
                        'blobSha' => $blobSha,
                        'qualifiedSymbol' => $callerFqcn,
                        'byteSpan' => [$tok['start'], $tokenStream[$nextIdx]['end']],
                    ];
                }
            }
        }
    }

    // Literal Route handlers: Route::get('/path', [Controller::class, 'method'])
    if (preg_match_all('/Route::(?:get|post|put|patch|delete|any)\s*\([^;]*?\[\s*([A-Za-z0-9_\\\\]+)::class\s*,\s*[\'"]([A-Za-z0-9_]+)[\'"]\s*\]/m', $bytes, $m, PREG_OFFSET_CAPTURE)) {
        foreach ($m[0] as $k => $fullMatch) {
            $rawCtrl = $m[1][$k][0];
            $ctrlFqcn = resolvePhpClassName($rawCtrl, $namespace, $importMap);
            $routes[] = [
                'controller' => $rawCtrl,
                'controllerFqcn' => ltrim($ctrlFqcn, '\\'),
                'method' => $m[2][$k][0],
                'path' => $relPath,
                'blobSha' => $blobSha,
                'byteSpan' => [$fullMatch[1], $fullMatch[1] + strlen($fullMatch[0])],
            ];
        }
    }

    // Literal Route string handlers: Route::get('/path', 'Controller@method')
    if (preg_match_all('/Route::(?:get|post|put|patch|delete|any)\s*\([^;]*?[\'"]([A-Za-z0-9_\\\\]+)@([A-Za-z0-9_]+)[\'"]/m', $bytes, $m, PREG_OFFSET_CAPTURE)) {
        foreach ($m[0] as $k => $fullMatch) {
            $rawCtrl = $m[1][$k][0];
            $ctrlFqcn = resolvePhpClassName($rawCtrl, $namespace, $importMap);
            $routes[] = [
                'controller' => $rawCtrl,
                'controllerFqcn' => ltrim($ctrlFqcn, '\\'),
                'method' => $m[2][$k][0],
                'path' => $relPath,
                'blobSha' => $blobSha,
                'byteSpan' => [$fullMatch[1], $fullMatch[1] + strlen($fullMatch[0])],
            ];
        }
    }

    // Livewire registrations: Livewire::component('alias', ComponentClass::class)
    if (preg_match_all('/Livewire::component\s*\(\s*[\'"]([A-Za-z0-9._-]+)[\'"]\s*,\s*([A-Za-z0-9_\\\\]+)::class\s*\)/m', $bytes, $m, PREG_OFFSET_CAPTURE)) {
        foreach ($m[0] as $k => $fullMatch) {
            $rawClass = $m[2][$k][0];
            $classFqcn = resolvePhpClassName($rawClass, $namespace, $importMap);
            $livewire[] = [
                'alias' => $m[1][$k][0],
                'class' => $rawClass,
                'classFqcn' => ltrim($classFqcn, '\\'),
                'path' => $relPath,
                'blobSha' => $blobSha,
                'byteSpan' => [$fullMatch[1], $fullMatch[1] + strlen($fullMatch[0])],
            ];
        }
    }

    return [
        'blobSha' => $blobSha,
        'declarations' => $declarations,
        'traits' => $traits,
        'calls' => $calls,
        'routes' => $routes,
        'livewire' => $livewire,
    ];
}

function indexBladeFile(string $relPath, string $bytes): array {
    $blobSha = gitBlobSha1($bytes);
    $actions = [];
    $livewireRefs = [];
    $dynamicTargets = [];

    // Static Blade Livewire actions: wire:click="approve" or wire:submit.prevent="save"
    if (preg_match_all('/wire:(?:click|submit|change|keydown)(?:\.[a-z0-9_-]+)*\s*=\s*"([^"]+)"/i', $bytes, $m, PREG_OFFSET_CAPTURE)) {
        foreach ($m[1] as $k => $val) {
            $expr = trim($val[0]);
            $span = [$m[0][$k][1], $m[0][$k][1] + strlen($m[0][$k][0])];
            if (str_contains($expr, '{{') || str_contains($expr, '$')) {
                $dynamicTargets[] = [
                    'symbol' => $expr,
                    'reason' => 'dynamic Blade wire action target cannot be resolved statically',
                    'path' => $relPath,
                    'byteSpan' => $span,
                ];
            } else {
                $method = preg_replace('/\(.*\)$/', '', $expr);
                $actions[] = [
                    'callee' => $method,
                    'path' => $relPath,
                    'blobSha' => $blobSha,
                    'qualifiedSymbol' => 'blade:' . $relPath,
                    'byteSpan' => $span,
                ];
            }
        }
    }

    // Static Livewire Blade tag or directive: <livewire:alias ...> or @livewire('alias')
    if (preg_match_all('/<livewire:([A-Za-z0-9._-]+)\b[^>]*>|@livewire\s*\(\s*[\'"]([A-Za-z0-9._-]+)[\'"]/i', $bytes, $m, PREG_OFFSET_CAPTURE)) {
        foreach ($m[0] as $k => $fullMatch) {
            $alias = $m[1][$k][0] !== '' ? $m[1][$k][0] : $m[2][$k][0];
            if ($alias !== '') {
                $livewireRefs[] = [
                    'alias' => $alias,
                    'path' => $relPath,
                    'blobSha' => $blobSha,
                    'byteSpan' => [$fullMatch[1], $fullMatch[1] + strlen($fullMatch[0])],
                ];
            }
        }
    }

    // Dynamic Blade components or includes: <x-dynamic-component :component="$var" /> or @include($var)
    if (preg_match_all('/<x-dynamic-component\b[^>]*>|@include\s*\(\s*\$[A-Za-z0-9_> -]+/i', $bytes, $m, PREG_OFFSET_CAPTURE)) {
        foreach ($m[0] as $match) {
            $dynamicTargets[] = [
                'symbol' => trim($match[0]),
                'reason' => 'dynamic Blade component/include target retains explicit uncertainty',
                'path' => $relPath,
                'byteSpan' => [$match[1], $match[1] + strlen($match[0])],
            ];
        }
    }

    return ['actions' => $actions, 'livewireRefs' => $livewireRefs, 'dynamicTargets' => $dynamicTargets];
}

/** Computes shared directory-segment proximity between a source file and a test file. */
function pathProximityScore(string $srcPath, string $testPath): int {
    $stripRoots = static function (string $p, array $prefixes): array {
        $dir = dirname($p);
        if ($dir === '.' || $dir === '') {
            return [];
        }
        $segs = array_values(array_filter(explode('/', strtolower($dir)), static fn ($s) => $s !== ''));
        while (count($segs) > 0 && in_array($segs[0], $prefixes, true)) {
            array_shift($segs);
        }
        return $segs;
    };

    $srcSegs = $stripRoots($srcPath, ['app', 'src', 'lib']);
    $testSegs = $stripRoots($testPath, ['tests', 'test', 'feature', 'unit']);
    $sharedPrefix = 0;
    $limit = min(count($srcSegs), count($testSegs));
    for ($i = 0; $i < $limit; $i++) {
        if ($srcSegs[$i] === $testSegs[$i]) {
            $sharedPrefix++;
        } else {
            break;
        }
    }
    $sharedAny = count(array_intersect($srcSegs, $testSegs));
    return ($sharedPrefix * 10) + ($sharedAny * 5);
}

$files = collectFiles($realRoot, $trackedFiles, $deadlineSec);
$composerMaps = readComposerMaps($realRoot);

$fileHashes = [];
$allDeclarations = [];
$allCalls = [];
$allRoutes = [];
$allLivewire = [];
$allBladeLivewireRefs = [];
$unresolved = [];
$testFiles = [];

foreach ($files as $rel) {
    checkDeadline($deadlineSec);
    $full = $realRoot . '/' . $rel;
    $bytes = (string) file_get_contents($full);
    $blobSha = gitBlobSha1($bytes);
    $fileHashes[] = [$rel, $blobSha];

    $isTest = str_contains(strtolower($rel), 'test');
    if ($isTest) {
        $testFiles[$rel] = ['bytes' => $bytes, 'blobSha' => $blobSha];
    }

    if (str_ends_with($rel, '.blade.php')) {
        $blade = indexBladeFile($rel, $bytes);
        foreach ($blade['actions'] as $a) {
            $allCalls[] = $a;
        }
        foreach ($blade['livewireRefs'] as $ref) {
            $allBladeLivewireRefs[] = $ref;
        }
        foreach ($blade['dynamicTargets'] as $d) {
            $unresolved[] = $d;
        }
    } elseif (str_ends_with($rel, '.php')) {
        $indexed = indexPhpFile($rel, $bytes);
        foreach ($indexed['declarations'] as $decl) {
            $allDeclarations[] = $decl;
        }
        foreach ($indexed['calls'] as $call) {
            $allCalls[] = $call;
        }
        foreach ($indexed['routes'] as $route) {
            $allRoutes[] = $route;
        }
        foreach ($indexed['livewire'] as $lw) {
            $allLivewire[] = $lw;
        }
    }
}

$treeDigest = hash('sha256', json_encode(['version' => 1, 'files' => $fileHashes, 'psr4' => $composerMaps['psr4']]));

// Match declarations against query (supporting exact FQN, Class::method, or bare symbol).
$matchedDecls = [];
foreach ($allDeclarations as $decl) {
    if ($query === '') {
        $matchedDecls[] = $decl;
        continue;
    }
    $q = ltrim($query, '\\');
    $fq = ltrim($decl['qualifiedSymbol'], '\\');
    if (
        $fq === $q
        || str_ends_with($fq, '\\' . $q)
        || $decl['shortName'] === $q
    ) {
        $matchedDecls[] = $decl;
    }
}

usort($matchedDecls, static function (array $a, array $b): int {
    return strcmp($a['path'] . ':' . $a['qualifiedSymbol'], $b['path'] . ':' . $b['qualifiedSymbol']);
});

$truncated = count($matchedDecls) > MAX_ITEMS;
$selectedDecls = array_slice($matchedDecls, 0, MAX_ITEMS);

// Same-named bare methods across multiple declarations MUST mark resolution = 'possible' and record ambiguity!
$isAmbiguousBareQuery = ($query !== '' && !str_contains($query, '::') && !str_contains($query, '\\') && count($matchedDecls) > 1);
if ($isAmbiguousBareQuery) {
    $unresolved[] = [
        'symbol' => $query,
        'reason' => 'ambiguous bare symbol matched ' . count($matchedDecls) . ' declarations',
        'path' => null,
        'byteSpan' => null,
    ];
}

if ($query !== '' && count($matchedDecls) === 0) {
    $unresolved[] = [
        'symbol' => $query,
        'reason' => 'no static declaration matched query',
        'path' => null,
        'byteSpan' => null,
    ];
}

// Rank nearest test for a declaration: registered case -> direct symbol -> stem + directory proximity -> lexical tie-break.
$findNearestTest = static function (array $decl) use ($testFiles, $registeredCases): ?array {
    if (count($testFiles) === 0) {
        return null;
    }
    $candidates = [];
    $baseStem = preg_replace('/\.php$/', '', basename($decl['path']));
    foreach ($testFiles as $tPath => $info) {
        $score = 0;
        $hasRegisteredCase = 0;
        $hasDirectSymbol = 0;
        $hasStemMatch = 0;
        $matchOffset = 0;
        foreach ($registeredCases as $caseId) {
            if (str_contains($info['bytes'], $caseId)) {
                $hasRegisteredCase = 1;
                $pos = strpos($info['bytes'], $caseId);
                if ($pos !== false) {
                    $matchOffset = $pos;
                }
                break;
            }
        }
        if (str_contains($info['bytes'], $decl['shortName'])) {
            $hasDirectSymbol = 1;
            $pos = strpos($info['bytes'], $decl['shortName']);
            if ($pos !== false && $matchOffset === 0) {
                $matchOffset = $pos;
            }
        }
        if ($baseStem !== '' && str_contains(basename($tPath), $baseStem)) {
            $hasStemMatch = 1;
        }
        $prox = pathProximityScore($decl['path'], $tPath);
        if ($hasRegisteredCase > 0 || $hasDirectSymbol > 0 || $hasStemMatch > 0 || $prox > 0) {
            $candidates[] = [
                'rank' => [$hasRegisteredCase, $hasDirectSymbol, $hasStemMatch, $prox],
                'path' => $tPath,
                'blobSha' => $info['blobSha'],
                'byteSpan' => [$matchOffset, min(strlen($info['bytes']), $matchOffset + 256)],
            ];
        }
    }
    if (count($candidates) === 0) {
        return null;
    }
    usort($candidates, static function (array $a, array $b): int {
        for ($i = 0; $i < 4; $i++) {
            if ($a['rank'][$i] !== $b['rank'][$i]) {
                return $b['rank'][$i] <=> $a['rank'][$i];
            }
        }
        return strcmp($a['path'], $b['path']);
    });
    $best = $candidates[0];
    return [
        'path' => $best['path'],
        'blobSha' => $best['blobSha'],
        'qualifiedSymbol' => null,
        'byteSpan' => $best['byteSpan'],
    ];
};

$items = [];
foreach ($selectedDecls as $decl) {
    $callers = [];
    foreach ($allCalls as $call) {
        if ($call['callee'] === $decl['shortName']) {
            $callers[] = [
                'path' => $call['path'],
                'blobSha' => $call['blobSha'],
                'qualifiedSymbol' => $call['qualifiedSymbol'],
                'byteSpan' => $call['byteSpan'],
            ];
        }
    }

    // Qualified Route matching: ONLY attach when BOTH controller FQCN and method name match!
    if ($decl['kind'] === 'method' && $decl['ownerFqcn'] !== null) {
        $ownerFqcn = ltrim($decl['ownerFqcn'], '\\');
        foreach ($allRoutes as $route) {
            if ($route['method'] === $decl['shortName'] && $route['controllerFqcn'] === $ownerFqcn) {
                $callers[] = [
                    'path' => $route['path'],
                    'blobSha' => $route['blobSha'],
                    'qualifiedSymbol' => 'route:' . $route['controllerFqcn'] . '::' . $route['method'],
                    'byteSpan' => $route['byteSpan'],
                ];
            }
        }
    }

    // Livewire component registration + Blade `<livewire:alias>`/`@livewire('alias')` propagation!
    if ($decl['kind'] === 'class') {
        $declFqcn = ltrim($decl['qualifiedSymbol'], '\\');
        $registeredAliases = [];
        foreach ($allLivewire as $lw) {
            if ($lw['classFqcn'] === $declFqcn) {
                $registeredAliases[$lw['alias']] = true;
                $callers[] = [
                    'path' => $lw['path'],
                    'blobSha' => $lw['blobSha'],
                    'qualifiedSymbol' => 'livewire:' . $lw['alias'],
                    'byteSpan' => $lw['byteSpan'],
                ];
            }
        }
        if (count($registeredAliases) > 0) {
            foreach ($allBladeLivewireRefs as $ref) {
                if (isset($registeredAliases[$ref['alias']])) {
                    $callers[] = [
                        'path' => $ref['path'],
                        'blobSha' => $ref['blobSha'],
                        'qualifiedSymbol' => 'livewire-view:' . $ref['alias'],
                        'byteSpan' => $ref['byteSpan'],
                    ];
                }
            }
        }
    }

    usort($callers, static function (array $a, array $b): int {
        return strcmp($a['path'] . ':' . $a['byteSpan'][0], $b['path'] . ':' . $b['byteSpan'][0]);
    });
    if (count($callers) > MAX_CALLERS) {
        $truncated = true;
        $callers = array_slice($callers, 0, MAX_CALLERS);
    }

    $items[] = [
        'path' => $decl['path'],
        'blobSha' => $decl['blobSha'],
        'qualifiedSymbol' => $decl['qualifiedSymbol'],
        'byteSpan' => $decl['byteSpan'],
        'resolution' => $isAmbiguousBareQuery ? 'possible' : 'resolved',
        'callers' => $callers,
        'nearestTest' => $findNearestTest($decl),
        'positiveExample' => null,
        'negativeExample' => null,
    ];
}

$envelope = [
    'tree' => $treeDigest,
    'items' => $items,
    'truncated' => $truncated,
    'unresolved' => $unresolved,
];

$json = json_encode($envelope, JSON_UNESCAPED_SLASHES);
if ($json === false) {
    fwrite(STDERR, "slice-php.php: JSON encode failed\n");
    exit(1);
}

// Enforce STRICT <= 65536 byte envelope cap (ZERO overage) by trimming items then unresolved.
while (strlen($json) > MAX_OUTPUT_BYTES && count($envelope['items']) > 0) {
    array_pop($envelope['items']);
    $envelope['truncated'] = true;
    $json = (string) json_encode($envelope, JSON_UNESCAPED_SLASHES);
}
while (strlen($json) > MAX_OUTPUT_BYTES && count($envelope['unresolved']) > 0) {
    array_pop($envelope['unresolved']);
    $envelope['truncated'] = true;
    $json = (string) json_encode($envelope, JSON_UNESCAPED_SLASHES);
}

fwrite(STDOUT, $json);
exit(0);
