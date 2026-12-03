import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
    chmodSync,
    closeSync,
    constants,
    copyFileSync,
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { digestOfJson, sha256Hex } from './kernel.ts';
import type { Digest, Oid } from './kernel.ts';
import { addNote, closeNoteWithReceipt, notesFile, readNotes } from './notes.ts';
import type { Note, NoteClosing, NoteType } from './notes.ts';
import { atomicWriteFile, cleanGitEnv } from './ownership.ts';
import type { Allowed } from './punch-list.ts';

export interface PrivateCheckpoint {
    sequence: number;
    oid: Oid;
    parentOid: Oid;
    treeOid: Oid;
    message: string;
    changedPaths: readonly string[];
    capturedAt: string;
}

export interface PrivateCandidateOptions {
    /** Directory under which the private candidate checkout is created (defaults to os.tmpdir()). */
    scratchRoot?: string;
    /** Allowed write authority enforced before every checkpoint capture. */
    allowed: Allowed;
    /** Optional path prefixes/files permitted for writes (empty = unrestricted for `code`/`tests`). */
    writablePaths?: readonly string[];
    /** Optional path prefixes/files strictly forbidden from modification. */
    immutablePaths?: readonly string[];
    /** Optional scoped planning report path (relative to workspace root). */
    reportPath?: string | null;
}

function runGit(cwd: string, args: readonly string[], extraEnv: Record<string, string> = {}): string {
    const res = spawnSync('git', [...args], {
        cwd,
        env: { ...cleanGitEnv(), ...extraEnv },
        encoding: 'utf8',
    });

    if (res.status !== 0) {
        const detail = (res.stderr || res.stdout || '').trim();

        throw new Error(`git ${args.join(' ')} failed (${res.status}): ${detail}`);
    }

    return res.stdout.trim();
}

function normalizeRelPath(raw: string): string {
    return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function matchesPrefixOrPath(relPath: string, patterns: readonly string[]): boolean {
    const norm = normalizeRelPath(relPath);

    return patterns.some((rawPattern) => {
        const pat = normalizeRelPath(rawPattern);

        if (pat === '') return false;
        if (pat.endsWith('/*')) {
            const dir = pat.slice(0, -2);

            return norm === dir || norm.startsWith(`${dir}/`);
        }

        return norm === pat || norm.startsWith(`${pat}/`);
    });
}

function listChangedAndUntracked(gitDir: string, workTree: string): string[] {
    const res = spawnSync(
        'git',
        [`--git-dir=${gitDir}`, `--work-tree=${workTree}`, 'status', '--porcelain=v1', '-z', '-uall'],
        {
            cwd: workTree,
            env: cleanGitEnv(),
            encoding: 'utf8',
        },
    );

    if (res.status !== 0) {
        const detail = (res.stderr || res.stdout || '').trim();

        throw new Error(`git status --porcelain failed (${res.status}): ${detail}`);
    }

    if (res.stdout === '') return [];

    const tokens = res.stdout.split('\0');
    const paths = new Set<string>();

    for (let i = 0; i < tokens.length; i += 1) {
        const entry = tokens[i]!;

        if (entry.length < 4) continue;
        const xy = entry.slice(0, 2);
        const path = entry.slice(3);

        paths.add(normalizeRelPath(path));

        // Renamed/copied entries emit an additional NUL-terminated original path token:
        // include BOTH destination AND origin so renames out of immutable/scoped paths are caught!
        if (xy.includes('R') || xy.includes('C')) {
            const origin = tokens[i + 1];

            if (origin !== undefined && origin !== '') {
                paths.add(normalizeRelPath(origin));
            }
            i += 1;
        }
    }

    return [...paths].sort();
}

function listStagedDiffPaths(gitDir: string, workTree: string): string[] {
    const res = spawnSync(
        'git',
        [`--git-dir=${gitDir}`, `--work-tree=${workTree}`, 'diff', '--cached', '--name-status', '-z', '-M', '-C'],
        {
            cwd: workTree,
            env: cleanGitEnv(),
            encoding: 'utf8',
        },
    );

    if (res.status !== 0) {
        const detail = (res.stderr || res.stdout || '').trim();

        throw new Error(`git diff --cached failed (${res.status}): ${detail}`);
    }

    if (res.stdout === '') return [];

    const tokens = res.stdout.split('\0').filter((t) => t.length > 0);
    const paths = new Set<string>();

    for (let i = 0; i < tokens.length; ) {
        const status = tokens[i]!;

        i += 1;
        if (status.startsWith('R') || status.startsWith('C')) {
            const oldPath = tokens[i];
            const newPath = tokens[i + 1];

            if (oldPath !== undefined) paths.add(normalizeRelPath(oldPath));
            if (newPath !== undefined) paths.add(normalizeRelPath(newPath));
            i += 2;
        } else {
            const filePath = tokens[i];

            if (filePath !== undefined) paths.add(normalizeRelPath(filePath));
            i += 1;
        }
    }

    return [...paths].sort();
}

function chmodTreeReadOnly(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
        const full = join(dir, entry.name);

        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
            chmodTreeReadOnly(full);
            chmodSync(full, 0o555);
        } else if (entry.isFile()) {
            chmodSync(full, 0o444);
        }
    }

    chmodSync(dir, 0o555);
}

