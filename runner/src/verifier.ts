import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJUnitReport } from './checks.ts';
import { bwrapReadOnlyWorks } from './exec.ts';
import { digestOfJson, sha256Hex } from './kernel.ts';
import type {
    AssertionObservation,
    AttemptKey,
    Digest,
    Observation,
    ObservationOutcome,
    ObservationRole,
    Oid,
} from './kernel.ts';
import { atomicWriteFile } from './ownership.ts';

export const CHECK_ID_RE = /^[A-Za-z][A-Za-z0-9._:-]{0,95}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const MEMORY_LIMIT_RE = /^[1-9]\d{0,5}[kmgKMG]$/;
const CPUS_LIMIT_RE = /^(?:[1-9]\d*(?:\.\d{1,2})?|0\.[1-9]\d?)$/;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const NODE_JUNIT_REPORTER_PATH = fileURLToPath(new URL('./node-junit-reporter.mjs', import.meta.url));

export type VerifierAdapter = 'node-test' | 'laravel-pest' | 'php-cli' | 'docker-exec';
export type VerifierResourceClass = 'cpu' | 'postgres' | 'redis' | 'laravel';

export interface VerifierCheckRecipe {
    id: string;
    adapter: VerifierAdapter;
    executable: string;
    args: readonly string[];
    cases: readonly string[];
    report: string | null;
    resourceClass: VerifierResourceClass;
    timeoutMs: number;
    /** Controller-only capability; public model `run_check` calls are denied before process launch. */
    sealed: boolean;
    /** Pinned Docker image when executing inside a container. */
    image: string | null;
    memoryLimit: string | null;
    cpus: string | null;
    pidsLimit: number | null;
    maxOutputBytes: number;
}

export interface VerifierConfig {
    environment: string;
    maxConcurrentObservations: number;
    checks: Readonly<Record<string, VerifierCheckRecipe>>;
    registryDigest: Digest;
}

const VALID_ADAPTERS = new Set<string>(['node-test', 'laravel-pest', 'php-cli', 'docker-exec']);
const VALID_RESOURCE_CLASSES = new Set<string>(['cpu', 'postgres', 'redis', 'laravel']);
const VALID_ASSERTION_STATUSES = new Set<string>(['pass', 'assertionFailure', 'skipped', 'error', 'unknown']);
const ALLOWED_VERIFIER_KEYS = new Set(['environment', 'maxConcurrentObservations', 'checks']);
const ALLOWED_CHECK_KEYS = new Set([
    'adapter', 'executable', 'args', 'cases', 'report', 'resourceClass', 'timeoutMs',
    'sealed', 'image', 'memoryLimit', 'cpus', 'pidsLimit', 'maxOutputBytes',
]);

/**
 * Strictly parses a closed `verifier` registry fragment from `ladstack.json` (PL-1 R-4).
 * Rejects unknown fields, malformed check IDs, shell strings instead of pinned argument vectors,
 * malformed CPU/memory/PIDs resource limits, and out-of-range timeouts.
 */
export function parseVerifierConfig(raw: unknown): { ok: true; config: VerifierConfig } | { ok: false; problems: string[] } {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, problems: ['verifier must be a closed object'] };
    }

    const obj = raw as Record<string, unknown>;
    const problems: string[] = [];

    for (const key of Object.keys(obj)) {
        if (!ALLOWED_VERIFIER_KEYS.has(key)) {
            problems.push(`verifier: unknown field "${key}"`);
        }
    }

    if (typeof obj['environment'] !== 'string' || obj['environment'].trim() === '') {
        problems.push('verifier.environment must be a non-blank string');
    }

    const maxConc = obj['maxConcurrentObservations'];

    if (typeof maxConc !== 'number' || !Number.isInteger(maxConc) || maxConc < 1 || maxConc > 32) {
        problems.push('verifier.maxConcurrentObservations must be an integer between 1 and 32');
    }

    const rawChecks = obj['checks'];
    const checks: Record<string, VerifierCheckRecipe> = {};

    if (rawChecks === null || typeof rawChecks !== 'object' || Array.isArray(rawChecks)) {
        problems.push('verifier.checks must be an object mapping check IDs to closed check recipes');
    } else {
        for (const [checkId, entry] of Object.entries(rawChecks as Record<string, unknown>)) {
            if (!CHECK_ID_RE.test(checkId)) {
                problems.push(`verifier.checks["${checkId}"]: invalid check_id syntax`);
                continue;
            }

            if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
                problems.push(`verifier.checks["${checkId}"] must be a closed object`);
                continue;
            }

            const rec = entry as Record<string, unknown>;

            for (const key of Object.keys(rec)) {
                if (!ALLOWED_CHECK_KEYS.has(key)) {
                    problems.push(`verifier.checks["${checkId}"]: unknown field "${key}"`);
                }
            }

            if (typeof rec['adapter'] !== 'string' || !VALID_ADAPTERS.has(rec['adapter'])) {
                problems.push(`verifier.checks["${checkId}"].adapter must be one of node-test, laravel-pest, php-cli, docker-exec`);
            }

            if (typeof rec['executable'] !== 'string' || rec['executable'].trim() === '') {
                problems.push(`verifier.checks["${checkId}"].executable must be a non-blank executable path`);
            }

            if (!Array.isArray(rec['args']) || !rec['args'].every((a) => typeof a === 'string')) {
                problems.push(`verifier.checks["${checkId}"].args must be a string array`);
            }

            if (!Array.isArray(rec['cases']) || !rec['cases'].every((c) => typeof c === 'string' && c.trim() !== '')) {
                problems.push(`verifier.checks["${checkId}"].cases must be a list of non-blank case selectors`);
            }

            if (rec['report'] !== undefined && rec['report'] !== null && (typeof rec['report'] !== 'string' || rec['report'].trim() === '')) {
                problems.push(`verifier.checks["${checkId}"].report must be a non-blank string or null`);
            }

            if (typeof rec['resourceClass'] !== 'string' || !VALID_RESOURCE_CLASSES.has(rec['resourceClass'])) {
                problems.push(`verifier.checks["${checkId}"].resourceClass must be one of cpu, postgres, redis, laravel`);
            }

            if (typeof rec['timeoutMs'] !== 'number' || !Number.isInteger(rec['timeoutMs']) || rec['timeoutMs'] < 100 || rec['timeoutMs'] > 600_000) {
                problems.push(`verifier.checks["${checkId}"].timeoutMs must be an integer between 100 and 600000`);
            }

            if (rec['sealed'] !== undefined && typeof rec['sealed'] !== 'boolean') {
                problems.push(`verifier.checks["${checkId}"].sealed must be a boolean`);
            }

            if (rec['image'] !== undefined && rec['image'] !== null && (typeof rec['image'] !== 'string' || rec['image'].trim() === '')) {
                problems.push(`verifier.checks["${checkId}"].image must be a non-blank image reference or null`);
            }

            if (rec['memoryLimit'] !== undefined && rec['memoryLimit'] !== null) {
                if (typeof rec['memoryLimit'] !== 'string' || !MEMORY_LIMIT_RE.test(rec['memoryLimit'])) {
                    problems.push(`verifier.checks["${checkId}"].memoryLimit must match ^[1-9]\\d{0,5}[kmgKMG]$`);
                }
            }

            if (rec['cpus'] !== undefined && rec['cpus'] !== null) {
                const rawCpus = rec['cpus'];
                const parsedCpus = typeof rawCpus === 'string' && CPUS_LIMIT_RE.test(rawCpus) ? Number(rawCpus) : Number.NaN;

                if (!Number.isFinite(parsedCpus) || parsedCpus <= 0 || parsedCpus > 64) {
                    problems.push(`verifier.checks["${checkId}"].cpus must be a positive decimal string <= 64 (e.g. "0.5", "2.0")`);
                }
            }

            if (rec['pidsLimit'] !== undefined && rec['pidsLimit'] !== null && (typeof rec['pidsLimit'] !== 'number' || !Number.isInteger(rec['pidsLimit']) || rec['pidsLimit'] < 8 || rec['pidsLimit'] > 65536)) {
                problems.push(`verifier.checks["${checkId}"].pidsLimit must be an integer between 8 and 65536`);
            }

            if (rec['maxOutputBytes'] !== undefined && (typeof rec['maxOutputBytes'] !== 'number' || !Number.isInteger(rec['maxOutputBytes']) || rec['maxOutputBytes'] < 1024)) {
                problems.push(`verifier.checks["${checkId}"].maxOutputBytes must be an integer >= 1024`);
            }

            checks[checkId] = {
                id: checkId,
                adapter: rec['adapter'] as VerifierAdapter,
                executable: String(rec['executable'] ?? ''),
                args: Array.isArray(rec['args']) ? [...(rec['args'] as string[])] : [],
                cases: Array.isArray(rec['cases']) ? [...(rec['cases'] as string[])] : [],
                report: typeof rec['report'] === 'string' ? rec['report'] : null,
                resourceClass: rec['resourceClass'] as VerifierResourceClass,
                timeoutMs: Number(rec['timeoutMs'] ?? 30_000),
                sealed: rec['sealed'] === true,
                image: typeof rec['image'] === 'string' ? rec['image'] : null,
                memoryLimit: typeof rec['memoryLimit'] === 'string' ? rec['memoryLimit'] : null,
                cpus: typeof rec['cpus'] === 'string' ? rec['cpus'] : null,
                pidsLimit: typeof rec['pidsLimit'] === 'number' ? rec['pidsLimit'] : null,
                maxOutputBytes: typeof rec['maxOutputBytes'] === 'number' ? rec['maxOutputBytes'] : DEFAULT_MAX_OUTPUT_BYTES,
            };
        }
    }

    if (problems.length > 0) {
        return { ok: false, problems };
    }

    const environment = (obj['environment'] as string).trim();
    const maxConcurrentObservations = maxConc as number;
    const registryDigest = digestOfJson({ environment, maxConcurrentObservations, checks });

    return {
        ok: true,
        config: {
            environment,
            maxConcurrentObservations,
            checks,
            registryDigest,
        },
    };
}

