import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { cleanGitEnv } from './ownership.ts';
import { withIsolatedBaseline } from './candidate.ts';

const LAD_INDEX_LOCK_OWNER = 'lad-worktree-index-hold';

function readProcStartTime(pid: number): string | null {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const closeParen = stat.lastIndexOf(')');

        if (closeParen === -1) return null;

        const fields = stat.slice(closeParen + 2).trim().split(/\s+/);

        // Field 22 in /proc/<pid>/stat is index 19 after ") ".
        return fields[19] ?? null;
    } catch {
        return null;
    }
}

function isProcessAlive(pid: number, expectedStartTime: string | null): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;

    try {
        process.kill(pid, 0);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
            return false;
        }
    }

    if (expectedStartTime !== null) {
        const liveStartTime = readProcStartTime(pid);

        if (liveStartTime !== null && liveStartTime !== expectedStartTime) {
            return false;
        }
    }

    return true;
}

/**
 * Returns true ONLY when `lockPath` is a regular file containing LAD's structured index-hold
 * marker whose creating process is provably dead. Genuine Git binary `DIRC` locks or live LAD
 * locks always return false and are never touched (AU-19).
 */
function isStaleLadIndexLock(lockPath: string): boolean {
    let fd: number | null = null;

    try {
        fd = openSync(lockPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        const buf = Buffer.alloc(512);
        const bytesRead = readSync(fd, buf, 0, buf.length, 0);
        const text = buf.subarray(0, bytesRead).toString('utf8').trim();

        if (!text.startsWith('{')) return false;

        const parsed = JSON.parse(text) as { owner?: unknown; pid?: unknown; startTime?: unknown };

        if (parsed.owner !== LAD_INDEX_LOCK_OWNER || typeof parsed.pid !== 'number') {
            return false;
        }

        const expectedStart = typeof parsed.startTime === 'string' ? parsed.startTime : null;

        return !isProcessAlive(parsed.pid, expectedStart);
    } catch {
        return false;
    } finally {
        if (fd !== null) {
            try {
                closeSync(fd);
            } catch {
                // Ignore close failure.
            }
        }
    }
}

function writeLadIndexLock(lockPath: string): void {
    const payload = `${JSON.stringify({
        owner: LAD_INDEX_LOCK_OWNER,
        pid: process.pid,
        startTime: readProcStartTime(process.pid),
        at: new Date().toISOString(),
    })}\n`;
    const buf = Buffer.from(payload, 'utf8');
    // AU-19: Loop short writes to completion, fsync, and verify complete staging file size BEFORE
    // atomically publishing at `lockPath` via POSIX `link(2)` so neither a SIGKILL nor a positive
    // short write can EVER expose a partial/malformed `index.lock`!
    const tmpPath = `${lockPath}.lad-tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    const fd = openSync(
        tmpPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW,
        0o600,
    );
    let wroteComplete = false;

    try {
        let offset = 0;

        while (offset < buf.length) {
            const written = writeSync(fd, buf, offset, buf.length - offset, offset);

            if (written <= 0) {
                throw new Error(`short write made zero progress on ${tmpPath} (${offset}/${buf.length} bytes)`);
            }

            offset += written;
        }

        fsyncSync(fd);

        const staged = fstatSync(fd);

        if (staged.size !== buf.length) {
            throw new Error(`staged LAD index lock size mismatch on ${tmpPath} (${staged.size} != ${buf.length})`);
        }

        wroteComplete = true;
    } finally {
        closeSync(fd);

        if (!wroteComplete) {
            try {
                unlinkSync(tmpPath);
            } catch {
                // Best-effort cleanup of incomplete staging file.
            }
        }
    }

    try {
        try {
            linkSync(tmpPath, lockPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST' && isStaleLadIndexLock(lockPath)) {
                try {
                    unlinkSync(lockPath);
                } catch {
                    // Lost race to another unlinker; retry will report if genuinely busy.
                }

                linkSync(tmpPath, lockPath);
            } else {
                throw error;
            }
        }
    } finally {
        try {
            unlinkSync(tmpPath);
        } catch {
            // Best-effort cleanup of private staging name; lockPath retains the hard-linked inode.
        }
    }
}

export interface WorktreeHeadHold {
    gitDir: string;
    release: () => Promise<void>;
}

export interface WorktreeInfo {
    path: string;
    head: string | null;
    /** Full branch ref (e.g. refs/heads/develop), or null when detached/bare. */
    branch: string | null;
    detached: boolean;
    bare: boolean;
    /** True when Git records this worktree as locked (`git worktree lock` / `--lock`) (AU-20). */
    locked: boolean;
}

export interface MergeOutcome {
    merged: boolean;
    detail: string;
    /** Whether a failed merge left a clean state after `git merge --abort`. */
    aborted?: boolean;
    /** Set when `MERGE_HEAD` remained or `git merge --abort` failed. */
    abortDetail?: string;
}

/**
 * The git operations lad needs. It never pushes, rebases, resets, or
 * force-pushes, and it never discards changes; those commands don't appear here.
 * It deletes a branch only with git branch -d (or conditional exact-tip ref delete),
 * which refuses a branch that is not merged.
 */
export class Git {
    private readonly root: string;

    constructor(root: string) {
        this.root = root;
    }

    rootDir(): string {
        return this.root;
    }

    private run(args: string[], input?: string): { status: number; stdout: string; stderr: string } {
        // core.quotePath=false: a name with a character outside ASCII prints as it is, in every message that shows a path.
        // Strip inherited GIT_* routing variables so external wrappers cannot redirect repository/index mutations.
        const result = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
            cwd: this.root,
            env: cleanGitEnv(),
            encoding: 'utf8',
            input,
            maxBuffer: 64 * 1024 * 1024,
        });

        return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    }

    private must(args: string[], input?: string): string {
        const result = this.run(args, input);

        if (result.status !== 0) {
            throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
        }

        return result.stdout;
    }

    isRepository(): boolean {
        return this.run(['rev-parse', '--git-dir']).status === 0;
    }

    gitDir(): string {
        return this.must(['rev-parse', '--path-format=absolute', '--git-dir']).trim();
    }

    gitCommonDir(): string {
        return this.must(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    }

    topLevel(): string {
        return this.must(['rev-parse', '--path-format=absolute', '--show-toplevel']).trim();
    }

    /** Storage object format of this repository (`sha1` or `sha256`). */
    objectFormat(): 'sha1' | 'sha256' {
        const result = this.run(['rev-parse', '--show-object-format']);

        return result.status === 0 && result.stdout.trim() === 'sha256' ? 'sha256' : 'sha1';
    }

    /** Verifies this repository's top-level worktree and git-dir both live inside `expectedDir`. */
    verifyPrivateCheckout(expectedDir: string): void {
        const expected = realpathSync(resolve(expectedDir));
        const actualTop = realpathSync(this.topLevel());
        const actualGit = realpathSync(this.gitDir());

        if (actualTop !== expected || (actualGit !== expected && !actualGit.startsWith(`${expected}${sep}`))) {
            throw new Error(`private checkout isolation violated: expected ${expected}, resolved worktree=${actualTop}, gitDir=${actualGit}`);
        }
    }

    head(): string {
        return this.must(['rev-parse', 'HEAD']).trim();
    }

    /** The full ID of the commit that a revision names. Throws when it names none. */
    resolve(revision: string): string {
        const result = this.run(['rev-parse', '--verify', '--quiet', `${revision}^{commit}`]);

        if (result.status !== 0) {
            throw new Error(`${revision} names no commit in this repository`);
        }

        return result.stdout.trim();
    }

    /** Resolves an exact full ref (e.g. refs/heads/develop) to its OID without fuzzy matching. */
    resolveExactRef(fullRef: string): string | null {
        const result = this.run(['show-ref', '--verify', '--hash', fullRef]);

        return result.status === 0 && result.stdout.trim() !== '' ? result.stdout.trim() : null;
    }

    /** Returns the target of a symbolic ref (e.g. refs/heads/main), or null if the ref is direct/absent. */
    symbolicRef(ref: string): string | null {
        const result = this.run(['symbolic-ref', '--quiet', ref]);

        return result.status === 0 && result.stdout.trim() !== '' ? result.stdout.trim() : null;
    }

    /** True only when `fullRef` is an existing direct local branch ref (`refs/heads/...`), not a symbolic alias. */
    isDirectLocalBranch(fullRef: string): boolean {
        return fullRef.startsWith('refs/heads/') && this.symbolicRef(fullRef) === null && this.resolveExactRef(fullRef) !== null;
    }

    /** Exact ordered parent commit OIDs of a commit object. */
    parentsOf(oid: string): string[] {
        const line = this.must(['rev-list', '--parents', '-n', '1', oid]).trim();

        return line.split(/\s+/).slice(1);
    }

    /** Whether a commit object and its root tree exist in this repository's object database. */
    commitExistsInOdb(oid: string): boolean {
        return this.run(['cat-file', '-e', `${oid}^{commit}`]).status === 0
            && this.run(['cat-file', '-e', `${oid}^{tree}`]).status === 0;
    }

    /** Lists every linked worktree attached to this repository. */
    worktrees(): WorktreeInfo[] {
        const output = this.must(['worktree', 'list', '--porcelain']);
        const blocks = output.trim().split(/\n\n+/).filter((block) => block.trim() !== '');

        return blocks.map((block) => {
            let path = '';
            let head: string | null = null;
            let branch: string | null = null;
            let detached = false;
            let bare = false;
            let locked = false;

            for (const line of block.split('\n')) {
                if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim();
                else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim();
                else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim();
                else if (line === 'detached') detached = true;
                else if (line === 'bare') bare = true;
                else if (line === 'locked' || line.startsWith('locked ')) locked = true;
            }

            return { path, head, branch, detached, bare, locked };
        });
    }

    /** Returns the name of an active Git state marker (MERGE_HEAD, REBASE_HEAD, sequencer, etc.), or null when idle. */
    inProgressOperation(): string | null {
        const dir = this.gitDir();
        const markers = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer'];

        return markers.find((marker) => existsSync(join(dir, marker))) ?? null;
    }

    /**
     * Executes an atomic `--no-deref` reference transaction via `git update-ref --stdin`
     * with explicit `start`, `prepare`, and `commit` steps.
     */
    updateRefsTransaction(commands: string[]): { ok: boolean; stderr: string } {
        const script = ['start', ...commands, 'prepare', 'commit', ''].join('\n');
        const result = this.run(['update-ref', '--no-deref', '--stdin'], script);

        return { ok: result.status === 0, stderr: result.stderr.trim() };
    }

    /**
     * Executes an interactive two-phase `--no-deref` reference transaction via `git update-ref --stdin`:
     * sends `start`, updates, and `prepare`, waits for Git's `prepare: ok` acknowledgment (confirming
     * ref locks are held), invokes `beforeCommit`, and commits only if `beforeCommit` succeeds; if
     * `beforeCommit` throws, sends `abort` so zero refs move (AU-19).
     */
    async updateRefsTransactionInteractive(
        commands: string[],
        beforeCommit?: () => void | Promise<void>,
        worktreeCwd?: string,
    ): Promise<{ ok: boolean; stderr: string; abortedByCallback?: boolean; callbackError?: unknown }> {
        return new Promise((resolvePromise) => {
            const child = spawn('git', ['-c', 'core.quotePath=false', 'update-ref', '--no-deref', '--stdin'], {
                cwd: worktreeCwd ?? this.root,
                env: cleanGitEnv(),
                stdio: ['pipe', 'pipe', 'pipe'],
            });

            let stdoutBuf = '';
            let stderrBuf = '';
            let prepared = false;
            let settled = false;
            let abortedByCallback = false;
            let callbackError: unknown;
            let callbackErr = '';

            const finish = (ok: boolean, stderr: string): void => {
                if (settled) return;

                settled = true;
                resolvePromise({
                    ok,
                    stderr: stderr.trim(),
                    ...(abortedByCallback ? { abortedByCallback: true, callbackError } : {}),
                });
            };

            child.stderr.on('data', (chunk: Buffer) => {
                stderrBuf += chunk.toString('utf8');
            });

            child.stdout.on('data', (chunk: Buffer) => {
                stdoutBuf += chunk.toString('utf8');

                if (prepared) return;

                const lines = stdoutBuf.split('\n').map((line) => line.trim());

                if (!lines.includes('prepare: ok')) return;

                prepared = true;

                void (async () => {
                    try {
                        await beforeCommit?.();
                        child.stdin.write('commit\n');
                        child.stdin.end();
                    } catch (error) {
                        abortedByCallback = true;
                        callbackError = error;
                        callbackErr = (error as Error).message;

                        try {
                            child.stdin.write('abort\n');
                            child.stdin.end();
                        } catch {
                            // Ignore closed pipe if git already exited.
                        }
                    }
                })();
            });

            child.on('error', (error) => {
                finish(false, error.message);
            });

            child.on('close', (code) => {
                if (abortedByCallback) {
                    finish(false, callbackErr || stderrBuf || 'transaction aborted before commit');

                    return;
                }

                finish(code === 0 && prepared, stderrBuf || (prepared ? '' : 'git update-ref exited before prepare: ok'));
            });

            child.stdin.write(`${['start', ...commands, 'prepare', ''].join('\n')}`);
        });
    }

    /**
     * Acquires native Git `HEAD.lock` verification holds across the main checkout and every
     * linked worktree EXCEPT `excludedWorktreePath` using `git --git-dir=<dir> update-ref --no-deref --stdin`
     * (`start` -> `verify HEAD <oid>` -> `prepare`). While these holds remain open through `commit`,
     * Git itself rejects any concurrent `switch`, `checkout --ignore-other-worktrees`, or `symbolic-ref HEAD`
     * in every existing foreign worktree and the delegated root (AU-19).
     */
    async holdOtherWorktreeHeads(excludedWorktreePath: string): Promise<{ ok: true; holds: WorktreeHeadHold[] } | { ok: false; stderr: string }> {
        const realOrRes = (p: string): string => {
            try {
                return realpathSync(p);
            } catch {
                return resolve(p);
            }
        };
        const excludedReal = realOrRes(excludedWorktreePath);
        const commonDirRes = this.run(['rev-parse', '--git-common-dir']);

        if (commonDirRes.status !== 0) {
            return { ok: false, stderr: commonDirRes.stderr.trim() || 'could not resolve git common dir' };
        }

        const commonDir = realOrRes(resolve(this.root, commonDirRes.stdout.trim()));
        const targetGitDirs: string[] = [];
        const mainWorktreeRoot = dirname(commonDir);

        if (realOrRes(mainWorktreeRoot) !== excludedReal && existsSync(join(commonDir, 'HEAD'))) {
            targetGitDirs.push(commonDir);
        }

        const worktreesDir = join(commonDir, 'worktrees');

        if (existsSync(worktreesDir)) {
            for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
                if (!entry.isDirectory()) continue;

                const adminDir = join(worktreesDir, entry.name);
                const gitdirFile = join(adminDir, 'gitdir');

                if (!existsSync(join(adminDir, 'HEAD'))) continue;

                if (existsSync(gitdirFile)) {
                    const wtDotGit = readFileSync(gitdirFile, 'utf8').trim();
                    const wtPath = realOrRes(dirname(resolve(adminDir, wtDotGit)));

                    if (wtPath === excludedReal) continue;
                }

                targetGitDirs.push(adminDir);
            }
        }

        const holds: WorktreeHeadHold[] = [];
        const releaseAll = async (): Promise<void> => {
            await Promise.all(holds.map((hold) => hold.release()));
        };

        for (const adminDir of targetGitDirs) {
            // AU-19: Acquire BOTH `<adminDir>/index.lock` (stopping `git switch`/`checkout` BEFORE
            // `unpack_trees` can touch a foreign worktree's index or files!) AND `<adminDir>/HEAD.lock`
            // (stopping `git symbolic-ref HEAD` / `update-ref HEAD`) atomically across `commit`!
            const indexLockPath = join(adminDir, 'index.lock');
            let indexLockOwned = false;
            const releaseIndexLock = (): void => {
                if (!indexLockOwned) return;

                indexLockOwned = false;

                try {
                    unlinkSync(indexLockPath);
                } catch {
                    // Already removed.
                }
            };

            try {
                writeLadIndexLock(indexLockPath);
                indexLockOwned = true;
            } catch (error) {
                await releaseAll();

                return { ok: false, stderr: `worktree index lock busy (${indexLockPath}): ${(error as Error).message}` };
            }

            const headRes = spawnSync('git', ['--git-dir', adminDir, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
                env: cleanGitEnv(),
                encoding: 'utf8',
            });
            const headOid = headRes.status === 0 && headRes.stdout.trim() !== ''
                ? headRes.stdout.trim()
                : '0'.repeat(this.objectFormat() === 'sha256' ? 64 : 40);

            const acquired = await new Promise<{ ok: true; hold: WorktreeHeadHold } | { ok: false; stderr: string }>((resolveHold) => {
                const child = spawn('git', ['--git-dir', adminDir, 'update-ref', '--no-deref', '--stdin'], {
                    env: cleanGitEnv(),
                    stdio: ['pipe', 'pipe', 'pipe'],
                });
                let stdoutBuf = '';
                let stderrBuf = '';
                let settled = false;
                let closed = false;
                const closeWaiters: (() => void)[] = [];

                const release = async (): Promise<void> => {
                    try {
                        if (!closed) {
                            await new Promise<void>((done) => {
                                closeWaiters.push(done);

                                try {
                                    child.stdin.write('abort\n');
                                    child.stdin.end();
                                } catch {
                                    try {
                                        child.kill('SIGTERM');
                                    } catch {
                                        // Already exited.
                                    }
                                }
                            });
                        }
                    } finally {
                        releaseIndexLock();
                    }
                };

                child.stderr.on('data', (chunk: Buffer) => {
                    stderrBuf += chunk.toString('utf8');
                });
                child.stdout.on('data', (chunk: Buffer) => {
                    stdoutBuf += chunk.toString('utf8');
                    if (settled) return;

                    const lines = stdoutBuf.split('\n').map((line) => line.trim());

                    if (lines.includes('prepare: ok')) {
                        settled = true;
                        resolveHold({ ok: true, hold: { gitDir: adminDir, release } });
                    }
                });
                child.on('error', (error) => {
                    closed = true;
                    for (const fn of closeWaiters.splice(0)) fn();
                    if (!settled) {
                        settled = true;
                        resolveHold({ ok: false, stderr: error.message });
                    }
                });
                child.on('close', () => {
                    closed = true;
                    for (const fn of closeWaiters.splice(0)) fn();
                    if (!settled) {
                        settled = true;
                        resolveHold({ ok: false, stderr: stderrBuf.trim() || `could not lock HEAD in ${adminDir}` });
                    }
                });

                child.stdin.write(`start\nverify HEAD ${headOid}\nprepare\n`);
            });

            if (!acquired.ok) {
                releaseIndexLock();
                await releaseAll();

                return { ok: false, stderr: acquired.stderr };
            }

            holds.push(acquired.hold);
        }

        return { ok: true, holds };
    }

    /**
     * Reclaims dead-PID LAD-owned worktree `index.lock` files left behind by a SIGKILLed publisher
     * across the main repository and all linked worktrees, without ever touching genuine Git locks (AU-19).
     */
    reclaimStaleLadWorktreeLocks(): number {
        const commonDirRes = this.run(['rev-parse', '--git-common-dir']);

        if (commonDirRes.status !== 0) return 0;

        const commonDir = (() => {
            const candidate = resolve(this.root, commonDirRes.stdout.trim());

            try {
                return realpathSync(candidate);
            } catch {
                return candidate;
            }
        })();
        const adminDirs: string[] = [commonDir];
        const worktreesDir = join(commonDir, 'worktrees');

        if (existsSync(worktreesDir)) {
            for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
                if (entry.isDirectory()) {
                    adminDirs.push(join(worktreesDir, entry.name));
                }
            }
        }

        let reclaimed = 0;

        for (const adminDir of adminDirs) {
            const lockPath = join(adminDir, 'index.lock');

            if (existsSync(lockPath) && isStaleLadIndexLock(lockPath)) {
                try {
                    unlinkSync(lockPath);
                    reclaimed += 1;
                } catch {
                    // Already removed.
                }
            }

            // Sweep orphaned private staging files left by a SIGKILL before `linkSync` (AU-19).
            try {
                for (const entry of readdirSync(adminDir)) {
                    const match = /^index\.lock\.lad-tmp-(\d+)-[0-9a-f]+$/.exec(entry);

                    if (match === null) continue;

                    const tmpPath = join(adminDir, entry);
                    const pid = Number(match[1]);

                    if (isStaleLadIndexLock(tmpPath) || !isProcessAlive(pid, null)) {
                        try {
                            unlinkSync(tmpPath);
                        } catch {
                            // Already removed.
                        }
                    }
                }
            } catch {
                // Ignore unreadable admin directory.
            }
        }

        return reclaimed;
    }

    /**
     * Attaches a private locked detached worktree at `commit` so worker writes and fallback commits
     * never advance any public branch ref before verification succeeds (PL-1 R-3).
     */
    addLockedDetachedWorktree(worktreeDir: string, commit: string, reason: string): { ok: boolean; stderr: string } {
        const add = this.run(['worktree', 'add', '--quiet', '--detach', '--lock', '--reason', reason, worktreeDir, commit]);

        return { ok: add.status === 0, stderr: add.stderr.trim() };
    }

    /** Atomically updates `refs/heads/<branch>` from `expectedOldOid` to `newOid` (CAS). */
    compareAndSwapBranch(branch: string, newOid: string, expectedOldOid: string): void {
        this.must(['update-ref', `refs/heads/${branch}`, newOid, expectedOldOid]);
    }

    /**
     * Attaches a private locked worktree to `branch` at `commit` so Git itself rejects concurrent
     * `git worktree add` or `git switch` onto `branch` during a critical section (AU-19, AU-20).
     */
    addLockedBranchWorktree(worktreeDir: string, branch: string, commit: string, reason: string): { ok: boolean; stderr: string } {
        const add = this.run(['worktree', 'add', '--quiet', '--detach', '--lock', '--reason', reason, worktreeDir, commit]);

        if (add.status !== 0) {
            return { ok: false, stderr: add.stderr.trim() };
        }

        const wtGit = new Git(worktreeDir);
        const attach = wtGit.run(['checkout', '--quiet', '--ignore-other-worktrees', branch]);

        if (attach.status !== 0) {
            this.removeLockedWorktree(worktreeDir);

            return { ok: false, stderr: attach.stderr.trim() };
        }

        return { ok: true, stderr: '' };
    }

    /** Unlocks and removes ONLY the specified controller-owned worktree without repository-wide pruning (AU-65). */
    removeLockedWorktree(worktreeDir: string): void {
        this.run(['worktree', 'unlock', worktreeDir]);
        const removed = this.run(['worktree', 'remove', '--force', worktreeDir]);

        if (removed.status === 0) {
            return;
        }

        // If `worktreeDir` was already removed from disk, delete ONLY its own matching administrative
        // directory under `<git-common-dir>/worktrees/` — NEVER run repository-wide `git worktree prune`!
        const commonDirRes = this.run(['rev-parse', '--git-common-dir']);

        if (commonDirRes.status !== 0) return;

        const targetPath = resolve(worktreeDir);
        const targetReal = (() => { try { return realpathSync(targetPath); } catch { return targetPath; } })();
        const commonDir = resolve(this.root, commonDirRes.stdout.trim());
        const worktreesDir = join(commonDir, 'worktrees');

        if (!existsSync(worktreesDir)) return;

        for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;

            const adminDir = join(worktreesDir, entry.name);
            const gitdirFile = join(adminDir, 'gitdir');

            if (!existsSync(gitdirFile)) continue;

            const wtDotGit = readFileSync(gitdirFile, 'utf8').trim();
            const wtRoot = dirname(resolve(adminDir, wtDotGit));
            const wtReal = (() => { try { return realpathSync(wtRoot); } catch { return wtRoot; } })();

            if (wtRoot === targetPath || wtReal === targetReal) {
                rmSync(adminDir, { recursive: true, force: true });
            }
        }
    }

    /** Transfers a commit object and its reachable graph from another local repository into this ODB. */
    fetchCommitFrom(sourceRepo: string, oid: string): { ok: boolean; stderr: string } {
        const result = this.run(['fetch', '--no-tags', '--quiet', sourceRepo, oid]);

        return { ok: result.status === 0, stderr: result.stderr.trim() };
    }

    /** Unconditionally updates or deletes an internal `refs/lad/*` ref with `--no-deref`. */
    setInternalRef(ref: string, oid: string): void {
        if (!ref.startsWith('refs/lad/')) {
            throw new Error(`setInternalRef only manages refs/lad/*, got ${ref}`);
        }

        this.must(['update-ref', '--no-deref', ref, oid]);
    }

    deleteInternalRef(ref: string): void {
        if (!ref.startsWith('refs/lad/')) {
            throw new Error(`deleteInternalRef only manages refs/lad/*, got ${ref}`);
        }

        this.run(['update-ref', '--no-deref', '-d', ref]);
    }

    currentBranch(): string {
        return this.must(['branch', '--show-current']).trim();
    }

    branchExists(branch: string): boolean {
        return this.run(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
    }

    /** Uncommitted and untracked paths, one porcelain line each. */
    dirtyPaths(): string[] {
        return this.must(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all']).split('\n').filter((line) => line !== '');
    }

    /** Tracked modified/deleted/staged paths (ignoring untracked files), one porcelain line each. */
    trackedDirtyPaths(): string[] {
        return this.must(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no']).split('\n').filter((line) => line !== '');
    }

    /** Tracked paths whose worktree or index contents differ from HEAD. */
    diffHeadNames(): string[] {
        return this.must(['diff', '--no-renames', '--name-only', '-z', 'HEAD']).split('\0').filter((path) => path !== '');
    }

    createBranch(branch: string, from: string): void {
        this.must(['switch', '--create', branch, from]);
    }

    switchTo(branch: string): void {
        const direct = this.run(['switch', '--no-overwrite-ignore', branch]);

        if (direct.status === 0) return;

        // If `--no-overwrite-ignore` refused because an ignored local file sits at a path newly tracked
        // on `branch`, verify exact type, byte, and execute-bit parity RIGHT NOW and, when every
        // colliding local file matches `branch`, stage those exact tree entries in the index so the
        // subsequent `git switch --no-overwrite-ignore` adopts them WITHOUT ever writing or unlinking
        // the working-tree files on disk (preventing both mode loss and TOCTOU clobbering).
        const currentLs = this.run(['ls-tree', '-r', '-z', 'HEAD']);
        const targetLs = this.run(['ls-tree', '-r', '-z', branch]);

        if (currentLs.status !== 0 || targetLs.status !== 0 || this.dirtyPaths().length > 0) {
            throw new Error(`git switch --no-overwrite-ignore ${branch} failed: ${direct.stderr.trim()}`);
        }

        const currentTracked = new Set<string>();

        for (const rec of currentLs.stdout.split('\0')) {
            if (rec === '') continue;
            const tab = rec.indexOf('\t');

            if (tab !== -1) currentTracked.add(rec.slice(tab + 1));
        }

        const collidingExact: { mode: string; oid: string; path: string }[] = [];
        const env = cleanGitEnv();

        for (const rec of targetLs.stdout.split('\0')) {
            if (rec === '') continue;
            const tab = rec.indexOf('\t');

            if (tab === -1) continue;

            const meta = rec.slice(0, tab).split(' ');
            const mode = meta[0] ?? '';
            const oid = meta[2] ?? '';
            const relPath = rec.slice(tab + 1);

            if (currentTracked.has(relPath)) continue;

            let slash = relPath.indexOf('/');

            while (slash !== -1) {
                const ancestor = relPath.slice(0, slash);

                try {
                    if (!lstatSync(join(this.root, ancestor)).isDirectory()) {
                        throw new Error(`git switch --no-overwrite-ignore ${branch} failed: ${direct.stderr.trim()}`);
                    }
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                        throw new Error(`git switch --no-overwrite-ignore ${branch} failed: ${direct.stderr.trim()}`);
                    }
                }

                slash = relPath.indexOf('/', slash + 1);
            }

            const absPath = join(this.root, relPath);
            let st;

            try {
                st = lstatSync(absPath);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;

                throw new Error(`git switch --no-overwrite-ignore ${branch} failed: ${direct.stderr.trim()}`);
            }

            const blob = spawnSync('git', ['-c', 'core.quotePath=false', 'cat-file', 'blob', oid], {
                cwd: this.root,
                env,
                encoding: 'buffer',
                maxBuffer: 64 * 1024 * 1024,
            });

            if (blob.status !== 0 || !Buffer.isBuffer(blob.stdout)) {
                throw new Error(`git switch --no-overwrite-ignore ${branch} failed: ${direct.stderr.trim()}`);
            }

            if (mode === '120000') {
                if (!st.isSymbolicLink() || !Buffer.from(readlinkSync(absPath), 'utf8').equals(blob.stdout)) {
                    throw new Error(`git switch --no-overwrite-ignore ${branch} failed: ${direct.stderr.trim()}`);
                }
            } else if (mode === '100644' || mode === '100755') {
                const localExec = (st.mode & 0o111) !== 0;
                const targetExec = mode === '100755';

                if (!st.isFile() || localExec !== targetExec || !readFileSync(absPath).equals(blob.stdout)) {
                    throw new Error(`git switch --no-overwrite-ignore ${branch} failed: ${direct.stderr.trim()}`);
                }
            } else {
                throw new Error(`git switch --no-overwrite-ignore ${branch} failed: ${direct.stderr.trim()}`);
            }

            collidingExact.push({ mode, oid, path: relPath });
        }

        if (collidingExact.length === 0) {
            throw new Error(`git switch --no-overwrite-ignore ${branch} failed: ${direct.stderr.trim()}`);
        }

        const indexInfo = collidingExact.map(({ mode, oid, path }) => `${mode} ${oid}\t${path}\0`).join('');
        const stage = this.run(['update-index', '-z', '--index-info'], indexInfo);

        if (stage.status !== 0) {
            throw new Error(`git update-index failed before switch to ${branch}: ${stage.stderr.trim()}`);
        }

        const retry = this.run(['switch', '--no-overwrite-ignore', branch]);

        if (retry.status !== 0) {
            // Roll back ONLY the index entries we staged — never touch working-tree files!
            this.run(['rm', '--cached', '--quiet', '--', ...collidingExact.map((entry) => entry.path)]);
            throw new Error(`git switch --no-overwrite-ignore ${branch} failed: ${retry.stderr.trim()}`);
        }
    }

    /** The commits after start, up to and including end, oldest first. */
    commitsSince(start: string, end = 'HEAD'): { sha: string; subject: string; body: string }[] {
        const separator = '\u001e';
        const output = this.must(['log', '--reverse', `--format=%H%x1f%s%x1f%b${separator}`, `${start}..${end}`]);

        return output.split(separator).map((entry) => entry.trim()).filter((entry) => entry !== '').map((entry) => {
            const [sha = '', subject = '', body = ''] = entry.split('\u001f');

            return { sha, subject, body };
        });
    }

    /**
     * The paths changed since a commit, each exactly as it is on disk. Without -z, git puts a name with a character
     * outside ASCII (resources/views/⚡invoices.blade.php) in quotes with escape codes, and that text matches no scope
     * entry and names no file.
     */
    changedPaths(start: string): string[] {
        return this.must(['diff', '--no-renames', '--name-only', '-z', `${start}..HEAD`]).split('\0').filter((path) => path !== '');
    }

    /** The paths that the commits after from, up to and including to, change, each exactly as it is on disk. */
    changedPathsBetween(from: string, to: string): string[] {
        return this.must(['diff', '--no-renames', '--name-only', '-z', `${from}..${to}`]).split('\0').filter((path) => path !== '');
    }

    /** Every file at a revision. */
    filesAt(revision: string): string[] {
        return this.must(['ls-tree', '-r', '-z', '--name-only', revision]).split('\0').filter((path) => path !== '');
    }

    /**
     * The commit that last changed each line from first to last of a file at a revision. Lines past the end of the
     * file are left out. Empty when the file doesn't exist there.
     */
    blameLines(revision: string, path: string, first: number, last: number): { line: number; sha: string }[] {
        const length = this.fileAt(revision, path)?.split('\n').length ?? 0;
        const end = Math.min(last, length);

        if (end < first || first < 1) return [];

        const result = this.run(['blame', '--porcelain', '-L', `${first},${end}`, revision, '--', path]);

        if (result.status !== 0) return [];

        return [...result.stdout.matchAll(/^([0-9a-f]{40,64}) \d+ (\d+)/gm)].map((match) => ({ sha: match[1]!, line: Number(match[2]) }));
    }

    /** Moves HEAD to a commit with no branch, for a task that reads that commit only. The tree must be clean. */
    detachAt(commit: string): void {
        this.must(['switch', '--quiet', '--detach', commit]);
    }

    /** The paths changed since a commit that still exist at HEAD. */
    keptPaths(start: string): string[] {
        return this.must(['diff', '--name-only', '-z', '--diff-filter=d', `${start}..HEAD`]).split('\0').filter((path) => path !== '');
    }

    /**
     * Runs an action in an isolated detached baseline checkout at `commit` with `paths` overlaid
     * from `this.root`, leaving `this.root` completely untouched (PL-1 R-3).
     */
    async atCommitWithPaths<T>(
        commit: string,
        paths: string[],
        action: (isolatedDir?: string) => Promise<T>,
        _options: { retainDetachedOnError?: (error: unknown) => boolean } = {},
    ): Promise<T> {
        if (this.dirtyPaths().length > 0) {
            throw new Error('the tree must be clean');
        }

        return await withIsolatedBaseline(this.root, this.root, commit, paths, async (isolatedDir) => await action(isolatedDir));
    }

    /** The commits on any branch that changed a file, newest first. */
    revisionsOf(path: string): string[] {
        const result = this.run(['log', '--all', '--format=%H', '--', path]);

        return result.status === 0 ? result.stdout.split('\n').filter((line) => line !== '') : [];
    }

    /** A file's content at a revision, or null when it doesn't exist there. */
    fileAt(revision: string, path: string): string | null {
        const result = this.run(['show', `${revision}:${path}`]);

        return result.status === 0 ? result.stdout : null;
    }

    /** Whether a file or directory existed in the tree of `revision`. */
    pathExistsAt(revision: string, path: string): boolean {
        const clean = path.replace(/^\/+|\/+$/g, '');

        if (clean === '') return false;

        return this.run(['cat-file', '-e', `${revision}:${clean}`]).status === 0;
    }

    isAncestor(ancestor: string, descendant: string): boolean {
        return this.run(['merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
    }

    /**
     * Merges with --no-ff. On a failure or conflict, inspects MERGE_HEAD, runs `git merge --abort`
     * when applicable, inspects the actual abort exit status, and verifies restored HEAD and cleanliness.
     */
    mergeNoFastForward(branch: string, message: string, options: { beforeAbort?: (worktreeDir: string) => void } = {}): MergeOutcome {
        const beforeHead = this.head();
        const result = this.run(['merge', '--no-ff', '-m', message, branch]);

        if (result.status === 0) {
            return { merged: true, detail: result.stdout };
        }

        const detail = `${result.stdout}${result.stderr}`.trim();
        const mergeHeadPath = join(this.gitDir(), 'MERGE_HEAD');
        const hadMergeHead = existsSync(mergeHeadPath);
        let aborted = true;
        const problems: string[] = [];

        if (hadMergeHead) {
            options.beforeAbort?.(this.root);

            const abort = this.run(['merge', '--abort']);

            if (abort.status !== 0) {
                aborted = false;
                problems.push(`git merge --abort exited ${abort.status}: ${abort.stderr.trim()}`);
            }
        }

        if (existsSync(mergeHeadPath)) {
            aborted = false;
            problems.push('MERGE_HEAD still exists after merge abort');
        }

        const afterHead = this.head();

        if (afterHead !== beforeHead) {
            aborted = false;
            problems.push(`HEAD changed from ${beforeHead} to ${afterHead}`);
        }

        const residual = this.dirtyPaths();

        if (residual.length > 0) {
            aborted = false;
            problems.push(`working tree still dirty after abort: ${residual.slice(0, 6).join(', ')}`);
        }

        return {
            merged: false,
            detail,
            aborted,
            ...(problems.length === 0 ? {} : { abortDetail: problems.join('; ') }),
        };
    }

    /** The tree of a commit, to see whether two commits hold the same files. */
    treeOf(revision: string): string {
        return this.must(['rev-parse', `${revision}^{tree}`]).trim();
    }

    /** Deletes a branch that is merged into HEAD. git refuses a branch with commits that HEAD doesn't have. */
    deleteMergedBranch(branch: string): void {
        this.must(['branch', '--delete', branch]);
    }

    /** Commits everything in the tree; only for a runtime whose sandbox can't commit. */
    commitAll(message: string): void {
        this.must(['add', '--all']);
        this.must(['commit', '--quiet', '--file', '-'], message);
    }

    /**
     * Commits the changes to some paths only: changed, new, and deleted files. Returns the paths that had no
     * change, and makes no commit when none of them had one.
     */
    commitPaths(message: string, paths: string[]): string[] {
        const unchanged = paths.filter((path) => this.must(['status', '--porcelain', '--untracked-files=all', '-z', '--', path]) === '');
        const changed = paths.filter((path) => !unchanged.includes(path));

        if (changed.length > 0) {
            this.must(['add', '--all', '--', ...changed]);
            this.must(['commit', '--quiet', '--file', '-', '--', ...changed], message);
        }

        return unchanged;
    }
}