function chmodTreeWritable(dir: string): void {
    if (!existsSync(dir)) return;

    try {
        chmodSync(dir, 0o700);
    } catch {
        // Ignore if already removed or inaccessible.
    }

    let entries;

    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return;
    }

    for (const entry of entries) {
        const full = join(dir, entry.name);

        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
            chmodTreeWritable(full);
        } else if (entry.isFile()) {
            try {
                chmodSync(full, 0o600);
            } catch {
                // Best effort during cleanup.
            }
        }
    }
}

/**
 * Resolves and verifies a relative destination path strictly confined inside `trustedRoot`,
 * walking every path segment with `lstatSync` to forbid symlinks anywhere along the parent chain
 * or at the destination itself (PL-1 R-3).
 */
function ensureConfinedDestination(trustedRoot: string, rawRel: string): { rel: string; resolvedPath: string } {
    const rel = normalizeRelPath(rawRel);
    const segments = rel.split('/').filter((seg) => seg.length > 0);

    if (rel === '' || isAbsolute(rawRel) || segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) {
        throw new Error(`unsafe confined path "${rawRel}"`);
    }

    const realRoot = realpathSync(trustedRoot);
    let current = realRoot;

    for (let idx = 0; idx < segments.length - 1; idx += 1) {
        const seg = segments[idx]!;
        const next = join(current, seg);

        if (existsSync(next)) {
            const st = lstatSync(next);

            if (st.isSymbolicLink() || !st.isDirectory()) {
                throw new Error(`destination parent "${rel}" traverses a non-directory or symlink segment "${seg}"`);
            }
        } else {
            mkdirSync(next, { mode: 0o755 });
        }

        const realNext = realpathSync(next);
        const relCheck = relative(realRoot, realNext);

        if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
            throw new Error(`destination parent "${rel}" escapes trusted root`);
        }

        current = realNext;
    }

    const target = join(current, segments[segments.length - 1]!);

    if (existsSync(target)) {
        const st = lstatSync(target);

        if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error(`destination "${rel}" must not be a symlink or directory`);
        }
    }

    const finalCheck = relative(realRoot, target);

    if (finalCheck.startsWith('..') || isAbsolute(finalCheck)) {
        throw new Error(`destination "${rel}" escapes trusted root`);
    }

    return { rel, resolvedPath: target };
}

/**
 * Isolated controller-owned private candidate checkout (PL-1 R-3 / R2).
 * Git administration lives outside `workspaceDir` (`controllerGitDir`), so builders never
 * access `.git` refs or index directly. Read-only sessions are enforced read-only on disk.
 * Supports capturing consecutive fixes to the exact same file as distinct private checkpoint
 * commits while validating both sides of the actual staged diff and verifying committed parents.
 */