// ============================================================================
// Vendor Cache Keying, Per-Observation Service Reset, & Ownership Token Reaping
// ============================================================================

export interface VendorCacheInputs {
    composerJsonBytes: string | Uint8Array;
    composerLockBytes: string | Uint8Array;
    localPathDeps: Readonly<Record<string, string | Uint8Array>>;
    phpImageDigest: string;
    phpExtensions: readonly string[];
    composerBuild: string;
    approvedPlugins: readonly string[];
    installFlags: readonly string[];
    classmapInputs?: Readonly<Record<string, string | Uint8Array>>;
}

/**
 * Computes the deterministic read-only `vendor/` cache key covering composer.json, lock bytes,
 * local path dependencies, PHP image/extensions, Composer build, approved scripts/plugins,
 * install flags, and source-dependent classmap inputs (PL-1 R-4).
 */
export function computeVendorCacheKey(input: VendorCacheInputs): Digest {
    const hashMap = (m: Readonly<Record<string, string | Uint8Array>> | undefined): Record<string, Digest> => {
        const out: Record<string, Digest> = {};

        if (m === undefined) return out;
        for (const k of Object.keys(m).sort()) {
            out[k] = sha256Hex(m[k]!);
        }

        return out;
    };

    return digestOfJson({
        version: 1,
        composerJson: sha256Hex(input.composerJsonBytes),
        composerLock: sha256Hex(input.composerLockBytes),
        localPathDeps: hashMap(input.localPathDeps),
        phpImageDigest: input.phpImageDigest,
        phpExtensions: [...input.phpExtensions].sort(),
        composerBuild: input.composerBuild,
        approvedPlugins: [...input.approvedPlugins].sort(),
        installFlags: [...input.installFlags],
        classmapInputs: hashMap(input.classmapInputs),
    });
}

/** Computes a deterministic content digest of the actual mounted candidate tree (excluding `.git`). */
export function computeMountedTreeDigest(rootDir: string): Digest {
    const absRoot = resolve(rootDir);
    const files: [string, Digest][] = [];

    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (entry.name === '.git') continue;
            const full = join(dir, entry.name);
            const st = lstatSync(full);

            if (st.isDirectory()) {
                walk(full);
            } else if (st.isFile()) {
                const rel = relative(absRoot, full).replace(/\\/g, '/');

                files.push([rel, sha256Hex(readFileSync(full))]);
            }
        }
    };

    walk(absRoot);

    return digestOfJson({ version: 1, files });
}

export interface PerObservationState {
    nonce: string;
    observationId: string;
    dbName: string;
    dbPath: string;
    dbRole: string;
    redisPrefix: string;
    queueNamespace: string;
    stateDir: string;
    storageDir: string;
    bootstrapCacheDir: string;
    reportPath: string;
    timezone: string;
    fixtureClock: string;
    env: Record<string, string>;
    cleanup(): void;
}

/**
 * Allocates fresh, completely isolated per-observation state (nonce, isolated SQLite DB path,
 * restricted DB identity, queue/cache/mail/session namespaces, fresh storage/bootstrap cache dirs,
 * and verified clock/TZ) so a second observation can NEVER inherit a DB row, queued job, or cached value (PL-1 R-4).
 */
export function preparePerObservationState(input: {
    baseTempDir?: string;
    fixtureClock?: string;
    timezone?: string;
    reportFileName?: string;
}): PerObservationState {
    const nonce = randomUUID();
    const shortNonce = nonce.replace(/-/g, '').slice(0, 12);
    const observationId = `obs-${shortNonce}`;
    const parent = input.baseTempDir ?? tmpdir();

    mkdirSync(parent, { recursive: true });
    const stateDir = mkdtempSync(join(parent, `lad-${observationId}-`));
    const storageDir = join(stateDir, 'storage');
    const bootstrapCacheDir = join(stateDir, 'bootstrap-cache');
    const dbName = `lad_obs_${shortNonce}`;
    const dbPath = join(stateDir, `${dbName}.sqlite`);
    const reportPath = join(stateDir, input.reportFileName ?? 'selected.json');

    mkdirSync(storageDir, { recursive: true });
    mkdirSync(bootstrapCacheDir, { recursive: true });

    const dbRole = `lad_role_${shortNonce}`;
    const redisPrefix = `lad_obs_${shortNonce}:`;
    const queueNamespace = `lad_q_${shortNonce}`;
    const timezone = input.timezone ?? 'UTC';
    const fixtureClock = input.fixtureClock ?? '2026-11-28T00:00:00Z';
    const env: Record<string, string> = {
        TZ: timezone,
        LAD_OBSERVATION_NONCE: nonce,
        LAD_OBSERVATION_ID: observationId,
        LAD_OBSERVATION_STATE_DIR: stateDir,
        LAD_FIXTURE_CLOCK: fixtureClock,
        DB_CONNECTION: 'sqlite',
        DB_DATABASE: dbPath,
        DB_USERNAME: dbRole,
        REDIS_PREFIX: redisPrefix,
        QUEUE_CONNECTION: 'sync',
        LAD_QUEUE_NAMESPACE: queueNamespace,
        CACHE_DRIVER: 'array',
        MAIL_MAILER: 'array',
        APP_STORAGE: storageDir,
        APP_SERVICES_CACHE: join(bootstrapCacheDir, 'services.php'),
        APP_PACKAGES_CACHE: join(bootstrapCacheDir, 'packages.php'),
    };

    return {
        nonce,
        observationId,
        dbName,
        dbPath,
        dbRole,
        redisPrefix,
        queueNamespace,
        stateDir,
        storageDir,
        bootstrapCacheDir,
        reportPath,
        timezone,
        fixtureClock,
        env,
        cleanup(): void {
            rmSync(stateDir, { recursive: true, force: true });
        },
    };
}

/** Reads Linux `/proc/<pid>/stat` process start time (field 22) to verify PID identity before signaling. */
export function readProcessStartTicks(pid: number): string | null {
    if (!Number.isInteger(pid) || pid <= 1) return null;

    try {
        const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rparen = raw.lastIndexOf(')');

        if (rparen < 0) return null;
        const fieldsAfterComm = raw.slice(rparen + 2).trim().split(/\s+/);

        // Field 22 in /proc/<pid>/stat is index 19 after comm (field 3 is index 0).
        return fieldsAfterComm[19] ?? null;
    } catch {
        return null;
    }
}

export interface OwnershipTokenRecord {
    token: string;
    observationId: string;
    checkId: string;
    createdAt: string;
    pid?: number;
    processStartTicks?: string | null;
    containerName?: string;
}

/** Persists an ownership token BEFORE creating any child process or Docker container (PL-1 R-4). */
export function persistOwnershipToken(tokenDir: string, record: OwnershipTokenRecord): string {
    mkdirSync(tokenDir, { recursive: true });
    const file = join(tokenDir, `${record.token}.json`);

    atomicWriteFile(file, JSON.stringify(record, null, 2));

    return file;
}

export function clearOwnershipToken(tokenDir: string, token: string): void {
    rmSync(join(tokenDir, `${token}.json`), { force: true });
}

function isProcessGroupAlive(pgid: number): boolean {
    try {
        process.kill(-pgid, 0);

        return true;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        return code === 'EPERM';
    }
}

