import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    existsSync,
    fstatSync,
    fsyncSync,
    ftruncateSync,
    mkdirSync,
    openSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Exit code returned by `flock -n -E 75` when another open file description holds the lock. */
const FLOCK_BUSY_EXIT = 75;

/** Git environment variables that redirect repository, worktree, index, or config resolution. */
const GIT_ROUTING_ENV_KEYS = [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_SYSTEM',
    'GIT_NAMESPACE',
    'GIT_PREFIX',
] as const;

/** Returns a copy of `baseEnv` with Git repository/worktree/index routing variables stripped. */
export function cleanGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const cleaned: NodeJS.ProcessEnv = { ...baseEnv };

    for (const key of GIT_ROUTING_ENV_KEYS) {
        delete cleaned[key];
    }

    return cleaned;
}

/** Error thrown when an interior line of a JSONL log is corrupt and cannot be safely ignored. */
export class JsonlCorruptionError extends Error {
    readonly path: string;
    readonly line: number;

    constructor(path: string, line: number, detail: string) {
        super(`${path} has corrupt JSONL on interior line ${line}: ${detail}`);
        this.name = 'JsonlCorruptionError';
        this.path = path;
        this.line = line;
    }
}

/** Error thrown when a lock cannot be acquired because another writer holds it. */
export class LockBusyError extends Error {
    readonly lockPath: string;
    readonly holderPid: number | null;

    constructor(lockPath: string, holderPid: number | null, detail?: string) {
        const who = holderPid === null ? '' : ` (held by process ${holderPid})`;
        super(detail ?? `another LAD process holds the lock ${lockPath}${who}`);
        this.name = 'LockBusyError';
        this.lockPath = lockPath;
        this.holderPid = holderPid;
    }
}

export interface FileLock {
    readonly lockPath: string;
    readonly active: boolean;
    release(): void;
}

export interface RepositoryLease extends FileLock {
    readonly commonDir: string;
    readonly pid: number;
    readonly acquiredAt: string;
}

export interface GitCommonDirInfo {
    readonly commonDir: string;
    readonly isGit: boolean;
}

/**
 * Resolves the repository's canonical shared Git common directory (ignoring inherited GIT_* routing
 * variables) so the main checkout and every linked worktree share one lock and state identity.
 * Falls back to the real path for non-Git test directories.
 */
export function detectGitCommonDir(repository: string): GitCommonDirInfo {
    const absolute = resolve(repository);

    if (existsSync(absolute)) {
        const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
            cwd: absolute,
            env: cleanGitEnv(),
            encoding: 'utf8',
        });

        if (result.status === 0) {
            const common = result.stdout.trim();

            if (common !== '') {
                try {
                    return { commonDir: realpathSync(common), isGit: true };
                } catch {
                    return { commonDir: resolve(common), isGit: true };
                }
            }
        }
    }

    try {
        return { commonDir: realpathSync(absolute), isGit: false };
    } catch {
        return { commonDir: absolute, isGit: false };
    }
}

/** Canonical shared Git common directory (or real directory path for non-Git directories). */
export function canonicalGitCommonDir(repository: string): string {
    return detectGitCommonDir(repository).commonDir;
}

/** Enumerates all checkout paths belonging to the same Git repository via `git worktree list`. */
export function linkedWorktreePaths(repository: string): string[] {
    const absolute = resolve(repository);

    if (!existsSync(absolute)) return [];

    const result = spawnSync('git', ['worktree', 'list', '--porcelain'], {
        cwd: absolute,
        env: cleanGitEnv(),
        encoding: 'utf8',
    });

    if (result.status !== 0) return [];

    const paths: string[] = [];

    for (const line of result.stdout.split('\n')) {
        if (!line.startsWith('worktree ')) continue;

        const raw = line.slice('worktree '.length).trim();

        if (raw === '') continue;

        try {
            paths.push(realpathSync(raw));
        } catch {
            paths.push(resolve(raw));
        }
    }

    return paths;
}

/**
 * Persistent regular lock inode anchored inside the repository's canonical Git common directory
 * (`<git-common-dir>/lad/repo.lock`, or `<dir>/.lad.lock` for non-Git directories). Never depends
 * on `XDG_STATE_HOME` and is never unlinked.
 */