export class PrivateCandidateSession {
    readonly sessionId: string;
    readonly sourceRoot: string;
    readonly baseOid: Oid;
    readonly workspaceDir: string;
    readonly controllerGitDir: string;
    readonly allowed: Allowed;
    readonly writablePaths: readonly string[];
    readonly immutablePaths: readonly string[];
    readonly reportPath: string | null;
    private readonly checkpointsList: PrivateCheckpoint[] = [];
    private currentHead: Oid;
    private disposed = false;

    private constructor(
        sessionId: string,
        sourceRoot: string,
        baseOid: Oid,
        workspaceDir: string,
        controllerGitDir: string,
        options: PrivateCandidateOptions,
    ) {
        this.sessionId = sessionId;
        this.sourceRoot = sourceRoot;
        this.baseOid = baseOid;
        this.workspaceDir = workspaceDir;
        this.controllerGitDir = controllerGitDir;
        this.allowed = options.allowed;
        this.writablePaths = (options.writablePaths ?? []).map(normalizeRelPath).filter((p) => p !== '');
        this.immutablePaths = (options.immutablePaths ?? []).map(normalizeRelPath).filter((p) => p !== '');
        this.reportPath = options.reportPath ? normalizeRelPath(options.reportPath) : null;
        this.currentHead = baseOid;
    }

    static create(sourceRoot: string, baseOid: Oid, options: PrivateCandidateOptions): PrivateCandidateSession {
        const sessionId = randomUUID();
        const parentDir = options.scratchRoot ?? tmpdir();

        mkdirSync(parentDir, { recursive: true });
        const container = mkdtempSync(join(parentDir, `lad-cand-${sessionId.slice(0, 8)}-`));
        const controllerGitDir = join(container, 'controller.git');
        const workspaceDir = join(container, 'work');

        mkdirSync(workspaceDir, { recursive: true });

        // Clone bare git administration OUTSIDE workspaceDir so builders cannot tamper with .git.
        runGit(parentDir, ['clone', '--quiet', '--bare', sourceRoot, controllerGitDir]);
        runGit(workspaceDir, [`--git-dir=${controllerGitDir}`, 'config', 'core.bare', 'false']);
        runGit(workspaceDir, [`--git-dir=${controllerGitDir}`, 'config', 'user.email', 'ladstack@local']);
        runGit(workspaceDir, [`--git-dir=${controllerGitDir}`, 'config', 'user.name', 'LAD Stack Controller']);
        runGit(workspaceDir, [`--git-dir=${controllerGitDir}`, `--work-tree=${workspaceDir}`, 'checkout', '--quiet', '--detach', baseOid]);

        const resolvedHead = runGit(workspaceDir, [`--git-dir=${controllerGitDir}`, 'rev-parse', 'HEAD']);

        if (resolvedHead !== baseOid) {
            rmSync(container, { recursive: true, force: true });
            throw new Error(`private candidate checkout expected ${baseOid}, got ${resolvedHead}`);
        }

        if (options.allowed === 'read-only') {
            chmodTreeReadOnly(workspaceDir);
        }

        return new PrivateCandidateSession(sessionId, sourceRoot, baseOid, workspaceDir, controllerGitDir, options);
    }

    get head(): Oid {
        return this.currentHead;
    }

    get checkpoints(): readonly PrivateCheckpoint[] {
        return this.checkpointsList;
    }

    private assertPathsWithinScope(paths: readonly string[]): void {
        for (const rel of paths) {
            if (this.immutablePaths.length > 0 && matchesPrefixOrPath(rel, this.immutablePaths)) {
                throw new Error(`private capture blocked: "${rel}" is immutable/frozen`);
            }

            if (this.allowed === 'planning') {
                const planningTargets = this.reportPath !== null ? [this.reportPath] : this.writablePaths;

                if (planningTargets.length === 0 || !matchesPrefixOrPath(rel, planningTargets)) {
                    throw new Error(`private capture blocked: planning task modified out-of-scope path "${rel}"`);
                }
            } else if (this.writablePaths.length > 0 && !matchesPrefixOrPath(rel, this.writablePaths)) {
                throw new Error(`private capture blocked: "${rel}" is outside writable scope`);
            }
        }
    }