/**
 * Reaps leftover processes or Docker containers carrying persisted ownership tokens during
 * explicit recovery (NEVER called as a directory sweep on ordinary observation completion).
 * Verifies process identity via `/proc/<pid>/stat` start ticks before signaling any PID so an
 * unrelated host PID is NEVER signaled, and retains any token whose cleanup could not be confirmed (PL-1 R-4).
 */
export function reapOrphanedOwnershipTokens(
    tokenDir: string,
    options: { dockerBin?: string; stopDocker?: boolean } = {},
): {
    reapedTokens: string[];
    unreapedTokens: string[];
    dockerContainersStopped: number;
    processesSignaled: number;
} {
    const reapedTokens: string[] = [];
    const unreapedTokens: string[] = [];
    let dockerContainersStopped = 0;
    let processesSignaled = 0;

    if (!existsSync(tokenDir)) {
        return { reapedTokens, unreapedTokens, dockerContainersStopped, processesSignaled };
    }

    const dockerBin = options.dockerBin ?? 'docker';

    for (const name of readdirSync(tokenDir)) {
        if (!name.endsWith('.json')) continue;
        const full = join(tokenDir, name);
        let tokenName = name.replace(/\.json$/, '');
        let confirmedClean = true;

        try {
            const rec = JSON.parse(readFileSync(full, 'utf8')) as OwnershipTokenRecord;

            tokenName = rec.token || tokenName;

            if (typeof rec.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 1) {
                const liveTicks = readProcessStartTicks(rec.pid);

                // Only signal if process is still alive AND matches recorded start ticks (never signal a reused PID!).
                if (liveTicks !== null && rec.processStartTicks != null && liveTicks === rec.processStartTicks) {
                    try {
                        process.kill(-rec.pid, 'SIGKILL');
                        processesSignaled += 1;
                    } catch {
                        try {
                            process.kill(rec.pid, 'SIGKILL');
                            processesSignaled += 1;
                        } catch {
                            // May have exited concurrently.
                        }
                    }

                    if (isProcessGroupAlive(rec.pid)) {
                        confirmedClean = false;
                    }
                } else if (liveTicks !== null && rec.processStartTicks == null) {
                    // Token lacks processStartTicks identity proof: refuse to signal unknown host PID and retain token.
                    confirmedClean = false;
                }
            }

            if (options.stopDocker !== false && typeof rec.token === 'string' && rec.token !== '') {
                const ps = spawnSync(dockerBin, ['ps', '-aq', '--filter', `label=lad.owner=${rec.token}`], {
                    encoding: 'utf8',
                    timeout: 5000,
                });

                if (ps.status !== 0) {
                    if (rec.containerName !== undefined) {
                        confirmedClean = false;
                    }
                } else {
                    const ids = ps.stdout.split(/\s+/).map((s) => s.trim()).filter((s) => s !== '');

                    if (ids.length > 0) {
                        const rm = spawnSync(dockerBin, ['rm', '-f', ...ids], { encoding: 'utf8', timeout: 10_000 });

                        if (rm.status !== 0) {
                            confirmedClean = false;
                        } else {
                            dockerContainersStopped += ids.length;
                        }
                    }
                }
            }

            if (confirmedClean) {
                rmSync(full, { force: true });
                reapedTokens.push(tokenName);
            } else {
                unreapedTokens.push(tokenName);
            }
        } catch {
            // Retain unreadable/corrupt token for operator inspection rather than silently discarding.
            unreapedTokens.push(tokenName);
        }
    }

    return { reapedTokens, unreapedTokens, dockerContainersStopped, processesSignaled };
}

// ============================================================================
// Trusted Observation Report Parser & Bounded Process Execution
// ============================================================================

interface TrustedReportParseResult {
    ok: true;
    executed: AssertionObservation[];
    persistedEffectHash: Digest;
    leaked: boolean;
}

interface TrustedReportParseError {
    ok: false;
    reason: string;
}

/**
 * Strictly validates a nonce-bound JSON assertion report emitted by an isolated verifier
 * (PHP/Laravel or Docker). Refuses missing reports, nonce mismatches, invalid assertion rows,
 * zero-execution passing assertions, or missing persisted effect hashes (PL-1 R-4).
 */
export function parseTrustedJsonObservationReport(
    reportPath: string,
    expectedNonce: string,
): TrustedReportParseResult | TrustedReportParseError {
    if (!existsSync(reportPath)) {
        return { ok: false, reason: 'observation produced no trusted assertion report' };
    }

    let raw: unknown;

    try {
        raw = JSON.parse(readFileSync(reportPath, 'utf8'));
    } catch (error) {
        return { ok: false, reason: `invalid JSON assertion report: ${(error as Error).message}` };
    }

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, reason: 'trusted assertion report must be a JSON object' };
    }

    const parsed = raw as Record<string, unknown>;

    if (parsed['nonce'] !== expectedNonce) {
        return {
            ok: false,
            reason: `observation nonce mismatch (expected ${expectedNonce}, got ${String(parsed['nonce'] ?? 'missing')})`,
        };
    }

    if (typeof parsed['persistedEffectHash'] !== 'string' || !HEX64_RE.test(parsed['persistedEffectHash'])) {
        return { ok: false, reason: 'trusted assertion report is missing a valid 64-hex persistedEffectHash' };
    }

    if (!Array.isArray(parsed['cases'])) {
        return { ok: false, reason: 'trusted assertion report is missing a valid cases array' };
    }

    const executed: AssertionObservation[] = [];

    for (let i = 0; i < parsed['cases'].length; i += 1) {
        const entry = parsed['cases'][i];

        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
            return { ok: false, reason: `cases[${i}] must be an assertion observation object` };
        }

        const row = entry as Record<string, unknown>;
        const caseId = row['caseId'];
        const assertionId = row['assertionId'];
        const executions = row['executions'];
        const status = row['status'];
        const expectedDigest = row['expectedDigest'];
        const actualRef = row['actualRef'];
        const failureSignature = row['failureSignature'];

        if (typeof caseId !== 'string' || caseId.trim() === '') {
            return { ok: false, reason: `cases[${i}].caseId must be a non-blank string` };
        }
        if (typeof assertionId !== 'string' || assertionId.trim() === '') {
            return { ok: false, reason: `cases[${i}].assertionId must be a non-blank string` };
        }
        if (typeof executions !== 'number' || !Number.isInteger(executions) || executions < 0) {
            return { ok: false, reason: `cases[${i}].executions must be a non-negative integer` };
        }
        if (typeof status !== 'string' || !VALID_ASSERTION_STATUSES.has(status)) {
            return { ok: false, reason: `cases[${i}].status "${String(status)}" is invalid` };
        }
        if ((status === 'pass' || status === 'assertionFailure') && executions < 1) {
            return { ok: false, reason: `cases[${i}]: status "${status}" requires executions >= 1 (got ${executions})` };
        }
        if (typeof expectedDigest !== 'string' || !HEX64_RE.test(expectedDigest)) {
            return { ok: false, reason: `cases[${i}].expectedDigest must be a 64-hex SHA-256 digest` };
        }
        if (actualRef !== null && typeof actualRef !== 'string') {
            return { ok: false, reason: `cases[${i}].actualRef must be a string or null` };
        }
        if (failureSignature !== null && (typeof failureSignature !== 'string' || !HEX64_RE.test(failureSignature))) {
            return { ok: false, reason: `cases[${i}].failureSignature must be a 64-hex SHA-256 digest or null` };
        }

        executed.push({
            caseId,
            assertionId,
            executions,
            status: status as AssertionObservation['status'],
            expectedDigest,
            actualRef,
            failureSignature,
        });
    }

    const leakedObj = parsed['leaked'];
    const leaked = leakedObj !== null && typeof leakedObj === 'object' && !Array.isArray(leakedObj)
        ? Object.values(leakedObj as Record<string, unknown>).some((v) => v === true)
        : false;

    return {
        ok: true,
        executed,
        persistedEffectHash: parsed['persistedEffectHash'],
        leaked,
    };
}

interface BoundedExecResult {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    cleanupConfirmed: boolean;
    stdout: string;
    stderr: string;
    truncated: boolean;
    durationMs: number;
}