export function repositoryLockPath(repository: string): string {
    const { commonDir, isGit } = detectGitCommonDir(repository);

    return isGit ? join(commonDir, 'lad', 'repo.lock') : join(commonDir, '.lad.lock');
}

function lockMetadataPath(lockPath: string): string {
    return `${lockPath}.meta.json`;
}

function readHolderPid(lockPath: string): number | null {
    const meta = lockMetadataPath(lockPath);

    if (!existsSync(meta)) return null;

    try {
        const parsed = JSON.parse(readFileSync(meta, 'utf8')) as { pid?: unknown };

        return typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) ? parsed.pid : null;
    } catch {
        return null;
    }
}

/**
 * Opens a persistent lock inode without following symlinks and verifies it is a regular file.
 * Node's libuv opens descriptors with O_CLOEXEC, so unrelated child processes never inherit it.
 */
function openPersistentLockFile(lockPath: string): number {
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });

    const flags = constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(lockPath, flags, 0o600);

    try {
        if (!fstatSync(fd).isFile()) {
            throw new Error(`lock path ${lockPath} is not a regular file`);
        }

        return fd;
    } catch (error) {
        closeSync(fd);
        throw error;
    }
}

/**
 * Acquires a non-blocking exclusive kernel flock on the open file description of `fd` by passing
 * it explicitly as fd 3 to `flock -n -E 75 3`. Because `fd` remains open in this process, the
 * kernel lock stays active until `closeSync(fd)` is called (or this process exits).
 */
function tryFlockExclusive(fd: number): boolean {
    const result = spawnSync('flock', ['-n', '-E', String(FLOCK_BUSY_EXIT), '3'], {
        stdio: ['ignore', 'ignore', 'pipe', fd],
        encoding: 'utf8',
    });

    if (result.error !== undefined) {
        throw new Error(`flock is unavailable, so exclusive file locking cannot proceed: ${result.error.message}`);
    }

    if (result.status === 0) return true;
    if (result.status === FLOCK_BUSY_EXIT) return false;

    throw new Error(`flock failed on lock descriptor with exit ${result.status ?? 'signal'}: ${(result.stderr ?? '').trim()}`);
}