    /**
     * Captures the current private workspace diff as a new private checkpoint commit,
     * staging under controller-owned `controllerGitDir`, validating BOTH sides of the
     * actual staged diff (including rename/copy origins) before committing, and verifying
     * that the committed parent matches the previous checkpoint OID (PL-1 R-3 / R2).
     */
    captureCheckpoint(message: string): PrivateCheckpoint {
        if (this.disposed) {
            throw new Error('cannot capture checkpoint on a disposed private candidate session');
        }

        const trimmedMsg = message.trim();

        if (trimmedMsg === '') {
            throw new Error('checkpoint commit message must be non-blank');
        }

        const preChanged = listChangedAndUntracked(this.controllerGitDir, this.workspaceDir);

        if (this.allowed === 'read-only') {
            if (preChanged.length > 0) {
                throw new Error(`read-only builder mutated private workspace (${preChanged.join(', ')}); refusing capture`);
            }

            throw new Error('read-only builder cannot capture commits');
        }

        if (preChanged.length === 0) {
            throw new Error('no changes to capture in private candidate workspace');
        }

        this.assertPathsWithinScope(preChanged);

        const parentOid = this.currentHead;
        const headBefore = runGit(this.workspaceDir, [`--git-dir=${this.controllerGitDir}`, 'rev-parse', 'HEAD']);

        if (headBefore !== parentOid) {
            throw new Error(`private candidate HEAD drifted from expected parent ${parentOid} to ${headBefore}`);
        }

        runGit(this.workspaceDir, [`--git-dir=${this.controllerGitDir}`, `--work-tree=${this.workspaceDir}`, 'add', '--all']);

        const stagedPaths = listStagedDiffPaths(this.controllerGitDir, this.workspaceDir);

        try {
            if (stagedPaths.length === 0) {
                throw new Error('no staged changes to capture in private candidate workspace');
            }

            this.assertPathsWithinScope(stagedPaths);
        } catch (error) {
            runGit(this.workspaceDir, [`--git-dir=${this.controllerGitDir}`, `--work-tree=${this.workspaceDir}`, 'reset', '--quiet']);
            throw error;
        }

        runGit(this.workspaceDir, [`--git-dir=${this.controllerGitDir}`, `--work-tree=${this.workspaceDir}`, 'commit', '--quiet', '-m', trimmedMsg]);

        const oid = runGit(this.workspaceDir, [`--git-dir=${this.controllerGitDir}`, 'rev-parse', 'HEAD']);
        const actualParent = runGit(this.workspaceDir, [`--git-dir=${this.controllerGitDir}`, 'rev-parse', 'HEAD^']);

        if (actualParent !== parentOid) {
            throw new Error(`private checkpoint parent mismatch: expected ${parentOid}, got ${actualParent}`);
        }

        const treeOid = runGit(this.workspaceDir, [`--git-dir=${this.controllerGitDir}`, 'rev-parse', 'HEAD^{tree}']);
        const sequence = this.checkpointsList.length + 1;

        runGit(this.workspaceDir, [`--git-dir=${this.controllerGitDir}`, 'update-ref', `refs/lad/candidates/${this.sessionId}/${sequence}`, oid]);

        const checkpoint: PrivateCheckpoint = {
            sequence,
            oid,
            parentOid: actualParent,
            treeOid,
            message: trimmedMsg,
            changedPaths: stagedPaths,
            capturedAt: new Date().toISOString(),
        };

        this.currentHead = oid;
        this.checkpointsList.push(checkpoint);

        return checkpoint;
    }

    /**
     * Fetches the captured private checkpoint objects into `targetRepo`'s object database
     * and pins the tip under a private `refs/lad/captured/<sessionId>` ref (never mutating
     * any public branch ref).
     */
    exportObjectsTo(targetRepo: string): { tipOid: Oid; privateRef: string } {
        if (this.disposed) {
            throw new Error('cannot export from a disposed private candidate session');
        }

        const privateRef = `refs/lad/captured/${this.sessionId}`;

        runGit(targetRepo, ['fetch', '--quiet', this.controllerGitDir, `${this.currentHead}:${privateRef}`]);

        return { tipOid: this.currentHead, privateRef };
    }