function runBoundedProcess(
    executable: string,
    args: readonly string[],
    options: {
        cwd: string;
        env: Record<string, string | undefined>;
        timeoutMs: number;
        maxOutputBytes: number;
        onSpawn?: (pid: number, startTicks: string | null) => void;
    },
): Promise<BoundedExecResult> {
    return new Promise((resolvePromise) => {
        const started = performance.now();
        const child = spawn(executable, [...args], {
            cwd: options.cwd,
            env: options.env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const pgid = child.pid;

        if (pgid !== undefined && options.onSpawn !== undefined) {
            options.onSpawn(pgid, readProcessStartTicks(pgid));
        }

        let stdout = '';
        let stderr = '';
        let totalBytes = 0;
        let truncated = false;
        let timedOut = false;
        let settled = false;

        const appendBounded = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
            const remaining = options.maxOutputBytes - totalBytes;

            if (remaining <= 0) {
                truncated = true;

                return;
            }

            const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;

            if (chunk.byteLength > remaining) truncated = true;
            totalBytes += slice.byteLength;
            if (target === 'stdout') stdout += slice.toString('utf8');
            else stderr += slice.toString('utf8');
        };

        child.stdout.on('data', (chunk: Buffer) => appendBounded('stdout', chunk));
        child.stderr.on('data', (chunk: Buffer) => appendBounded('stderr', chunk));

        const killGroup = (sig: NodeJS.Signals): void => {
            if (pgid === undefined) return;
            try {
                process.kill(-pgid, sig);
            } catch {
                try {
                    child.kill(sig);
                } catch {
                    // Already gone.
                }
            }
        };

        const ensureGroupGone = (): Promise<boolean> => {
            if (pgid === undefined) return Promise.resolve(true);

            return new Promise((res) => {
                if (!isProcessGroupAlive(pgid)) {
                    res(true);

                    return;
                }

                // Always escalate to SIGKILL against the ENTIRE process group so orphaned
                // grandchildren cannot survive after the leader closes!
                killGroup('SIGKILL');
                let checks = 0;
                const poll = setInterval(() => {
                    checks += 1;
                    if (!isProcessGroupAlive(pgid)) {
                        clearInterval(poll);
                        res(true);
                    } else if (checks >= 20) {
                        clearInterval(poll);
                        res(false);
                    }
                }, 25);

                poll.unref();
            });
        };

        let killTimer: ReturnType<typeof setTimeout> | null = null;
        const timer = setTimeout(() => {
            timedOut = true;
            killGroup('SIGTERM');
            killTimer = setTimeout(() => killGroup('SIGKILL'), 250);
            killTimer.unref();
        }, options.timeoutMs);

        timer.unref();

        const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (killTimer !== null) clearTimeout(killTimer);

            void ensureGroupGone().then((cleanupConfirmed) => {
                resolvePromise({
                    exitCode,
                    signal,
                    timedOut,
                    cleanupConfirmed,
                    stdout,
                    stderr,
                    truncated,
                    durationMs: performance.now() - started,
                });
            });
        };

        child.on('error', (err) => {
            stderr += `\n${err.message}`;
            finish(null, null);
        });
        child.on('close', (code, sig) => finish(code, sig));
    });
}

export interface VerifierExecutionContext {
    key: AttemptKey;
    obligationId: string;
    role: ObservationRole;
    subjectKind: 'tree' | 'commit';
    subjectOid: Oid;
    treeOid: Oid;
    overlayDigest: Digest | null;
    oracleDigest: Digest;
    fixtureDigest: Digest;
    environmentId: Digest;
    candidateRoot: string;
    artifactsDir: string;
    ownershipTokenDir: string;
    config: VerifierConfig;
    /** Explicit controller-granted set of check IDs allowed for this attempt/phase. */
    permittedCheckIds: readonly string[];
    /** True ONLY for controller-internal calls; public model RPCs MUST set this false. */
    allowSealed: boolean;
    /** Optional extra env vars injected by controller (never model-controlled). */
    controllerEnv?: Readonly<Record<string, string>>;
    /** Optional cache-keyed read-only `vendor/` directory mounted read-only into the isolated check. */
    vendorCacheDir?: string;
    /** Optional pre-started warm Docker container name + parent obs mount dir (only used when warm is qualified or qualifying). */
    warmContainer?: {
        containerName: string;
        hostObsMountDir: string;
        containerObsMountDir: string;
    };
    /** Optional warm-mode controller enforcing mount-key qualification and persistent quarantine at dispatch (PL-1 R-5). */
    warmModeController?: WarmModeController;
    /** Optional mount key validated against `warmModeController` before warm dispatch. */
    warmMountKey?: WarmMountKey;
    /** Opt-in ONLY for collecting warm qualification trial pairs before `warmModeController.qualify(...)` succeeds. */
    allowUnqualifiedWarmTrial?: boolean;
    fixtureClock?: string;
    /** Test-only hook to simulate unavailable bubblewrap isolation. */
    checkIsolationAvailable?: () => boolean;
}

export interface ObservationExecutionOutput {
    observation: Observation;
    persistedEffectHash: Digest | null;
    leakedState: boolean;
    cleanupConfirmed: boolean;
    durationMs: number;
    diagnostics: string;
}

/**
 * Executes a registered check recipe inside a strictly isolated read-only candidate view
 * (refusing unisolated host fallback), with per-observation nonce/state reset, trusted assertion
 * recording, mounted-tree binding, and token-scoped cleanup (PL-1 R-4 / R-5).
 */