function sleepSync(ms: number): void {
    if (ms <= 0) return;

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Acquires an exclusive kernel lock on a persistent regular inode. Never steals a held lock by age
 * and never unlinks the lock inode. Returns null when `waitMs` elapses without acquiring.
 */
export function acquireFileLock(lockPath: string, options: { waitMs?: number; pollMs?: number } = {}): FileLock | null {
    const waitMs = options.waitMs ?? 0;
    const pollMs = Math.max(5, options.pollMs ?? 15);
    const deadline = Date.now() + waitMs;

    while (true) {
        const fd = openPersistentLockFile(lockPath);

        try {
            if (tryFlockExclusive(fd)) {
                let open = true;

                return {
                    lockPath,
                    get active() {
                        return open;
                    },
                    release() {
                        if (!open) return;

                        open = false;
                        closeSync(fd);
                    },
                };
            }
        } catch (error) {
            closeSync(fd);
            throw error;
        }

        closeSync(fd);

        const remaining = deadline - Date.now();

        if (remaining <= 0) return null;

        sleepSync(Math.min(pollMs, remaining));
    }
}

/** Runs `fn` while holding an exclusive kernel lock on `lockPath`. */
export function withFileLock<T>(lockPath: string, fn: () => T, options: { waitMs?: number; pollMs?: number } = {}): T {
    const lock = acquireFileLock(lockPath, { waitMs: options.waitMs ?? 30_000, pollMs: options.pollMs });

    if (lock === null) {
        throw new LockBusyError(lockPath, readHolderPid(lockPath));
    }

    try {
        return fn();
    } finally {
        lock.release();
    }
}

/** Runs an async function while holding an exclusive kernel lock on `lockPath`. */
export async function withFileLockAsync<T>(lockPath: string, fn: () => Promise<T>, options: { waitMs?: number; pollMs?: number } = {}): Promise<T> {
    const lock = acquireFileLock(lockPath, { waitMs: options.waitMs ?? 30_000, pollMs: options.pollMs });

    if (lock === null) {
        throw new LockBusyError(lockPath, readHolderPid(lockPath));
    }

    try {
        return await fn();
    } finally {
        lock.release();
    }
}

/**
 * Acquires the exclusive OS repository lease keyed by canonical git-common-dir.
 * Returns null if another LAD process currently holds the lease.
 */
export function acquireRepositoryLease(repository: string, options: { waitMs?: number; pollMs?: number } = {}): RepositoryLease | null {
    const commonDir = canonicalGitCommonDir(repository);
    const lockPath = repositoryLockPath(repository);
    const lock = acquireFileLock(lockPath, options);

    if (lock === null) return null;

    const acquiredAt = new Date().toISOString();

    try {
        atomicWriteFile(lockMetadataPath(lockPath), `${JSON.stringify({ pid: process.pid, acquiredAt, repository: resolve(repository), commonDir }, null, 2)}\n`);
    } catch {
        // Metadata is purely informational; failing to write it does not weaken kernel exclusion.
    }

    return {
        lockPath,
        commonDir,
        pid: process.pid,
        acquiredAt,
        get active() {
            return lock.active;
        },
        release() {
            if (!lock.active) return;

            try {
                rmSync(lockMetadataPath(lockPath), { force: true });
            } catch {
                // Ignore metadata cleanup failure; lock release is authoritative.
            }

            lock.release();
        },
    };
}

/** Acquires the repository lease or throws LockBusyError naming the current holder PID metadata. */
export function requireRepositoryLease(repository: string, options: { waitMs?: number; pollMs?: number } = {}): RepositoryLease {
    const lease = acquireRepositoryLease(repository, options);

    if (lease === null) {
        const lockPath = repositoryLockPath(repository);
        const holder = readHolderPid(lockPath);

        throw new LockBusyError(lockPath, holder, `another LAD process holds the repository lease for ${resolve(repository)}${holder === null ? '' : ` (pid ${holder})`}`);
    }

    return lease;
}

/** Probes whether another open file description currently holds the repository lease. */
export function isRepositoryLocked(repository: string): boolean {
    const lockPath = repositoryLockPath(repository);

    if (!existsSync(lockPath)) return false;

    const probe = acquireFileLock(lockPath, { waitMs: 0 });

    if (probe === null) return true;

    probe.release();

    return false;
}

/** Runs synchronous work under the exclusive repository lease. */
export function withRepositoryLease<T>(repository: string, fn: (lease: RepositoryLease) => T, options: { waitMs?: number; pollMs?: number } = {}): T {
    const lease = requireRepositoryLease(repository, options);

    try {
        return fn(lease);
    } finally {
        lease.release();
    }
}

/** Runs asynchronous work under the exclusive repository lease. */
export async function withRepositoryLeaseAsync<T>(repository: string, fn: (lease: RepositoryLease) => Promise<T>, options: { waitMs?: number; pollMs?: number } = {}): Promise<T> {
    const lease = requireRepositoryLease(repository, options);

    try {
        return await fn(lease);
    } finally {
        lease.release();
    }
}

export interface DurabilityOps {
    open?: (path: string, flags: number, mode?: number) => number;
    write?: (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => number;
    fsync?: (fd: number) => void;
    close?: (fd: number) => void;
    rename?: (oldPath: string, newPath: string) => void;
}

/**
 * Writes every byte of `data` to `fd`, looping across short/partial writes until completion.
 * Throws immediately if the underlying write reports zero progress.
 */
export function writeAllSync(
    fd: number,
    data: Buffer,
    position: number | null = null,
    writeFn: (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => number = writeSync,
): void {
    let written = 0;

    while (written < data.length) {
        const pos = position === null ? null : position + written;
        const count = writeFn(fd, data, written, data.length - written, pos);

        if (count <= 0) {
            throw new Error(`short write: wrote ${written} of ${data.length} bytes`);
        }

        written += count;
    }
}

/**
 * Probes whether a directory's filesystem supports durable directory `fsync`.
 * Fails closed on any error (including `EINVAL`, `EIO`, `ENOTSUP`, `EOPNOTSUPP`).
 */
export function qualifyDirectoryDurability(
    directory: string,
    ops: Pick<DurabilityOps, 'open' | 'fsync' | 'close'> = {},
): { durable: boolean; reason: string | null } {
    const open = ops.open ?? openSync;
    const fsync = ops.fsync ?? fsyncSync;
    const close = ops.close ?? closeSync;
    let fd: number;

    try {
        fd = open(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
    } catch (error) {
        return { durable: false, reason: `cannot open directory for durability check: ${(error as Error).message}` };
    }

    try {
        fsync(fd);

        return { durable: true, reason: null };
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';

        return { durable: false, reason: `directory fsync failed with ${code}: ${(error as Error).message}` };
    } finally {
        close(fd);
    }
}

/**
 * Fsyncs a directory so renames and creations inside it are durable across crashes (AU-18).
 * Propagates EVERY durability failure (including `EIO`, `EINVAL`, `ENOTSUP`, `EOPNOTSUPP`, `ENOSPC`, `EROFS`)
 * instead of silently acknowledging an unqualified or undurable state transition.
 */
export function fsyncDirectory(directory: string, ops: Pick<DurabilityOps, 'open' | 'fsync' | 'close'> = {}): void {
    const open = ops.open ?? openSync;
    const fsync = ops.fsync ?? fsyncSync;
    const close = ops.close ?? closeSync;
    const fd = open(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));

    try {
        fsync(fd);
    } finally {
        close(fd);
    }
}

/**
 * Writes `content` atomically using a unique same-directory temporary file, complete write loop,
 * file fsync, atomic rename, and parent-directory fsync.
 */
export function atomicWriteFile(path: string, content: string | Buffer, ops: DurabilityOps = {}): void {
    const directory = dirname(path);

    mkdirSync(directory, { recursive: true });

    const open = ops.open ?? openSync;
    const write = ops.write ?? writeSync;
    const fsync = ops.fsync ?? fsyncSync;
    const close = ops.close ?? closeSync;
    const rename = ops.rename ?? renameSync;
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const fd = open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o644);

    try {
        writeAllSync(fd, data, 0, write);
        fsync(fd);
    } catch (error) {
        close(fd);
        rmSync(tmp, { force: true });
        throw error;
    }

    close(fd);
    rename(tmp, path);
    fsyncDirectory(directory, { open: ops.open, fsync: ops.fsync, close: ops.close });
}

/**
 * Inspects a JSONL buffer for valid complete lines, interior corruption, and a possible torn
 * trailing fragment. Throws JsonlCorruptionError on any malformed interior line.
 */
function inspectJsonlBuffer<T>(path: string, raw: Buffer): { items: T[]; validEndByte: number; tornTail: Buffer | null } {
    if (raw.length === 0) {
        return { items: [], validEndByte: 0, tornTail: null };
    }

    const items: T[] = [];
    let offset = 0;
    let lineNumber = 0;

    while (offset < raw.length) {
        lineNumber += 1;
        const newline = raw.indexOf(0x0a, offset);

        if (newline === -1) {
            const tail = raw.subarray(offset);
            const text = tail.toString('utf8').trim();

            if (text === '') {
                return { items, validEndByte: offset, tornTail: tail.length > 0 ? tail : null };
            }

            // An unterminated final fragment is treated as a torn tail so recovery can quarantine it.
            return { items, validEndByte: offset, tornTail: tail };
        }

        const slice = raw.subarray(offset, newline);
        const text = slice.toString('utf8').trim();
        const isLastLine = newline === raw.length - 1;

        if (text === '') {
            offset = newline + 1;
            continue;
        }

        try {
            items.push(JSON.parse(text) as T);
            offset = newline + 1;
        } catch (error) {
            if (isLastLine) {
                return { items, validEndByte: offset, tornTail: raw.subarray(offset) };
            }

            throw new JsonlCorruptionError(path, lineNumber, (error as Error).message);
        }
    }

    return { items, validEndByte: offset, tornTail: null };
}

/**
 * Reads a JSONL file without mutating it. Tolerates an incomplete/corrupt trailing fragment
 * (reporting `tornTail: true`), while throwing JsonlCorruptionError on interior corruption.
 */
export function readJsonlSafe<T>(path: string): { items: T[]; tornTail: boolean } {
    if (!existsSync(path)) {
        return { items: [], tornTail: false };
    }

    const raw = readFileSync(path);
    const parsed = inspectJsonlBuffer<T>(path, raw);

    return { items: parsed.items, tornTail: parsed.tornTail !== null };
}

export interface AppendJsonlOptions {
    waitMs?: number;
    /** When set, skips appending if an existing record already has `record[field] === value`. */
    dedupeKey?: { field: string; value: string };
}

/**
 * Appends one JSONL line under a persistent kernel file lock. Before appending, isolates any
 * torn trailing fragment into a durably synced sibling quarantine file and truncates back to
 * the last valid newline boundary. Stops with JsonlCorruptionError if interior corruption exists.
 */
function lockedAppendEncodedJsonlLine(
    path: string,
    encodedLine: string,
    options: AppendJsonlOptions = {},
): { quarantined: string | null; deduplicated: boolean } {
    mkdirSync(dirname(path), { recursive: true });

    return withFileLock(`${path}.lock`, () => {
        let quarantined: string | null = null;
        let deduplicated = false;
        const created = !existsSync(path);
        const fd = openSync(path, constants.O_CREAT | constants.O_RDWR, 0o644);

        try {
            const raw = readFileSync(path);
            const inspected = inspectJsonlBuffer<unknown>(path, raw);

            if (inspected.tornTail !== null && inspected.tornTail.length > 0) {
                quarantined = `${path}.torn.${Date.now()}.${randomUUID().slice(0, 8)}.log`;
                atomicWriteFile(quarantined, inspected.tornTail);
                ftruncateSync(fd, inspected.validEndByte);
                fsyncSync(fd);
            }

            if (options.dedupeKey !== undefined) {
                const { field, value } = options.dedupeKey;
                const duplicate = inspected.items.some(
                    (item) => item !== null && typeof item === 'object' && (item as Record<string, unknown>)[field] === value,
                );

                if (duplicate) {
                    deduplicated = true;

                    return { quarantined, deduplicated };
                }
            }

            const line = Buffer.from(`${encodedLine}\n`, 'utf8');
            const writeOffset = inspected.tornTail !== null ? inspected.validEndByte : raw.length;

            writeAllSync(fd, line, writeOffset);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }

        if (created) {
            fsyncDirectory(dirname(path));
        }

        return { quarantined, deduplicated };
    }, options);
}

/**
 * Appends one structured JSONL record under a persistent kernel file lock with torn-tail
 * quarantine, interior-corruption refusal, complete-byte writes, and optional ID deduplication.
 */
export function lockedAppendJsonl(path: string, record: unknown, options: AppendJsonlOptions = {}): { quarantined: string | null; deduplicated: boolean } {
    return lockedAppendEncodedJsonlLine(path, JSON.stringify(record), options);
}

/**
 * Appends one raw runtime JSONL transcript line under the same kernel lock, torn-tail quarantine,
 * and interior-corruption checks as structured logs. Valid single-line JSON records are written
 * verbatim to preserve runtime format; non-JSON diagnostic lines are wrapped so the stream stays
 * valid JSONL for future recovery checks.
 */
export function lockedAppendRawJsonlLine(path: string, rawLine: string, options: { waitMs?: number } = {}): { quarantined: string | null } {
    const normalized = rawLine.replace(/\r?\n$/, '');
    let encoded: string;

    if (!normalized.includes('\n') && normalized.trim() !== '') {
        try {
            JSON.parse(normalized);
            encoded = normalized;
        } catch {
            encoded = JSON.stringify({ raw: normalized });
        }
    } else {
        encoded = JSON.stringify({ raw: normalized });
    }

    const result = lockedAppendEncodedJsonlLine(path, encoded, options);

    return { quarantined: result.quarantined };
}