    /** Removes the private candidate directory cleanly. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        chmodTreeWritable(this.workspaceDir);
        rmSync(dirname(this.workspaceDir), { recursive: true, force: true });
    }
}

const HYDRATABLE_DEPENDENCY_DIRS = ['vendor', 'node_modules'] as const;

function isIgnoredAndUntrackedInCheckout(checkoutDir: string, relPath: string, isDirectory = false): boolean {
    const candidates = isDirectory && !relPath.endsWith('/') ? [`${relPath}/`, relPath] : [relPath];
    const ignored = candidates.some((probe) => spawnSync('git', ['check-ignore', '-q', '--', probe], {
        cwd: checkoutDir,
        env: cleanGitEnv(),
        encoding: 'utf8',
    }).status === 0);

    if (!ignored) return false;

    const tracked = spawnSync('git', ['ls-files', '--', relPath], {
        cwd: checkoutDir,
        env: cleanGitEnv(),
        encoding: 'utf8',
    });

    return tracked.status === 0 && tracked.stdout.trim() === '';
}

function pathExistsNoFollow(absPath: string): boolean {
    try {
        lstatSync(absPath);

        return true;
    } catch {
        return false;
    }
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
    const rel = relative(rootPath, candidatePath);

    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Walks a hydrated dependency directory (`vendor/` or `node_modules/`), rewriting any absolute
 * internal symlink that pointed inside `sourceRoot` so it resolves inside `targetRoot`, and
 * failing closed if any symlink is dangling or escapes `targetRoot`.
 */
function relocateAndValidateHydratedSymlinks(
    sourceRoot: string,
    realSourceRoot: string,
    realTargetRoot: string,
    depRoot: string,
): void {
    const walk = (currentDir: string): void => {
        const entries = readdirSync(currentDir, { withFileTypes: true });

        for (const entry of entries) {
            const absPath = join(currentDir, entry.name);

            if (entry.isDirectory()) {
                walk(absPath);
                continue;
            }

            if (!entry.isSymbolicLink()) continue;

            const rawTarget = readlinkSync(absPath);

            if (isAbsolute(rawTarget)) {
                const relFromRealSrc = isWithinRoot(realSourceRoot, rawTarget) ? relative(realSourceRoot, rawTarget) : null;
                const relFromSrc = relFromRealSrc === null && isWithinRoot(sourceRoot, rawTarget) ? relative(sourceRoot, rawTarget) : null;
                const relInside = relFromRealSrc ?? relFromSrc;

                if (relInside !== null) {
                    const relocatedTarget = join(realTargetRoot, relInside);

                    unlinkSync(absPath);
                    symlinkSync(relocatedTarget, absPath);
                }
            }

            let resolvedTarget: string;

            try {
                resolvedTarget = realpathSync(absPath);
            } catch {
                throw new Error(`hydrated dependency contains dangling symlink "${relative(realTargetRoot, absPath)}"`);
            }

            if (!isWithinRoot(realTargetRoot, resolvedTarget)) {
                throw new Error(`hydrated dependency symlink "${relative(realTargetRoot, absPath)}" escapes worktree root`);
            }
        }
    };

    walk(depRoot);
}

/**
 * Hydrates gitignored, untracked runtime dependencies (`vendor/`, `node_modules/`) and local `.env`
 * from `sourceRoot` into an isolated worktree or baseline checkout using real file copies (relocating
 * internal absolute symlinks and rejecting dangling/escaping links) so PHP `__DIR__` autoloading and
 * Node tooling resolve strictly inside `targetDir` without sharing mutable inodes with `sourceRoot`
 * or dirtying `git status`.
 */
export function hydrateWorktreeRuntime(sourceRoot: string, targetDir: string): void {
    if (sourceRoot === '' || targetDir === '' || !existsSync(sourceRoot) || !existsSync(targetDir)) {
        return;
    }

    let realSourceRoot: string;
    let realTargetRoot: string;

    try {
        realSourceRoot = realpathSync(sourceRoot);
        realTargetRoot = realpathSync(targetDir);
    } catch {
        return;
    }

    if (realSourceRoot === realTargetRoot) return;

    for (const depDir of HYDRATABLE_DEPENDENCY_DIRS) {
        const src = join(sourceRoot, depDir);
        const dst = join(targetDir, depDir);

        if (pathExistsNoFollow(dst)) continue;

        let st;

        try {
            st = lstatSync(src);
        } catch {
            continue;
        }

        if (!st.isDirectory()) continue;
        if (!isIgnoredAndUntrackedInCheckout(targetDir, depDir, true)) continue;

        try {
            cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
            relocateAndValidateHydratedSymlinks(resolve(sourceRoot), realSourceRoot, realTargetRoot, dst);
        } catch (error) {
            rmSync(dst, { recursive: true, force: true });
            throw error;
        }
    }

    const envSrc = join(sourceRoot, '.env');
    const envDst = join(targetDir, '.env');

    if (!pathExistsNoFollow(envDst)) {
        let st;

        try {
            st = lstatSync(envSrc);
        } catch {
            st = null;
        }

        if (st !== null && st.isFile() && isIgnoredAndUntrackedInCheckout(targetDir, '.env', false)) {
            copyFileSync(envSrc, envDst);
        }
    }
}

/**
 * Regenerates Composer's autoloader/classmap inside an isolated baseline checkout (without running
 * project scripts) whenever a hydrated `vendor/composer/autoload_classmap.php` exists, so files
 * renamed or removed in the candidate still resolve accurately at `startOid`.
 */
function refreshBaselineComposerAutoload(isolatedDir: string): void {
    if (!existsSync(join(isolatedDir, 'composer.json')) || !existsSync(join(isolatedDir, 'vendor', 'composer', 'autoload_classmap.php'))) {
        return;
    }

    spawnSync('composer', ['dump-autoload', '--no-scripts', '--no-interaction', '--quiet'], {
        cwd: isolatedDir,
        env: cleanGitEnv(),
        encoding: 'utf8',
        timeout: 30_000,
    });
}

/**
 * Isolated baseline execution helper replacing in-place `Git.atCommitWithPaths` mutations (PL-1 R-3 / R2).
 * Materializes a fresh detached private checkout at `startOid`, overlays ONLY `overlayPaths` from
 * `candidateRoot` with no-follow confinement on BOTH source and destination, runs `fn(isolatedDir)`,
 * and cleans up — leaving `sourceRoot` completely untouched.
 */
export async function withIsolatedBaseline<T>(
    sourceRoot: string,
    candidateRoot: string,
    startOid: Oid,
    overlayPaths: readonly string[],
    fn: (isolatedDir: string) => Promise<T> | T,
): Promise<T> {
    const container = mkdtempSync(join(tmpdir(), 'lad-baseline-'));
    const isolatedDir = join(container, 'work');

    try {
        runGit(container, ['clone', '--quiet', '--no-checkout', sourceRoot, isolatedDir]);
        runGit(isolatedDir, ['checkout', '--quiet', '--detach', startOid]);

        hydrateWorktreeRuntime(candidateRoot, isolatedDir);
        if (sourceRoot !== candidateRoot) {
            hydrateWorktreeRuntime(sourceRoot, isolatedDir);
        }

        const realCandidateRoot = realpathSync(candidateRoot);

        for (const rawRel of overlayPaths) {
            const rel = normalizeRelPath(rawRel);

            if (rel === '' || rel.startsWith('..') || isAbsolute(rawRel) || rel.split('/').includes('..')) {
                throw new Error(`unsafe baseline overlay path "${rawRel}"`);
            }

            const src = resolve(candidateRoot, rel);

            if (!existsSync(src)) continue;

            const srcLstat = lstatSync(src);

            if (srcLstat.isSymbolicLink() || !srcLstat.isFile()) {
                throw new Error(`baseline overlay source "${rawRel}" must be a regular file`);
            }

            const realSrc = realpathSync(src);
            const relFromCand = relative(realCandidateRoot, realSrc);

            if (relFromCand.startsWith('..') || isAbsolute(relFromCand)) {
                throw new Error(`overlay path "${rawRel}" escapes candidate root`);
            }

            const { resolvedPath: dest } = ensureConfinedDestination(isolatedDir, rel);
            const bytes = readFileSync(realSrc);
            const fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o644);

            try {
                writeFileSync(fd, bytes);
            } finally {
                closeSync(fd);
            }
        }

        refreshBaselineComposerAutoload(isolatedDir);

        return await fn(isolatedDir);
    } finally {
        rmSync(container, { recursive: true, force: true });
    }
}