export async function executeRegisteredCheck(
    recipe: VerifierCheckRecipe,
    ctx: VerifierExecutionContext,
): Promise<ObservationExecutionOutput> {
    const absCandidateRoot = resolve(ctx.candidateRoot);
    const mountedTreeDigest = computeMountedTreeDigest(absCandidateRoot);
    const obsState = preparePerObservationState({
        baseTempDir: ctx.warmContainer?.hostObsMountDir,
        fixtureClock: ctx.fixtureClock,
        reportFileName: recipe.adapter === 'node-test' ? 'report.xml' : (recipe.report ?? 'selected.json'),
    });
    const ownershipToken = `tok-${obsState.nonce.replace(/-/g, '').slice(0, 16)}`;

    persistOwnershipToken(ctx.ownershipTokenDir, {
        token: ownershipToken,
        observationId: obsState.observationId,
        checkId: recipe.id,
        createdAt: new Date().toISOString(),
    });

    const cleanEnv: Record<string, string | undefined> = {
        PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: obsState.stateDir,
        TMPDIR: obsState.stateDir,
        ...obsState.env,
        ...(ctx.controllerEnv ?? {}),
    };

    delete cleanEnv['NODE_TEST_CONTEXT'];

    let execResult: BoundedExecResult = {
        exitCode: null,
        signal: null,
        timedOut: false,
        cleanupConfirmed: true,
        stdout: '',
        stderr: '',
        truncated: false,
        durationMs: 0,
    };
    let executed: AssertionObservation[] = [];
    let outcome: ObservationOutcome = 'error';
    let persistedEffectHash: Digest | null = null;
    let leakedState = false;
    let cleanupConfirmed = true;
    let diagnostics = '';
    let containerToCleanup: string | null = null;

    try {
        const isolationAvailable = ctx.checkIsolationAvailable ?? bwrapReadOnlyWorks;
        const hasExplicitEmptyCases = recipe.cases !== undefined && recipe.cases.length === 0;

        if (hasExplicitEmptyCases) {
            // PL-1 R-4: Explicit empty case selection (`cases: []`) ALWAYS produces `noCases` across ALL adapters
            // (node-test, php-cli, laravel-pest, and docker-exec) without executing unselected tests!
            outcome = 'noCases';
            diagnostics = `check "${recipe.id}" received explicit empty case selection (cases: [])`;
        } else if (recipe.adapter === 'node-test') {
            if (!isolationAvailable()) {
                outcome = 'unavailable';
                diagnostics = 'qualified bubblewrap isolation is unavailable; refusing unisolated host execution';
            } else {
                const reportDest = obsState.reportPath;
                const nodeArgs = [
                    '--disable-warning=ExperimentalWarning',
                    '--test',
                    `--test-reporter=${NODE_JUNIT_REPORTER_PATH}`,
                    `--test-reporter-destination=${reportDest}`,
                    ...recipe.args,
                ];
                const bwrapArgs = [
                    '--ro-bind', '/', '/',
                    '--dev', '/dev',
                    '--proc', '/proc',
                    '--ro-bind', absCandidateRoot, absCandidateRoot,
                    ...(ctx.vendorCacheDir ? ['--ro-bind', resolve(ctx.vendorCacheDir), join(absCandidateRoot, 'vendor')] : []),
                    '--bind', obsState.stateDir, obsState.stateDir,
                    '--unshare-net',
                    '--die-with-parent',
                    recipe.executable,
                    ...nodeArgs,
                ];

                execResult = await runBoundedProcess('bwrap', bwrapArgs, {
                    cwd: absCandidateRoot,
                    env: cleanEnv,
                    timeoutMs: recipe.timeoutMs,
                    maxOutputBytes: recipe.maxOutputBytes,
                    onSpawn: (pid, startTicks) => persistOwnershipToken(ctx.ownershipTokenDir, {
                        token: ownershipToken,
                        observationId: obsState.observationId,
                        checkId: recipe.id,
                        createdAt: new Date().toISOString(),
                        pid,
                        processStartTicks: startTicks,
                    }),
                });
                cleanupConfirmed = execResult.cleanupConfirmed;

                if (execResult.timedOut) {
                    outcome = 'timeout';
                    diagnostics = `check "${recipe.id}" timed out after ${recipe.timeoutMs}ms`;
                } else if (!existsSync(reportDest)) {
                    outcome = 'error';
                    diagnostics = `node-test check "${recipe.id}" produced no JUnit report (exit ${execResult.exitCode})`;
                } else {
                    const parsed = parseJUnitReport(readFileSync(reportDest));

                    if (!parsed.valid) {
                        outcome = 'error';
                        diagnostics = `invalid JUnit report: ${parsed.reason}`;
                    } else if (parsed.executed === 0) {
                        outcome = 'noCases';
                        diagnostics = 'check executed 0 test cases';
                    } else {
                        executed = parsed.cases.map((tc): AssertionObservation => ({
                            caseId: tc.name,
                            assertionId: tc.classname || tc.name,
                            executions: tc.status === 'skipped' ? 0 : 1,
                            status: tc.status === 'passed'
                                ? 'pass'
                                : tc.status === 'failed'
                                    ? 'assertionFailure'
                                    : tc.status === 'skipped'
                                        ? 'skipped'
                                        : 'error',
                            expectedDigest: sha256Hex(`${tc.classname}::${tc.name}`),
                            actualRef: tc.message || null,
                            failureSignature: tc.status === 'failed' || tc.status === 'error'
                                ? sha256Hex(`${tc.type}:${tc.message}`)
                                : null,
                        }));

                        const anyFail = executed.some((a) => a.status === 'assertionFailure');
                        const anyErr = executed.some((a) => a.status === 'error');
                        const anyRan = executed.some((a) => a.executions > 0);

                        outcome = !anyRan
                            ? 'noCases'
                            : anyErr
                                ? 'error'
                                : anyFail
                                    ? 'assertionFailure'
                                    : execResult.exitCode === 0
                                        ? 'pass'
                                        : 'error';
                        persistedEffectHash = digestOfJson(executed.map((e) => [e.caseId, e.status, e.executions, e.failureSignature]));
                        diagnostics = outcome === 'pass'
                            ? `passed (${executed.length} case(s))`
                            : `outcome=${outcome} (exit ${execResult.exitCode}): ${(execResult.stderr || execResult.stdout).slice(0, 400)}`;
                    }
                }
            }
        } else if (recipe.adapter === 'laravel-pest' || recipe.adapter === 'php-cli') {
            if (!isolationAvailable()) {
                outcome = 'unavailable';
                diagnostics = 'qualified bubblewrap isolation is unavailable; refusing unisolated host execution';
            } else {
                const reportDest = obsState.reportPath;
                const resolvedArgs = recipe.args.map((a) => (
                    a === '{report}' ? reportDest : a === '{nonce}' ? obsState.nonce : a
                ));
                const bwrapArgs = [
                    '--ro-bind', '/', '/',
                    '--dev', '/dev',
                    '--proc', '/proc',
                    '--ro-bind', absCandidateRoot, absCandidateRoot,
                    ...(ctx.vendorCacheDir ? ['--ro-bind', resolve(ctx.vendorCacheDir), join(absCandidateRoot, 'vendor')] : []),
                    '--bind', obsState.stateDir, obsState.stateDir,
                    '--unshare-net',
                    '--die-with-parent',
                    recipe.executable,
                    ...resolvedArgs,
                ];

                execResult = await runBoundedProcess('bwrap', bwrapArgs, {
                    cwd: absCandidateRoot,
                    env: cleanEnv,
                    timeoutMs: recipe.timeoutMs,
                    maxOutputBytes: recipe.maxOutputBytes,
                    onSpawn: (pid, startTicks) => persistOwnershipToken(ctx.ownershipTokenDir, {
                        token: ownershipToken,
                        observationId: obsState.observationId,
                        checkId: recipe.id,
                        createdAt: new Date().toISOString(),
                        pid,
                        processStartTicks: startTicks,
                    }),
                });
                cleanupConfirmed = execResult.cleanupConfirmed;

                if (execResult.timedOut) {
                    outcome = 'timeout';
                    diagnostics = `check "${recipe.id}" timed out after ${recipe.timeoutMs}ms`;
                } else {
                    const parsed = parseTrustedJsonObservationReport(reportDest, obsState.nonce);

                    if (!parsed.ok) {
                        outcome = 'error';
                        diagnostics = `php check "${recipe.id}" rejected: ${parsed.reason}`;
                    } else {
                        executed = parsed.executed;
                        persistedEffectHash = parsed.persistedEffectHash;
                        leakedState = parsed.leaked;

                        const anyRan = executed.some((c) => c.executions > 0);

                        if (executed.length === 0 || !anyRan) {
                            outcome = 'noCases';
                        } else if (executed.some((c) => c.status === 'error' || c.status === 'unknown')) {
                            outcome = 'error';
                        } else if (leakedState || executed.some((c) => c.status === 'assertionFailure')) {
                            outcome = 'assertionFailure';
                        } else if (execResult.exitCode === 0) {
                            outcome = 'pass';
                        } else {
                            outcome = 'error';
                        }

                        diagnostics = `outcome=${outcome} (${executed.length} case(s))`;
                    }
                }
            }
        } else {
            // `docker-exec`: cold `docker run --rm --read-only --network none` OR warm `docker exec`
            // against a pre-mounted read-only warm container. BOTH require a nonce-bound JSON assertion
            // report — NEVER synthesizes assertions from exit code 0!
            if (recipe.image === null) {
                outcome = 'unavailable';
                diagnostics = `docker-exec check "${recipe.id}" requires a pinned image`;
            } else {
                const warmRequested = ctx.warmContainer !== undefined;
                // PL-1 R-5: Warm `docker exec` ALWAYS requires a controller + mount key and NEVER runs during quarantine!
                // Even `allowUnqualifiedWarmTrial` (for collecting 10-pair qualification trials) requires an unquarantined
                // controller and a valid mount key — never bypassing persisted quarantine or quiescence!
                const warmAllowed = warmRequested
                    && ctx.warmModeController !== undefined
                    && ctx.warmMountKey !== undefined
                    && (
                        ctx.warmModeController.canUseWarmFor(ctx.warmMountKey)
                        || (
                            ctx.allowUnqualifiedWarmTrial === true
                            && ctx.warmModeController.canRunQualificationTrial(ctx.warmMountKey)
                        )
                    );
                const isWarm = warmAllowed;
                const containerObsDir = isWarm
                    ? join(ctx.warmContainer!.containerObsMountDir, relative(ctx.warmContainer!.hostObsMountDir, obsState.stateDir))
                    : '/obs';
                const containerReportPath = join(containerObsDir, recipe.report ?? 'selected.json');
                const containerDbPath = join(containerObsDir, `${obsState.dbName}.sqlite`);
                const resolvedArgs = recipe.args.map((a) => (
                    a === '{report}' ? containerReportPath : a === '{nonce}' ? obsState.nonce : a
                ));

                let dockerArgs: string[];

                if (isWarm) {
                    dockerArgs = [
                        'exec',
                        '-w', '/work',
                        '-e', `LAD_OBSERVATION_NONCE=${obsState.nonce}`,
                        '-e', `LAD_OBSERVATION_STATE_DIR=${containerObsDir}`,
                        '-e', `DB_CONNECTION=sqlite`,
                        '-e', `DB_DATABASE=${containerDbPath}`,
                        '-e', `TZ=${obsState.timezone}`,
                        '-e', `LAD_FIXTURE_CLOCK=${obsState.fixtureClock}`,
                        ctx.warmContainer!.containerName,
                        recipe.executable,
                        ...resolvedArgs,
                    ];
                } else {
                    const containerName = `lad-${ownershipToken}`;

                    containerToCleanup = containerName;
                    persistOwnershipToken(ctx.ownershipTokenDir, {
                        token: ownershipToken,
                        observationId: obsState.observationId,
                        checkId: recipe.id,
                        createdAt: new Date().toISOString(),
                        containerName,
                    });

                    dockerArgs = [
                        'run', '--rm',
                        '--name', containerName,
                        '--read-only',
                        '--network', 'none',
                        '--label', `lad.owner=${ownershipToken}`,
                        '--memory', recipe.memoryLimit ?? '512m',
                        '--cpus', recipe.cpus ?? '1.0',
                        '--pids-limit', String(recipe.pidsLimit ?? 128),
                        '-v', `${absCandidateRoot}:/work:ro`,
                        ...(ctx.vendorCacheDir ? ['-v', `${resolve(ctx.vendorCacheDir)}:/work/vendor:ro`] : []),
                        '-v', `${obsState.stateDir}:/obs:rw`,
                        '-w', '/work',
                        '-e', `LAD_OBSERVATION_NONCE=${obsState.nonce}`,
                        '-e', `LAD_OBSERVATION_STATE_DIR=/obs`,
                        '-e', `DB_CONNECTION=sqlite`,
                        '-e', `DB_DATABASE=${containerDbPath}`,
                        '-e', `TZ=${obsState.timezone}`,
                        '-e', `LAD_FIXTURE_CLOCK=${obsState.fixtureClock}`,
                        recipe.image,
                        recipe.executable,
                        ...resolvedArgs,
                    ];
                }

                execResult = await runBoundedProcess('docker', dockerArgs, {
                    cwd: absCandidateRoot,
                    env: process.env,
                    timeoutMs: recipe.timeoutMs,
                    maxOutputBytes: recipe.maxOutputBytes,
                    onSpawn: (pid, startTicks) => persistOwnershipToken(ctx.ownershipTokenDir, {
                        token: ownershipToken,
                        observationId: obsState.observationId,
                        checkId: recipe.id,
                        createdAt: new Date().toISOString(),
                        pid,
                        processStartTicks: startTicks,
                        ...(containerToCleanup === null ? {} : { containerName: containerToCleanup }),
                    }),
                });
                cleanupConfirmed = execResult.cleanupConfirmed;

                if (execResult.timedOut) {
                    if (containerToCleanup !== null) {
                        const rm = spawnSync('docker', ['rm', '-f', containerToCleanup], { timeout: 5000 });

                        if (rm.status !== 0) cleanupConfirmed = false;
                    }
                    outcome = 'timeout';
                    diagnostics = `docker ${isWarm ? 'warm' : 'cold'} check "${recipe.id}" timed out after ${recipe.timeoutMs}ms`;
                } else {
                    const parsed = parseTrustedJsonObservationReport(obsState.reportPath, obsState.nonce);

                    if (!parsed.ok) {
                        outcome = 'error';
                        diagnostics = `docker ${isWarm ? 'warm' : 'cold'} check "${recipe.id}" rejected (exit ${execResult.exitCode}): ${parsed.reason}`;
                    } else {
                        executed = parsed.executed;
                        persistedEffectHash = parsed.persistedEffectHash;
                        leakedState = parsed.leaked;

                        const anyRan = executed.some((c) => c.executions > 0);
                        const hasExplicitCases = recipe.cases !== undefined;
                        const selectedByRecipe = recipe.cases ?? [];
                        const expectedCaseSet = new Set(selectedByRecipe);
                        const missingCases = selectedByRecipe.filter((cid) => !executed.some((row) => row.caseId === cid && row.executions > 0));
                        const unexpectedCases = hasExplicitCases
                            ? [...new Set(executed.map((row) => row.caseId).filter((cid) => !expectedCaseSet.has(cid)))]
                            : [];

                        if ((hasExplicitCases && selectedByRecipe.length === 0) || executed.length === 0 || !anyRan) {
                            outcome = 'noCases';
                        } else if (missingCases.length > 0 || unexpectedCases.length > 0) {
                            outcome = 'error';
                        } else if (executed.some((c) => c.status === 'error' || c.status === 'unknown')) {
                            outcome = 'error';
                        } else if (leakedState || executed.some((c) => c.status === 'assertionFailure')) {
                            outcome = 'assertionFailure';
                        } else if (execResult.exitCode === 0) {
                            outcome = 'pass';
                        } else {
                            outcome = 'error';
                        }

                        const extraDiag = missingCases.length > 0
                            ? ` missing selected case(s): ${missingCases.join(', ')}`
                            : unexpectedCases.length > 0
                                ? ` unexpected case(s): ${unexpectedCases.join(', ')}`
                                : '';

                        diagnostics = `docker ${isWarm ? 'warm' : 'cold'} outcome=${outcome} (${executed.length} case(s), ${execResult.durationMs.toFixed(1)}ms)${extraDiag}`;
                    }
                }
            }
        }
    } finally {
        // Scope ordinary cleanup STRICTLY to this observation's own token (never sweep other live observations!).
        // Retain the token file if cleanup could not be confirmed!
        if (cleanupConfirmed) {
            clearOwnershipToken(ctx.ownershipTokenDir, ownershipToken);
        }
        obsState.cleanup();
    }

    mkdirSync(ctx.artifactsDir, { recursive: true });
    const observedSelectedCases = [...new Set(executed.map((row) => row.caseId))];
    const reportedSelectedCases = recipe.cases !== undefined ? [...recipe.cases] : observedSelectedCases;
    const artifactPayload = {
        observationId: obsState.observationId,
        nonce: obsState.nonce,
        checkId: recipe.id,
        role: ctx.role,
        subjectOid: ctx.subjectOid,
        treeOid: mountedTreeDigest,
        outcome,
        selectedCases: reportedSelectedCases,
        executed,
        persistedEffectHash,
        leakedState,
        cleanupConfirmed,
        exitCode: execResult.exitCode,
        timedOut: execResult.timedOut,
        truncated: execResult.truncated,
        durationMs: execResult.durationMs,
    };
    const artifactBytes = JSON.stringify(artifactPayload, null, 2);
    const artifactRef = sha256Hex(artifactBytes);

    atomicWriteFile(join(ctx.artifactsDir, `${obsState.observationId}.json`), artifactBytes);

    const observation: Observation = {
        key: ctx.key,
        observationId: obsState.observationId,
        nonce: obsState.nonce,
        obligationId: ctx.obligationId,
        checkId: recipe.id,
        role: ctx.role,
        subjectKind: ctx.subjectKind,
        subjectOid: ctx.subjectOid,
        treeOid: mountedTreeDigest,
        overlayDigest: ctx.overlayDigest,
        oracleDigest: ctx.oracleDigest,
        fixtureDigest: ctx.fixtureDigest,
        registryDigest: ctx.config.registryDigest,
        environmentId: ctx.environmentId,
        selectedCases: reportedSelectedCases,
        executed,
        outcome,
        artifactRef,
    };

    return {
        observation,
        persistedEffectHash,
        leakedState,
        cleanupConfirmed,
        durationMs: execResult.durationMs,
        diagnostics,
    };
}

