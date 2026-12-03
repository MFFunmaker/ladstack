<?php
declare(strict_types=1);

/**
 * Controlled isolated PHP/Laravel-style observation harness (PL-1 R-4 / R-5).
 * Runs as a fresh PHP process per observation with per-observation isolated SQLite DB
 * (when pdo_sqlite is loaded, or isolated transactional journal fallback), cache, queue,
 * mail sink, read-only vendor mount verification, and verified fixture clock.
 *
 * Usage: php observe.php <check-id> <report-json-path>
 */

$checkId = $argv[1] ?? '';
$reportPath = $argv[2] ?? '';

if ($checkId === '' || $reportPath === '') {
    fwrite(STDERR, "Usage: php observe.php <check-id> <report-json-path>\n");
    exit(2);
}

$nonce = getenv('LAD_OBSERVATION_NONCE') ?: '';
$obsDir = getenv('LAD_OBSERVATION_STATE_DIR') ?: '';
$fixtureClock = getenv('LAD_FIXTURE_CLOCK') ?: '2026-11-28T00:00:00Z';
$tz = getenv('TZ') ?: 'UTC';
$dbPath = getenv('DB_DATABASE') ?: ($obsDir . '/obs.sqlite');
date_default_timezone_set($tz);

if ($nonce === '' || $obsDir === '') {
    fwrite(STDERR, "Missing LAD_OBSERVATION_NONCE or LAD_OBSERVATION_STATE_DIR\n");
    exit(2);
}

if (!is_dir($obsDir)) {
    @mkdir($obsDir, 0755, true);
}

$cacheFile = $obsDir . '/cache.json';
$queueFile = $obsDir . '/queue.json';
$mailFile = $obsDir . '/mail.json';

$readJson = static function (string $path): array {
    if (!is_file($path)) {
        return [];
    }
    $decoded = json_decode((string) file_get_contents($path), true);
    return is_array($decoded) ? $decoded : [];
};

$cache = $readJson($cacheFile);
$queue = $readJson($queueFile);
$mail = $readJson($mailFile);

$leakedCache = array_key_exists('previous_run_key', $cache);
$leakedQueue = count($queue) > 0;
$leakedMail = count($mail) > 0;
$leakedDb = false;
$dbEngine = 'journal';
$seedVerified = false;

if (extension_loaded('pdo_sqlite')) {
    $dbEngine = 'sqlite';
    $pdo = new PDO('sqlite:' . $dbPath);
    $pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $pdo->exec('CREATE TABLE IF NOT EXISTS ledger_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, nonce TEXT NOT NULL, amount INTEGER NOT NULL)');
    $priorCount = (int) $pdo->query('SELECT COUNT(*) FROM ledger_entries')->fetchColumn();
    $leakedDb = $priorCount > 0;

    // Seed deterministic fixture row and verify readback.
    $stmt = $pdo->prepare('INSERT INTO ledger_entries (nonce, amount) VALUES (:nonce, :amount)');
    $stmt->execute([':nonce' => $nonce, ':amount' => 4200]);
    $seededSum = (int) $pdo->query('SELECT SUM(amount) FROM ledger_entries')->fetchColumn();
    $seedVerified = (!$leakedDb && $seededSum === 4200);
} else {
    $dbJournal = $obsDir . '/db-ledger.json';
    $rows = $readJson($dbJournal);
    $leakedDb = count($rows) > 0;
    $rows[] = ['nonce' => $nonce, 'amount' => 4200];
    file_put_contents($dbJournal, json_encode($rows, JSON_PRETTY_PRINT));
    $seedVerified = (!$leakedDb && count($rows) === 1 && $rows[0]['amount'] === 4200);
}

// Verify read-only vendor/ mount if present in the working directory.
$vendorReadOnlyOk = true;
$vendorDir = getcwd() . '/vendor';
if (is_dir($vendorDir)) {
    $probe = @file_put_contents($vendorDir . '/.lad-write-probe-' . $nonce, 'mutated');
    if ($probe !== false) {
        @unlink($vendorDir . '/.lad-write-probe-' . $nonce);
        $vendorReadOnlyOk = false;
    }
}

// Record mutations inside this observation's own isolated state to prove a later
// observation never inherits them.
$cache['previous_run_key'] = $nonce;
$queue[] = ['job' => 'SendReceiptJob', 'nonce' => $nonce];
$mail[] = ['to' => 'audit@example.test', 'nonce' => $nonce];
file_put_contents($cacheFile, json_encode($cache, JSON_PRETTY_PRINT));
file_put_contents($queueFile, json_encode($queue, JSON_PRETTY_PRINT));
file_put_contents($mailFile, json_encode($mail, JSON_PRETTY_PRINT));

if ($checkId === 'timeout-worker') {
    usleep(5_000_000);
}

$leaked = $leakedCache || $leakedQueue || $leakedMail || $leakedDb;
$clockOk = $tz === 'UTC' && $fixtureClock !== '';
$allOk = !$leaked && $seedVerified && $clockOk && $vendorReadOnlyOk;
$status = $allOk ? 'pass' : 'assertionFailure';

$effectPayload = [
    'checkId' => $checkId,
    'dbEngine' => $dbEngine,
    'seedVerified' => $seedVerified,
    'leaked' => $leaked,
    'vendorReadOnlyOk' => $vendorReadOnlyOk,
    'tz' => $tz,
    'fixtureClock' => $fixtureClock,
];

$report = [
    'nonce' => $nonce,
    'checkId' => $checkId,
    'dbEngine' => $dbEngine,
    'timezone' => date_default_timezone_get(),
    'fixtureClock' => $fixtureClock,
    'seedVerified' => $seedVerified,
    'vendorReadOnlyOk' => $vendorReadOnlyOk,
    'leaked' => [
        'db' => $leakedDb,
        'cache' => $leakedCache,
        'queue' => $leakedQueue,
        'mail' => $leakedMail,
    ],
    'persistedEffectHash' => hash('sha256', json_encode($effectPayload)),
    'cases' => [
        [
            'caseId' => "laravel:{$checkId}:isolation",
            'assertionId' => 'clean-service-and-db-state',
            'executions' => 1,
            'status' => $status,
            'expectedDigest' => hash('sha256', 'clean-db-cache-queue-mail-clock-vendor'),
            'actualRef' => $allOk ? null : 'isolation-or-seed-violation',
            'failureSignature' => $allOk ? null : hash('sha256', json_encode($effectPayload)),
        ],
    ],
];

file_put_contents($reportPath, json_encode($report, JSON_PRETTY_PRINT));
exit($allOk ? 0 : 1);