export type PlanningReportTemplate = 'quality-audit' | 'punchlist-review';

export interface ScopedReportDelivery {
    path: string;
    resolvedPath: string;
    bytes: number;
    digest: Digest;
}

const QUALITY_AUDIT_REQUIRED_AREAS: readonly { name: string; re: RegExp }[] = [
    { name: 'Architecture and DDD', re: /architecture\s+and\s+ddd/i },
    { name: 'Workflow correctness', re: /workflow\s+correctness/i },
    { name: 'Security', re: /security/i },
    { name: 'Test proof', re: /test\s+proof/i },
];

const GRADE_TOKEN_RE = /\b(?:[A-F][+-]?|pass|warn|fail|strong|adequate|weak|sound|critical|high|medium|low|\d+\s*\/\s*\d+)\b/i;

function validateQualityAuditContent(content: string): void {
    const lines = content.split('\n');

    for (const area of QUALITY_AUDIT_REQUIRED_AREAS) {
        const lineIdx = lines.findIndex((line) => area.re.test(line));

        if (lineIdx < 0) {
            throw new Error(`quality-audit report missing required graded area "${area.name}"`);
        }

        // Inspect the area's heading/row plus up to 4 following lines for an explicit grade AND rationale.
        const snippet = lines.slice(lineIdx, lineIdx + 5).join(' ');
        const strippedArea = snippet.replace(area.re, '').trim();

        if (!GRADE_TOKEN_RE.test(strippedArea)) {
            throw new Error(`quality-audit report area "${area.name}" is missing an explicit grade`);
        }

        // Strip grade tokens, punctuation, and markdown formatting to verify a substantive reason exists.
        const reasonWords = strippedArea
            .replace(GRADE_TOKEN_RE, '')
            .replace(/[#|:\-–—*`_[\]()]/g, ' ')
            .split(/\s+/)
            .filter((word) => word.length >= 3);

        if (reasonWords.length < 3) {
            throw new Error(`quality-audit report area "${area.name}" must include a substantive reason alongside its grade`);
        }
    }

    if (!/\bclean\b/i.test(content) || !/\bunreviewed\b/i.test(content)) {
        throw new Error('quality-audit report must name both clean and unreviewed areas');
    }
}

function validatePunchlistReviewContent(content: string): void {
    const lines = content.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    const firstNonEmpty = lines[0] ?? '';

    if (!/\b(?:ready|not\s+ready|changes\s+needed|verdict)\b/i.test(firstNonEmpty)) {
        throw new Error('punchlist-review report must state readiness verdict first');
    }

    if (!/\b(?:required\s+changes|changes\s+needed|findings)\b/i.test(content)) {
        throw new Error('punchlist-review report must list required changes or findings');
    }

    if (!/\b(?:sound\s+tasks|sound)\b/i.test(content)) {
        throw new Error('punchlist-review report must name sound tasks');
    }
}

/**
 * Validates required structure for scoped planning reports (`quality-audit` and `punchlist-review`),
 * requires non-empty authorized prefixes, confines parent directories and destination with no-follow
 * resolution inside `workspaceRoot`, and atomically delivers the report (PL-1 R-3 / R4).
 */
export function deliverScopedPlanningReport(input: {
    workspaceRoot: string;
    reportPath: string;
    allowedPrefixes: readonly string[];
    template: PlanningReportTemplate;
    content: string;
}): ScopedReportDelivery {
    if (input.template !== 'quality-audit' && input.template !== 'punchlist-review') {
        throw new Error(`unsupported planning report template "${String(input.template)}"`);
    }

    if (input.allowedPrefixes.length === 0) {
        throw new Error('scoped planning report requires non-empty allowedPrefixes');
    }

    const rel = normalizeRelPath(input.reportPath);

    if (rel === '' || isAbsolute(input.reportPath) || rel.split('/').includes('..')) {
        throw new Error(`scoped planning report path "${input.reportPath}" must be a safe relative path`);
    }

    if (!matchesPrefixOrPath(rel, input.allowedPrefixes)) {
        throw new Error(`scoped planning report path "${rel}" is outside allowed prefixes (${input.allowedPrefixes.join(', ')})`);
    }

    const content = input.content.trim();

    if (content === '') {
        throw new Error('scoped planning report content must be non-blank');
    }

    if (input.template === 'quality-audit') {
        validateQualityAuditContent(content);
    } else {
        validatePunchlistReviewContent(content);
    }

    const { resolvedPath } = ensureConfinedDestination(input.workspaceRoot, rel);

    atomicWriteFile(resolvedPath, `${input.content.replace(/\n*$/, '\n')}`);
    const written = readFileSync(resolvedPath);

    return {
        path: rel,
        resolvedPath,
        bytes: written.byteLength,
        digest: sha256Hex(written),
    };
}

export interface NoteAck {
    ok: true;
    recordId: string;
    noteId: string;
    action: 'add' | 'close';
    at: string;
    ackDigest: Digest;
}

/**
 * Durable, kernel-locked scoped note channel with explicit acknowledgment and exact closure (PL-1 R-3 / R3).
 * Both add and close receipts return and hash the EXACT record written under the kernel lock.
 */
export class ScopedNoteChannel {
    readonly filePath: string;
    readonly punchListId: string;
    readonly taskId: string;
    readonly occurrence: number;

    constructor(runDirectory: string, punchListId: string, taskId: string, occurrence = 0) {
        this.punchListId = punchListId;
        this.taskId = taskId;
        this.occurrence = occurrence;
        this.filePath = notesFile(runDirectory, punchListId, taskId, occurrence);
    }

    add(input: { agent?: string; type: NoteType; text: string; file?: string | null; line?: number | null }): NoteAck {
        const text = input.text.trim();

        if (text === '') {
            throw new Error('scoped note text must be non-blank');
        }

        const added = addNote(this.filePath, {
            agent: input.agent ?? 'main',
            type: input.type,
            text,
            file: input.file ?? null,
            line: input.line ?? null,
        });
        const recordId = added.recordId ?? '';

        if (recordId === '') {
            throw new Error('addNote did not persist a durable recordId');
        }

        return {
            ok: true,
            recordId,
            noteId: added.id,
            action: 'add',
            at: added.at,
            ackDigest: digestOfJson({ file: this.filePath, recordId, noteId: added.id, action: 'add', at: added.at }),
        };
    }

    close(input: { id: string; how: NoteClosing; reason: string; agent?: string }): NoteAck {
        const reason = input.reason.trim();

        if (reason === '') {
            throw new Error(`closing note "${input.id}" requires a non-blank reason`);
        }

        const closed = closeNoteWithReceipt(this.filePath, {
            id: input.id,
            agent: input.agent ?? 'main',
            how: input.how,
            reason,
        });

        if (!closed.ok) {
            throw new Error(closed.problem);
        }

        const { record } = closed;

        return {
            ok: true,
            recordId: record.recordId,
            noteId: record.id,
            action: 'close',
            at: record.at,
            ackDigest: digestOfJson({
                file: this.filePath,
                recordId: record.recordId,
                noteId: record.id,
                action: 'close',
                how: record.how,
                at: record.at,
            }),
        };
    }

    list(): Note[] {
        return readNotes(this.filePath);
    }

    openNotes(): Note[] {
        return readNotes(this.filePath).filter((n) => n.status === 'open');
    }
}