// ============================================================================
// Trusted `run_check` JSON-RPC Entrypoint (Model argument: O({ check_id: I }))
// ============================================================================

export interface RunCheckRpcRequest {
    jsonrpc?: '2.0';
    id?: string | number | null;
    method: string;
    params: unknown;
}

export interface RunCheckPublicResult {
    observationId: string;
    checkId: string;
    outcome: ObservationOutcome;
    selectedCases: readonly string[];
    diagnostics: string;
}

export type RunCheckRpcResponse =
    | { jsonrpc: '2.0'; id: string | number | null; result: RunCheckPublicResult; observation: Observation }
    | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string } };

/**
 * Validates that model-supplied `run_check` params strictly match `O({ check_id: I })`
 * with zero additional properties so the model can never smuggle role, subject, timeout,
 * or command arguments (PL-1 R-4).
 */
export function parseRunCheckParams(params: unknown): { ok: true; checkId: string } | { ok: false; message: string } {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
        return { ok: false, message: 'run_check params must be a closed object { check_id }' };
    }

    const obj = params as Record<string, unknown>;
    const keys = Object.keys(obj);

    if (keys.length !== 1 || keys[0] !== 'check_id') {
        return { ok: false, message: `run_check params accept only "check_id"; received [${keys.join(', ')}]` };
    }

    const checkId = obj['check_id'];

    if (typeof checkId !== 'string' || !CHECK_ID_RE.test(checkId)) {
        return { ok: false, message: 'run_check check_id must match ^[A-Za-z][A-Za-z0-9._:-]{0,95}$' };
    }

    return { ok: true, checkId };
}

/**
 * Trusted JSON-RPC `run_check` controller handler (PL-1 R-4).
 * Rejects malformed params, unknown checks, sealed checks on public requests, and
 * unpermitted checks BEFORE launching any process.
 */
export async function handleRunCheckRpc(
    request: RunCheckRpcRequest,
    ctx: VerifierExecutionContext,
    executor: (recipe: VerifierCheckRecipe, ctx: VerifierExecutionContext) => Promise<ObservationExecutionOutput> = executeRegisteredCheck,
): Promise<RunCheckRpcResponse> {
    const id = request.id ?? null;

    if (request.method !== 'run_check') {
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `unsupported RPC method "${request.method}"` } };
    }

    const parsed = parseRunCheckParams(request.params);

    if (!parsed.ok) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: parsed.message } };
    }

    if (!Object.hasOwn(ctx.config.checks, parsed.checkId)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `unregistered check_id "${parsed.checkId}"` } };
    }

    const recipe = ctx.config.checks[parsed.checkId]!;

    if (recipe.sealed && !ctx.allowSealed) {
        return {
            jsonrpc: '2.0',
            id,
            error: { code: -32003, message: `check "${parsed.checkId}" is sealed (controller-only capability)` },
        };
    }

    if (!ctx.permittedCheckIds.includes(parsed.checkId)) {
        return {
            jsonrpc: '2.0',
            id,
            error: { code: -32003, message: `check "${parsed.checkId}" is not in the permitted check set for this attempt` },
        };
    }

    const execOut = await executor(recipe, ctx);

    return {
        jsonrpc: '2.0',
        id,
        result: {
            observationId: execOut.observation.observationId,
            checkId: recipe.id,
            outcome: execOut.observation.outcome,
            selectedCases: execOut.observation.selectedCases,
            diagnostics: execOut.diagnostics,
        },
        observation: execOut.observation,
    };
}

// ============================================================================
// Wave 1 Warm-Mode Qualification Gate & Parity Controller (PL-1 R-5)
// ============================================================================

export const REQUIRED_WARM_SNAPSHOTS = 10;
export const REQUIRED_WARM_LATENCY_RATIO = 0.5;
const QUALIFIABLE_OUTCOMES = new Set<ObservationOutcome>(['pass', 'assertionFailure']);

export interface WarmMountKey {
    subjectOid: Oid;
    treeOid: Oid;
    vendorCacheKey: Digest;
    imageDigest: Digest;
    registryDigest: Digest;
    environmentId: Digest;
}

export interface SnapshotRunSample {
    snapshotId: string;
    observation: Observation;
    persistedEffectHash: Digest | null;
    durationMs: number;
    queueTimeMs?: number;
    leakedState?: boolean;
}

export interface WarmQualificationReport {
    qualified: boolean;
    mountKeyDigest: Digest;
    pairedSnapshots: number;
    parityMatches: number;
    leaksDetected: number;
    coldMedianMs: number;
    warmMedianMs: number;
    p95ColdMs: number;
    p95WarmMs: number;
    medianLatencyRatio: number;
    reason: string;
}

function percentile(sortedAsc: readonly number[], p: number): number {
    if (sortedAsc.length === 0) return 0;
    const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));

    return sortedAsc[idx]!;
}

function median(values: readonly number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);

    return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Compares a cold reference observation against a warm candidate observation for complete
 * snapshot identity, clean state on BOTH sides, completed non-empty execution, full 7-field
 * assertion parity, and persisted-effect parity (PL-1 R-5).
 */
export function observationsMatchParity(
    cold: SnapshotRunSample,
    warm: SnapshotRunSample,
    mountKey?: WarmMountKey,
): { match: true } | { match: false; reason: string } {
    if (cold.snapshotId.trim() === '' || warm.snapshotId.trim() === '') {
        return { match: false, reason: 'snapshotId must be non-blank on both cold and warm samples' };
    }

    if (cold.snapshotId !== warm.snapshotId) {
        return { match: false, reason: `mismatched snapshot IDs (cold=${cold.snapshotId}, warm=${warm.snapshotId})` };
    }

    if (!Number.isFinite(cold.durationMs) || cold.durationMs <= 0 || !Number.isFinite(warm.durationMs) || warm.durationMs <= 0) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: invalid non-positive or non-finite duration (cold=${cold.durationMs}, warm=${warm.durationMs})` };
    }

    if (cold.leakedState === true || warm.leakedState === true) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: state leakage detected (cold=${cold.leakedState === true}, warm=${warm.leakedState === true})` };
    }

    if (cold.observation.checkId !== warm.observation.checkId) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: checkId mismatch (cold=${cold.observation.checkId}, warm=${warm.observation.checkId})` };
    }

    if (cold.observation.treeOid !== warm.observation.treeOid) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: treeOid mismatch` };
    }

    if (mountKey !== undefined) {
        if (cold.observation.subjectOid !== mountKey.subjectOid || warm.observation.subjectOid !== mountKey.subjectOid) {
            return { match: false, reason: `snapshot ${cold.snapshotId}: subjectOid does not match mountKey` };
        }
        if (cold.observation.treeOid !== mountKey.treeOid || warm.observation.treeOid !== mountKey.treeOid) {
            return { match: false, reason: `snapshot ${cold.snapshotId}: treeOid does not match mountKey` };
        }
        if (cold.observation.registryDigest !== mountKey.registryDigest || warm.observation.registryDigest !== mountKey.registryDigest) {
            return { match: false, reason: `snapshot ${cold.snapshotId}: registryDigest does not match mountKey` };
        }
        if (cold.observation.environmentId !== mountKey.environmentId || warm.observation.environmentId !== mountKey.environmentId) {
            return { match: false, reason: `snapshot ${cold.snapshotId}: environmentId does not match mountKey` };
        }
    }

    if (!QUALIFIABLE_OUTCOMES.has(cold.observation.outcome) || !QUALIFIABLE_OUTCOMES.has(warm.observation.outcome)) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: non-completed outcome cannot qualify (cold=${cold.observation.outcome}, warm=${warm.observation.outcome})` };
    }

    if (cold.observation.outcome !== warm.observation.outcome) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: outcome mismatch (cold=${cold.observation.outcome}, warm=${warm.observation.outcome})` };
    }

    if (cold.observation.executed.length === 0 || warm.observation.executed.length === 0) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: zero executed assertions cannot qualify` };
    }

    const coldTotalExec = cold.observation.executed.reduce((acc, row) => acc + row.executions, 0);
    const warmTotalExec = warm.observation.executed.reduce((acc, row) => acc + row.executions, 0);

    if (coldTotalExec <= 0 || warmTotalExec <= 0) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: assertion execution counts must be positive` };
    }

    if (digestOfJson(cold.observation.selectedCases) !== digestOfJson(warm.observation.selectedCases)) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: selectedCases mismatch` };
    }

    const summarize = (list: readonly AssertionObservation[]) => list.map((a) => [
        a.caseId,
        a.assertionId,
        a.executions,
        a.status,
        a.expectedDigest,
        a.actualRef,
        a.failureSignature,
    ]);

    if (digestOfJson(summarize(cold.observation.executed)) !== digestOfJson(summarize(warm.observation.executed))) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: executed assertions diverged` };
    }

    if (cold.observation.oracleDigest !== warm.observation.oracleDigest || cold.observation.fixtureDigest !== warm.observation.fixtureDigest) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: oracle or fixture digest diverged` };
    }

    if (cold.persistedEffectHash === null || warm.persistedEffectHash === null || cold.persistedEffectHash !== warm.persistedEffectHash) {
        return { match: false, reason: `snapshot ${cold.snapshotId}: persistedEffectHash missing or diverged` };
    }

    return { match: true };
}

/**
 * Evaluates 10+ distinct paired cold-vs-warm snapshots against the strict Wave 1 R-5 qualification gate:
 * - At least 10 DISTINCT paired snapshot IDs bound to the same check and mountKey
 * - 100% parity on selected cases, outcomes, full assertion rows, and persisted effects
 * - Zero state leakage on BOTH cold and warm sides
 * - Completed non-empty assertion executions (rejects paired timeouts, errors, zero executions)
 * - Finite positive durations with warm median <= 50% of cold median (at least 50% faster)
 */
export function evaluateWarmQualification(
    mountKey: WarmMountKey,
    pairs: readonly { cold: SnapshotRunSample; warm: SnapshotRunSample }[],
): WarmQualificationReport {
    const mountKeyDigest = digestOfJson(mountKey);
    const validTimings = pairs.every(
        (p) => Number.isFinite(p.cold.durationMs) && p.cold.durationMs > 0 && Number.isFinite(p.warm.durationMs) && p.warm.durationMs > 0,
    );
    const coldDurations = validTimings ? pairs.map((p) => p.cold.durationMs) : [];
    const warmDurations = validTimings ? pairs.map((p) => p.warm.durationMs) : [];
    const coldSorted = [...coldDurations].sort((a, b) => a - b);
    const warmSorted = [...warmDurations].sort((a, b) => a - b);
    const coldMedianMs = validTimings ? median(coldDurations) : Number.NaN;
    const warmMedianMs = validTimings ? median(warmDurations) : Number.NaN;
    const p95ColdMs = validTimings ? percentile(coldSorted, 95) : Number.NaN;
    const p95WarmMs = validTimings ? percentile(warmSorted, 95) : Number.NaN;
    const medianLatencyRatio = validTimings && coldMedianMs > 0 ? warmMedianMs / coldMedianMs : Number.POSITIVE_INFINITY;

    const seenSnapshots = new Set<string>();
    const seenCheckIds = new Set<string>();
    let parityMatches = 0;
    let leaksDetected = 0;
    let firstFailure: string | null = null;

    for (const pair of pairs) {
        if (pair.cold.leakedState === true || pair.warm.leakedState === true) leaksDetected += 1;

        if (seenSnapshots.has(pair.cold.snapshotId)) {
            if (firstFailure === null) {
                firstFailure = `duplicate snapshotId "${pair.cold.snapshotId}"; qualification requires ${REQUIRED_WARM_SNAPSHOTS} distinct snapshots`;
            }
        } else if (pair.cold.snapshotId.trim() !== '') {
            seenSnapshots.add(pair.cold.snapshotId);
        }

        seenCheckIds.add(pair.cold.observation.checkId);
        if (seenCheckIds.size > 1 && firstFailure === null) {
            firstFailure = 'all qualification pairs must belong to the same checkId';
        }

        const parity = observationsMatchParity(pair.cold, pair.warm, mountKey);

        if (parity.match) {
            parityMatches += 1;
        } else if (firstFailure === null) {
            firstFailure = parity.reason;
        }
    }

    if (seenSnapshots.size < REQUIRED_WARM_SNAPSHOTS) {
        return {
            qualified: false,
            mountKeyDigest,
            pairedSnapshots: seenSnapshots.size,
            parityMatches,
            leaksDetected,
            coldMedianMs,
            warmMedianMs,
            p95ColdMs,
            p95WarmMs,
            medianLatencyRatio,
            reason: firstFailure ?? `warm qualification requires at least ${REQUIRED_WARM_SNAPSHOTS} distinct paired snapshots (got ${seenSnapshots.size})`,
        };
    }

    if (firstFailure !== null) {
        return {
            qualified: false,
            mountKeyDigest,
            pairedSnapshots: seenSnapshots.size,
            parityMatches,
            leaksDetected,
            coldMedianMs,
            warmMedianMs,
            p95ColdMs,
            p95WarmMs,
            medianLatencyRatio,
            reason: firstFailure,
        };
    }

    if (!Number.isFinite(medianLatencyRatio) || medianLatencyRatio > REQUIRED_WARM_LATENCY_RATIO) {
        return {
            qualified: false,
            mountKeyDigest,
            pairedSnapshots: seenSnapshots.size,
            parityMatches,
            leaksDetected,
            coldMedianMs,
            warmMedianMs,
            p95ColdMs,
            p95WarmMs,
            medianLatencyRatio,
            reason: `warm median latency (${warmMedianMs.toFixed(1)}ms) did not achieve >=50% reduction vs cold (${coldMedianMs.toFixed(1)}ms)`,
        };
    }

    return {
        qualified: true,
        mountKeyDigest,
        pairedSnapshots: seenSnapshots.size,
        parityMatches,
        leaksDetected,
        coldMedianMs,
        warmMedianMs,
        p95ColdMs,
        p95WarmMs,
        medianLatencyRatio,
        reason: `qualified (${parityMatches}/${seenSnapshots.size} distinct matching snapshots, ${((1 - medianLatencyRatio) * 100).toFixed(1)}% median latency reduction)`,
    };
}

/**
 * Runtime warm-mode controller that starts disabled on cold reference, enables warm `docker exec`
 * ONLY after `qualify(...)` clears all R-5 thresholds for the exact immutable mount key,
 * invalidates immediately on any subject/mount change, and disables + quarantines on the first
 * runtime mismatch, leak, or worker timeout. Quarantine CANNOT be cleared by `qualify()` — only
 * an explicit `confirmQuiescence()` clears quarantine (PL-1 R-5).
 */
export class WarmModeController {
    private enabled = false;
    private qualifiedMountDigest: Digest | null = null;
    private quarantined = false;
    private disableReason: string | null = 'not yet qualified';
    private readonly statePath: string | null;

    constructor(options: { quarantineStatePath?: string; stateDir?: string } = {}) {
        const defaultStateDir = join(process.env['XDG_STATE_HOME'] || join(homedir(), '.local', 'state'), 'ladstack');
        this.statePath = options.quarantineStatePath ?? join(options.stateDir ?? defaultStateDir, 'warm-quarantine.json');
        this.syncQuarantineFromDisk();
    }

    /**
     * Re-reads persisted quarantine state from disk so a live controller instance NEVER dispatches
     * warm `docker exec` (including qualification trials) after another controller/process tripped
     * fault quarantine (PL-1 R-5).
     */
    private syncQuarantineFromDisk(): void {
        if (this.statePath === null || !existsSync(this.statePath)) return;

        try {
            const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as {
                quarantined?: boolean;
                disableReason?: string | null;
            };

            if (parsed.quarantined === true) {
                this.quarantined = true;
                this.enabled = false;
                this.qualifiedMountDigest = null;
                this.disableReason = parsed.disableReason ?? 'quarantined from previous fault';
            } else if (parsed.quarantined === false && this.quarantined) {
                // Honor confirmed quiescence written by another controller/process while keeping
                // warm mode disabled until re-qualified (PL-1 R-5).
                this.quarantined = false;
                this.enabled = false;
                this.qualifiedMountDigest = null;
                this.disableReason = parsed.disableReason ?? 'quiescence confirmed; re-qualification required';
            }
        } catch {
            // Corrupt quarantine state fails closed into quarantined mode!
            this.quarantined = true;
            this.enabled = false;
            this.qualifiedMountDigest = null;
            this.disableReason = 'corrupt quarantine state; confirm quiescence';
        }
    }

    private persistState(): void {
        if (this.statePath === null) return;
        mkdirSync(dirname(this.statePath), { recursive: true });
        atomicWriteFile(this.statePath, `${JSON.stringify({
            quarantined: this.quarantined,
            disableReason: this.disableReason,
        }, null, 2)}\n`);
    }

    get isWarmEnabled(): boolean {
        this.syncQuarantineFromDisk();

        return this.enabled && !this.quarantined;
    }

    get isQuarantined(): boolean {
        this.syncQuarantineFromDisk();

        return this.quarantined;
    }

    get statusReason(): string | null {
        this.syncQuarantineFromDisk();

        return this.disableReason;
    }

    qualify(
        mountKey: WarmMountKey,
        pairs: readonly { cold: SnapshotRunSample; warm: SnapshotRunSample }[],
    ): WarmQualificationReport {
        this.syncQuarantineFromDisk();
        const report = evaluateWarmQualification(mountKey, pairs);

        if (this.quarantined) {
            this.enabled = false;
            this.qualifiedMountDigest = null;

            return {
                ...report,
                qualified: false,
                reason: 'lane is fault-quarantined; confirm quiescence before re-qualifying warm mode',
            };
        }

        if (report.qualified) {
            this.enabled = true;
            this.qualifiedMountDigest = report.mountKeyDigest;
            this.disableReason = null;
        } else {
            this.enabled = false;
            this.qualifiedMountDigest = null;
            this.disableReason = report.reason;
        }

        return report;
    }

    /** Returns true ONLY when warm mode is qualified for this exact immutable mount key. */
    canUseWarmFor(mountKey: WarmMountKey): boolean {
        this.syncQuarantineFromDisk();
        if (!this.isWarmEnabled) return false;
        const currentDigest = digestOfJson(mountKey);

        if (currentDigest !== this.qualifiedMountDigest) {
            this.enabled = false;
            this.qualifiedMountDigest = null;
            this.disableReason = 'immutable mount/subject changed; recreating on cold reference';

            return false;
        }

        return true;
    }

    /**
     * Returns true ONLY when this controller is NOT quarantined (including persisted quarantine from
     * any other live controller/process) and `mountKey` has valid immutable bindings, permitting
     * qualification-trial execution prior to `qualify()` (PL-1 R-5).
     */
    canRunQualificationTrial(mountKey: WarmMountKey): boolean {
        this.syncQuarantineFromDisk();
        if (this.quarantined) return false;

        return mountKey.subjectOid.trim() !== ''
            && mountKey.treeOid.trim() !== ''
            && mountKey.vendorCacheKey.trim() !== ''
            && mountKey.imageDigest.trim() !== ''
            && mountKey.registryDigest.trim() !== ''
            && mountKey.environmentId.trim() !== '';
    }

    /**
     * Immediately disables warm mode and quarantines the lane on any warm timeout,
     * parity mismatch, or leaked service state until quiescence is explicitly confirmed (PL-1 R-5).
     */
    tripOnFault(reason: string): void {
        this.enabled = false;
        this.quarantined = true;
        this.qualifiedMountDigest = null;
        this.disableReason = reason;
        this.persistState();
    }

    /** Clears quarantine ONLY after the caller confirms worker/container quiescence. */
    confirmQuiescence(): void {
        this.quarantined = false;
        if (!this.enabled) {
            this.disableReason = 'quiescence confirmed; re-qualification required';
        }
        this.persistState();
    }
}
