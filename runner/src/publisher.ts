import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
    appendFileSync,
    chmodSync,
    chownSync,
    copyFileSync,
    cpSync,
    existsSync,
    lchownSync,
    linkSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type { RepositoryConfig } from './config.ts';
import { runShell, tail } from './exec.ts';
import type { BwrapBindPair } from './exec.ts';
import { readDigestMatchedPunchList } from './extend.ts';
import { missingCriticalProofReason, settledFindings, unresolvedCriticalSubjects } from './findings.ts';
import { Git } from './git.ts';
import type { WorktreeHeadHold } from './git.ts';
import {
    canonicalJson,
    computeGroupDigest,
    digestOfJson,
    sha256Hex,
    subjectKeyString,
    verifyAuthoritySnapshot,
} from './kernel.ts';
import type {
    ControlVersion,
    CriticalSubjectCard,
    Digest,
    GateReceipt,
    GroupDecision,
    GroupReply,
    GroupReplyReceipt,
    Oid,
    PendingCriticalGroup,
    PriorCriticalDecision,
    Publication,
    RecordedGroupDecision,
    TaskKey,
} from './kernel.ts';
import { canonicalGitCommonDir, cleanGitEnv } from './ownership.ts';
import type { RepositoryLease } from './ownership.ts';
import { allProfiles, findProfile, resolveSettings, unrunnableReason } from './profiles.ts';
import type { PunchList } from './punch-list.ts';
import { autoFix } from './risk.ts';
import type { RiskBar } from './risk.ts';
import { loadPunchList } from './run.ts';
import type { RunContext } from './run.ts';
import { flushPendingEvents, queuePendingEvents } from './state.ts';
import type { PunchListRun, RunState, TaskRun } from './state.ts';

/** Review/audit task modes that `--skip-rest` can never skip when still pending. */
const MANDATORY_REVIEW_MODES = new Set(['AUDIT_BRIEF', 'CLOSING_AUDIT', 'POST_REVIEW', 'REVIEW_AND_FIX']);

/** Standard LAD Stack merge commit subject for integrating a punch list branch into its base. */
export function mergeMessage(run: Pick<PunchListRun, 'branch'>, punchList: Pick<PunchList, 'goal'>): string {
    return `:twisted_rightwards_arrows: Merge ${run.branch}: ${punchList.goal.replace(/\.$/, '')}`;
}

export function pendingRefFor(pubId: string): string {
    return `refs/lad/pending/${pubId}`;
}

export function receiptRefFor(pubId: string): string {
    return `refs/lad/receipts/${pubId}`;
}

function fullLocalRef(branch: string): string {
    return branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
}

function realOrResolved(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return resolve(path);
    }
}

function fileBytesDigest(root: string, relOrAbsPath: string): string | null {
    const target = resolve(root, relOrAbsPath);

    if (!existsSync(target)) return null;

    try {
        if (!statSync(target).isFile()) return null;

        return sha256Hex(readFileSync(target));
    } catch {
        return null;
    }
}

/** Volatile shell/harness and systemd-scope variables excluded from both the gate child environment and ControlVersion hashing. */
const NON_GATE_ENV_KEYS = new Set([
    'TMPDIR',
    'HOME',
    'XDG_CACHE_HOME',
    'NPM_CONFIG_CACHE',
    'XDG_STATE_HOME',
    'PWD',
    'OLDPWD',
    'SHLVL',
    '_',
    'INVOCATION_ID',
    'JOURNAL_STREAM',
    'SYSTEMD_EXEC_PID',
    'NOTIFY_SOCKET',
]);

/**
 * Computes the exact deterministic inherited environment passed into candidate gate execution and
 * bound into `ControlVersion.environment`, ensuring every gate-visible variable (including `CI`,
 * `NODE_ENV`, `LAD_ENV`, `PATH`, locale, and custom flags) invalidates stale approvals when changed (AU-11).
 */
export function effectiveGateEnvironment(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const cleaned = cleanGitEnv(baseEnv);
    const result: Record<string, string> = {};

    for (const key of Object.keys(cleaned).sort()) {
        if (NON_GATE_ENV_KEYS.has(key)) continue;

        const value = cleaned[key];

        if (value !== undefined) {
            result[key] = value;
        }
    }

    return result;
}

const DEPENDENCY_MANIFEST_FILES = [
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'composer.json',
    'composer.lock',
] as const;

const INSTALLED_DEPENDENCY_ROOTS = ['node_modules', 'vendor'] as const;

function directoryMode(dir: string): number | null {
    if (dir === '') return null;

    try {
        return statSync(dir).mode & 0o7777;
    } catch {
        return null;
    }
}

function directoryGid(dir: string): number | null {
    if (dir === '') return null;

    try {
        return statSync(dir).gid;
    } catch {
        return null;
    }
}

function currentProcessEgid(): number | null {
    if (typeof process.getegid === 'function') return process.getegid();
    if (typeof process.getgid === 'function') return process.getgid();

    return null;
}

function syncPathGid(absPath: string, targetGid: number | null, follow = false): void {
    if (targetGid === null) return;

    try {
        const st = follow ? statSync(absPath) : lstatSync(absPath);

        if (st.gid !== targetGid) {
            if (follow) {
                chownSync(absPath, -1, targetGid);
            } else {
                lchownSync(absPath, -1, targetGid);
            }
        }
    } catch {
        // Best effort; materializedRegistry below enforces exact GID parity and fails closed on mismatch.
    }
}

/**
 * Reads the current process umask without mutating it (preferring Linux `/proc/self/status`
 * to avoid mutating or triggering deprecation warnings on `process.umask()`).
 */
function currentProcessUmask(): number {
    try {
        const status = readFileSync('/proc/self/status', 'utf8');
        const match = /^Umask:\s*([0-7]+)\s*$/m.exec(status);

        if (match !== null) {
            return Number.parseInt(match[1]!, 8) & 0o777;
        }
    } catch {
        // Fall back to process.umask() on non-Linux hosts.
    }

    return process.umask() & 0o777;
}

interface PosixAclSnapshot {
    access: string | null;
    default: string | null;
}

const EMPTY_POSIX_ACL: PosixAclSnapshot = { access: null, default: null };

const READ_POSIX_ACLS_PY = [
    'import json, os, sys',
    'items = json.load(sys.stdin)',
    'out = {}',
    'for item in items:',
    '    p = item["path"]',
    '    follow = bool(item.get("follow", False))',
    '    acc = None',
    '    dfl = None',
    '    try:',
    '        acc = os.getxattr(p, "system.posix_acl_access", follow_symlinks=follow).hex()',
    '    except OSError:',
    '        pass',
    '    try:',
    '        dfl = os.getxattr(p, "system.posix_acl_default", follow_symlinks=follow).hex()',
    '    except OSError:',
    '        pass',
    '    if acc is not None or dfl is not None:',
    '        out[p] = {"access": acc, "default": dfl}',
    'sys.stdout.write(json.dumps(out))',
].join('\n');

const APPLY_POSIX_ACLS_PY = [
    'import json, os, stat, struct, sys',
    'ops = json.load(sys.stdin)',
    'for op in ops:',
    '    p = op["path"]',
    '    follow = bool(op.get("follow", False))',
    '    if op.get("clearDefault"):',
    '        try:',
    '            os.removexattr(p, "system.posix_acl_default", follow_symlinks=follow)',
    '        except OSError:',
    '            pass',
    '    if op.get("default") is not None:',
    '        try:',
    '            os.setxattr(p, "system.posix_acl_default", bytes.fromhex(op["default"]), follow_symlinks=follow)',
    '        except OSError:',
    '            pass',
    '    if op.get("clearAccess"):',
    '        try:',
    '            os.getxattr(p, "system.posix_acl_access", follow_symlinks=follow)',
    '            st = os.stat(p) if follow else os.lstat(p)',
    '            m = stat.S_IMODE(st.st_mode)',
    '            minimal = struct.pack("<IHHIHHIHHI", 2, 1, (m >> 6) & 7, 0xFFFFFFFF, 4, (m >> 3) & 7, 0xFFFFFFFF, 32, m & 7, 0xFFFFFFFF)',
    '            os.setxattr(p, "system.posix_acl_access", minimal, follow_symlinks=follow)',
    '        except OSError:',
    '            pass',
    '    if op.get("access") is not None:',
    '        try:',
    '            os.setxattr(p, "system.posix_acl_access", bytes.fromhex(op["access"]), follow_symlinks=follow)',
    '        except OSError:',
    '            pass',
].join('\n');

function readPosixAclsBatch(requests: readonly { path: string; follow?: boolean }[]): Map<string, PosixAclSnapshot> {
    const result = new Map<string, PosixAclSnapshot>();

    if (process.platform !== 'linux' || requests.length === 0) return result;

    const deduped: { path: string; follow: boolean }[] = [];
    const seen = new Set<string>();

    for (const req of requests) {
        if (req.path === '' || seen.has(req.path)) continue;
        seen.add(req.path);
        deduped.push({ path: req.path, follow: req.follow === true });
    }

    if (deduped.length === 0) return result;

    try {
        const res = spawnSync('python3', ['-c', READ_POSIX_ACLS_PY], {
            input: JSON.stringify(deduped),
            encoding: 'utf8',
            maxBuffer: 16 * 1024 * 1024,
        });

        if (res.status !== 0 || res.stdout === '') return result;

        const parsed = JSON.parse(res.stdout) as Record<string, { access?: string | null; default?: string | null }>;

        for (const [absPath, snap] of Object.entries(parsed)) {
            result.set(absPath, {
                access: typeof snap.access === 'string' ? snap.access : null,
                default: typeof snap.default === 'string' ? snap.default : null,
            });
        }
    } catch {
        // Filesystem or host without python3/xattr support: degrade cleanly to mode-only binding.
    }

    return result;
}

interface ApplyPosixAclOp {
    path: string;
    follow?: boolean;
    access?: string | null;
    default?: string | null;
    clearAccess?: boolean;
    clearDefault?: boolean;
}

function applyPosixAclsBatch(ops: readonly ApplyPosixAclOp[]): void {
    if (process.platform !== 'linux' || ops.length === 0) return;

    try {
        spawnSync('python3', ['-c', APPLY_POSIX_ACLS_PY], {
            input: JSON.stringify(ops),
            encoding: 'utf8',
            maxBuffer: 16 * 1024 * 1024,
        });
    } catch {
        // Best effort; materializedRegistry below enforces exact mode + ACL parity.
    }
}

/**
 * Predicts the exact Linux kernel POSIX mode and inherited ACL xattrs produced by `mkdir(child, 0o777)`
 * inside a parent directory holding Linux POSIX ACL v2 `system.posix_acl_default` (AU-11).
 */
function predictChildDirFromDefaultAcl(
    defaultAclHex: string,
    parentSetgid: number,
): { mode: number; access: string | null; default: string } | null {
    const buf = Buffer.from(defaultAclHex, 'hex');

    if (buf.length < 4 + 24 || (buf.length - 4) % 8 !== 0) return null;
    if (buf.readUInt32LE(0) !== 2) return null;

    let userPerm: number | null = null;
    let groupPerm: number | null = null;
    let maskPerm: number | null = null;
    let otherPerm: number | null = null;
    let entryCount = 0;

    for (let off = 4; off + 8 <= buf.length; off += 8) {
        const tag = buf.readUInt16LE(off);
        const perm = buf.readUInt16LE(off + 2) & 0o7;

        entryCount += 1;
        if (tag === 0x01) userPerm = perm;
        else if (tag === 0x04) groupPerm = perm;
        else if (tag === 0x10) maskPerm = perm;
        else if (tag === 0x20) otherPerm = perm;
    }

    if (userPerm === null || otherPerm === null) return null;

    const effectiveGroup = maskPerm !== null ? maskPerm : groupPerm;

    if (effectiveGroup === null) return null;

    const mode = ((userPerm << 6) | (effectiveGroup << 3) | otherPerm) | (parentSetgid & 0o2000);
    const isExtended = maskPerm !== null || entryCount > 3;

    return {
        mode,
        access: isExtended ? defaultAclHex : null,
        default: defaultAclHex,
    };
}

function predictCreatedDirState(
    parentDefaultAcl: string | null,
    parentSetgid: number,
    umask: number,
): { mode: number; access: string | null; default: string | null } {
    if (parentDefaultAcl !== null) {
        const fromAcl = predictChildDirFromDefaultAcl(parentDefaultAcl, parentSetgid);

        if (fromAcl !== null) {
            return fromAcl;
        }
    }

    return {
        mode: (0o777 & ~umask) | (parentSetgid & 0o2000),
        access: null,
        default: null,
    };
}

function isDependencyPath(relPath: string): boolean {
    return INSTALLED_DEPENDENCY_ROOTS.some((dirName) => relPath === dirName || relPath.startsWith(`${dirName}/`));
}

function allTrackedPathsAt(root: string, candidateOid?: string): Set<string> {
    const tracked = new Set<string>();

    if (root === '') return tracked;

    try {
        const repoGit = new Git(root);
        const ref = candidateOid ?? 'HEAD';

        for (const relPath of repoGit.filesAt(ref)) {
            tracked.add(relPath);
        }
    } catch {
        // Non-git or empty repo: no tracked paths.
    }

    return tracked;
}

function trackedDependencyPathsAt(root: string, candidateOid?: string): Set<string> {
    const tracked = new Set<string>();

    for (const relPath of allTrackedPathsAt(root, candidateOid)) {
        if (isDependencyPath(relPath)) {
            tracked.add(relPath);
        }
    }

    return tracked;
}

function hasUntrackedEntryUnder(
    root: string,
    relDir: string,
    headFiles: ReadonlySet<string>,
    headDirs: ReadonlySet<string>,
): boolean {
    let entries: string[];

    try {
        entries = readdirSync(join(root, relDir));
    } catch {
        return false;
    }

    for (const name of entries) {
        const relPath = `${relDir}/${name}`;

        if (headFiles.has(relPath)) continue;

        if (headDirs.has(relPath)) {
            if (hasUntrackedEntryUnder(root, relPath, headFiles, headDirs)) return true;
            continue;
        }

        return true;
    }

    return false;
}

function trackedTreeEntriesAt(root: string, ref: string): Map<string, { mode: string; oid: string }> {
    const entries = new Map<string, { mode: string; oid: string }>();

    if (root === '') return entries;

    const res = spawnSync('git', ['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', ref], {
        cwd: root,
        env: cleanGitEnv(),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });

    if (res.status !== 0 || res.stdout === '') return entries;

    for (const record of res.stdout.split('\0')) {
        if (record === '') continue;

        const tab = record.indexOf('\t');

        if (tab === -1) continue;

        const meta = record.slice(0, tab).split(' ');
        const relPath = record.slice(tab + 1);

        if (meta.length >= 3 && meta[1] === 'blob' && relPath !== '') {
            entries.set(relPath, { mode: meta[0]!, oid: meta[2]! });
        }
    }

    return entries;
}

interface SurvivingTrackedPlan {
    regularFiles: string[];
    symlinks: string[];
}

/**
 * Returns every tracked regular file and tracked symlink (across the full repo including `app/`,
 * `vendor/`, and `node_modules/`) whose Git `(mode, blobOid)` in `HEAD` equals `(mode, blobOid)` in
 * `candidateOid` and currently exists with matching type in `root`. Git checkout/merge leaves these
 * inodes untouched on disk, so their live `gid`, POSIX mode, `system.posix_acl_access`, and
 * hard-link inode equivalence survive installation (AU-11).
 */
function survivingTrackedFilesPlan(root: string, candidateOid?: string): SurvivingTrackedPlan {
    const regularFiles: string[] = [];
    const symlinks: string[] = [];

    if (root === '') return { regularFiles, symlinks };

    const headEntries = trackedTreeEntriesAt(root, 'HEAD');
    const candEntries = candidateOid !== undefined ? trackedTreeEntriesAt(root, candidateOid) : headEntries;

    for (const [relPath, headEntry] of headEntries) {
        const candEntry = candEntries.get(relPath);

        if (candEntry === undefined || candEntry.mode !== headEntry.mode || candEntry.oid !== headEntry.oid) {
            continue;
        }

        if (headEntry.mode === '100644' || headEntry.mode === '100755') {
            try {
                if (lstatSync(join(root, relPath)).isFile()) {
                    regularFiles.push(relPath);
                }
            } catch {
                // File absent on disk; Git creates it fresh during checkout.
            }
        } else if (headEntry.mode === '120000') {
            try {
                if (lstatSync(join(root, relPath)).isSymbolicLink()) {
                    symlinks.push(relPath);
                }
            } catch {
                // Symlink absent on disk; Git creates it fresh during checkout.
            }
        }
    }

    return {
        regularFiles: regularFiles.sort((a, b) => a.localeCompare(b)),
        symlinks: symlinks.sort((a, b) => a.localeCompare(b)),
    };
}

function survivingTrackedFilesDigest(
    targetRoot: string,
    plan: SurvivingTrackedPlan | undefined,
    sharedInodeLeader: Map<string, string> = new Map<string, string>(),
): Digest | null {
    if (targetRoot === '' || plan === undefined || (plan.regularFiles.length === 0 && plan.symlinks.length === 0)) {
        return null;
    }

    const aclRequests = plan.regularFiles.map((relPath) => ({ path: join(targetRoot, relPath), follow: false }));
    const acls = readPosixAclsBatch(aclRequests);
    const hash = createHash('sha256');
    let foundAny = false;

    for (const relPath of plan.regularFiles) {
        const absPath = join(targetRoot, relPath);
        let mode = -1;
        let gid = -1;
        let leader = relPath;

        try {
            const st = lstatSync(absPath);

            if (st.isFile()) {
                mode = st.mode & 0o7777;
                gid = st.gid;
                const inodeKey = `${st.dev}:${st.ino}`;
                const existing = sharedInodeLeader.get(inodeKey);

                if (existing === undefined) {
                    sharedInodeLeader.set(inodeKey, relPath);
                } else {
                    leader = existing;
                }
            }
        } catch {
            mode = -1;
            gid = -1;
        }

        const snap = acls.get(absPath) ?? EMPTY_POSIX_ACL;

        foundAny = true;
        hash.update(`SF\0${relPath}\0${mode}\0${gid}\0${leader}\0${snap.access ?? ''}\0`);
    }

    for (const relPath of plan.symlinks) {
        const absPath = join(targetRoot, relPath);
        let gid = -1;
        let leader = relPath;

        try {
            const st = lstatSync(absPath);

            if (st.isSymbolicLink()) {
                gid = st.gid;
                const inodeKey = `${st.dev}:${st.ino}`;
                const existing = sharedInodeLeader.get(inodeKey);

                if (existing === undefined) {
                    sharedInodeLeader.set(inodeKey, relPath);
                } else {
                    leader = existing;
                }
            }
        } catch {
            gid = -1;
        }

        foundAny = true;
        hash.update(`SL\0${relPath}\0${gid}\0${leader}\0`);
    }

    return foundAny ? hash.digest('hex') : null;
}

interface NonDependencyDirPlan {
    survivingDirs: Map<string, { mode: number; gid: number }>;
    orderedCandidateDirs: string[];
}

function nonDependencyTrackedDirPlan(root: string, candidateOid?: string): NonDependencyDirPlan {
    const survivingDirs = new Map<string, { mode: number; gid: number }>();

    if (root === '') {
        return { survivingDirs, orderedCandidateDirs: [] };
    }

    const headFiles = allTrackedPathsAt(root, 'HEAD');
    const candidateFiles = candidateOid !== undefined ? allTrackedPathsAt(root, candidateOid) : headFiles;
    const headDirs = ancestorDirectoryPrefixes(headFiles);
    const candidateDirs = ancestorDirectoryPrefixes(candidateFiles);
    const commonFiles = new Set<string>();

    for (const relPath of headFiles) {
        if (candidateFiles.has(relPath)) commonFiles.add(relPath);
    }

    const commonDirs = ancestorDirectoryPrefixes(commonFiles);
    const orderedCandidateDirs = [...candidateDirs]
        .filter((dir) => !isDependencyPath(dir))
        .sort((a, b) => a.length - b.length || a.localeCompare(b));

    for (const dir of orderedCandidateDirs) {
        let st;

        try {
            st = lstatSync(join(root, dir));
        } catch {
            continue;
        }

        if (!st.isDirectory()) continue;

        if (!headDirs.has(dir) || commonDirs.has(dir) || hasUntrackedEntryUnder(root, dir, headFiles, headDirs)) {
            survivingDirs.set(dir, { mode: st.mode & 0o7777, gid: st.gid });
        }
    }

    return { survivingDirs, orderedCandidateDirs };
}

function nonDependencyDirModesDigest(
    targetRoot: string,
    plan: NonDependencyDirPlan | undefined,
    isMaterializedGate: boolean,
    rootAcl: PosixAclSnapshot,
    umask: number,
): Digest | null {
    if (targetRoot === '' || plan === undefined || plan.orderedCandidateDirs.length === 0) {
        return null;
    }

    const aclRequests: { path: string; follow?: boolean }[] = [];

    for (const relDir of plan.orderedCandidateDirs) {
        if (isMaterializedGate || plan.survivingDirs.has(relDir)) {
            aclRequests.push({ path: join(targetRoot, relDir), follow: false });
        }
    }

    const dirAcls = readPosixAclsBatch(aclRequests);
    const hash = createHash('sha256');
    const rootSetgid = (directoryMode(targetRoot) ?? 0) & 0o2000;
    const rootGid = directoryGid(targetRoot) ?? currentProcessEgid() ?? -1;
    const processEgid = currentProcessEgid() ?? rootGid;
    const effectiveSetgid = new Map<string, number>();
    const effectiveGid = new Map<string, number>();
    const effectiveDefaultAcl = new Map<string, string | null>();
    let foundAny = false;

    for (const relDir of plan.orderedCandidateDirs) {
        const absDir = join(targetRoot, relDir);

        if (plan.survivingDirs.has(relDir)) {
            const planned = plan.survivingDirs.get(relDir)!;
            let mode = planned.mode;
            let gid = planned.gid;

            if (isMaterializedGate) {
                try {
                    const st = lstatSync(absDir);

                    mode = st.isDirectory() ? (st.mode & 0o7777) : -1;
                    gid = st.isDirectory() ? st.gid : -1;
                } catch {
                    mode = -1;
                    gid = -1;
                }
            }

            const snap = dirAcls.get(absDir) ?? EMPTY_POSIX_ACL;

            effectiveSetgid.set(relDir, mode > 0 ? (mode & 0o2000) : 0);
            effectiveGid.set(relDir, gid);
            effectiveDefaultAcl.set(relDir, snap.default);
            foundAny = true;
            hash.update(`DM\0${relDir}\0${mode}\0${gid}\0${snap.access ?? ''}\0${snap.default ?? ''}\0`);
            continue;
        }

        let mode = -1;
        let gid = -1;
        let accessAcl: string | null = null;
        let defaultAcl: string | null = null;

        if (isMaterializedGate) {
            try {
                const st = lstatSync(absDir);

                if (st.isDirectory()) {
                    mode = st.mode & 0o7777;
                    gid = st.gid;
                }
            } catch {
                mode = -1;
                gid = -1;
            }

            const snap = dirAcls.get(absDir) ?? EMPTY_POSIX_ACL;

            accessAcl = snap.access;
            defaultAcl = snap.default;
        } else {
            const slash = relDir.lastIndexOf('/');
            const parentRel = slash === -1 ? '' : relDir.slice(0, slash);
            const parentSgid = slash === -1 ? rootSetgid : (effectiveSetgid.get(parentRel) ?? rootSetgid);
            const parentGid = slash === -1 ? rootGid : (effectiveGid.get(parentRel) ?? rootGid);
            const parentDefAcl = slash === -1
                ? rootAcl.default
                : (effectiveDefaultAcl.has(parentRel) ? effectiveDefaultAcl.get(parentRel)! : rootAcl.default);
            const predicted = predictCreatedDirState(parentDefAcl, parentSgid, umask);

            mode = predicted.mode;
            gid = parentSgid !== 0 ? parentGid : processEgid;
            accessAcl = predicted.access;
            defaultAcl = predicted.default;
        }

        effectiveSetgid.set(relDir, mode > 0 ? (mode & 0o2000) : 0);
        effectiveGid.set(relDir, gid);
        effectiveDefaultAcl.set(relDir, defaultAcl);
        foundAny = true;
        hash.update(`DN\0${relDir}\0${mode}\0${gid}\0${accessAcl ?? ''}\0${defaultAcl ?? ''}\0`);
    }

    return foundAny ? hash.digest('hex') : null;
}

function ancestorDirectoryPrefixes(paths: ReadonlySet<string>): Set<string> {
    const dirs = new Set<string>();

    for (const relPath of paths) {
        let idx = relPath.indexOf('/');

        while (idx !== -1) {
            dirs.add(relPath.slice(0, idx));
            idx = relPath.indexOf('/', idx + 1);
        }
    }

    return dirs;
}

function excludedDependencySets(root: string, candidateOid?: string): {
    files: Set<string>;
    dirs: Set<string>;
    survivingTrackedDirs: Set<string>;
    candidateDirs: Set<string>;
} {
    const headFiles = trackedDependencyPathsAt(root, 'HEAD');
    const candidateFiles = candidateOid !== undefined ? trackedDependencyPathsAt(root, candidateOid) : headFiles;
    const files = new Set<string>(headFiles);

    for (const relPath of candidateFiles) {
        files.add(relPath);
    }

    const headDirs = ancestorDirectoryPrefixes(headFiles);
    const candidateDirs = ancestorDirectoryPrefixes(candidateFiles);
    const commonFiles = new Set<string>();

    for (const relPath of headFiles) {
        if (candidateFiles.has(relPath)) commonFiles.add(relPath);
    }

    const commonTrackedDirs = ancestorDirectoryPrefixes(commonFiles);
    const survivingTrackedDirs = new Set<string>();

    // AU-11: A directory in `candidateDirs` that already exists on disk in `root` retains `root`'s
    // inode and POSIX mode across Git's HEAD -> C checkout if and only if:
    //   (a) `HEAD` had no tracked files under `dir` (so Git never removes anything inside `dir`), OR
    //   (b) at least one tracked file path under `dir` survives in BOTH `HEAD` and `C` (keeping
    //       `dir` non-empty throughout Git's deletion pass), OR
    //   (c) `dir` holds a surviving untracked/ignored child (handled dynamically by `childSurvived`).
    // When every tracked file in `dir` is removed/replaced and no ignored child exists, Git rmdir()s
    // and recreates `dir` fresh at `(0o777 & ~umask) | (parentEffectiveMode & 0o2000)`.
    for (const dir of candidateDirs) {
        if (headDirs.has(dir) && !commonTrackedDirs.has(dir) && !hasUntrackedEntryUnder(root, dir, headFiles, headDirs)) continue;

        try {
            if (lstatSync(join(root, dir)).isDirectory()) {
                survivingTrackedDirs.add(dir);
            }
        } catch {
            // Directory does not exist in `root`; Git creates it fresh on checkout of `C`.
        }
    }

    return { files, dirs: ancestorDirectoryPrefixes(files), survivingTrackedDirs, candidateDirs };
}

/**
 * Cryptographically binds EVERY surviving untracked/ignored installed dependency file, symlink,
 * empty ignored directory, surviving existing ancestor directory POSIX mode, AND inherited
 * POSIX `S_ISGID` (`0o2000`) bits on recreated/newly created dependency directories inside
 * `node_modules/` and `vendor/` — excluding file bytes tracked in `root`'s current `HEAD` (which
 * Git deletes when absent from `C`) and file bytes tracked in `C` (which `C`'s tree OID already
 * binds), while binding POSIX directory modes and setgid inheritance that Git never stores (AU-11).
 */
function installedDependencyTreeDigest(
    root: string,
    excludedFiles?: ReadonlySet<string>,
    excludedDirs?: ReadonlySet<string>,
    survivingTrackedDirs?: ReadonlySet<string>,
    candidateDirs?: ReadonlySet<string>,
    isMaterializedGate = false,
    rootAcl: PosixAclSnapshot = EMPTY_POSIX_ACL,
    umask = currentProcessUmask(),
    sharedInodeLeader: Map<string, string> = new Map<string, string>(),
): Digest | null {
    const hash = createHash('sha256');
    let foundAny = false;
    const files = excludedFiles ?? trackedDependencyPathsAt(root);
    const dirs = excludedDirs ?? ancestorDirectoryPrefixes(files);
    const preservedDirs = survivingTrackedDirs ?? dirs;
    const survivingDirModes = new Map<string, number>();
    const survivingDirGids = new Map<string, number>();
    const survivingDirAbsPaths = new Map<string, string>();
    const aclQueryPaths: { path: string; follow?: boolean }[] = [];
    const depFileEntries: { relPath: string; absPath: string }[] = [];

    const walk = (absDir: string, relPrefix: string): boolean => {
        let entries: string[];

        try {
            entries = readdirSync(absDir).sort();
        } catch {
            hash.update(`E\0${relPrefix}\0`);

            return true;
        }

        let hasSurviving = false;

        for (const name of entries) {
            const absPath = join(absDir, name);
            const relPath = relPrefix === '' ? name : `${relPrefix}/${name}`;
            let st;

            try {
                st = lstatSync(absPath);
            } catch {
                hash.update(`M\0${relPath}\0`);
                hasSurviving = true;
                continue;
            }

            if (st.isDirectory()) {
                if (files.has(relPath)) continue;

                if (!dirs.has(relPath)) {
                    foundAny = true;
                    hasSurviving = true;
                    const mode = st.mode & 0o7777;

                    survivingDirModes.set(relPath, mode);
                    survivingDirGids.set(relPath, st.gid);
                    survivingDirAbsPaths.set(relPath, absPath);
                    aclQueryPaths.push({ path: absPath, follow: false });
                    hash.update(`D\0${relPath}\0${mode}\0${st.gid}\0`);
                    walk(absPath, relPath);
                } else {
                    const childSurvived = walk(absPath, relPath);

                    // AU-11: Git never tracks POSIX directory modes or GIDs; bind the mode and GID of any
                    // ancestor directory that survives in the installed checkout (via a surviving ignored
                    // child or because it already existed on disk in `root` and is populated by `C`).
                    if (childSurvived || preservedDirs.has(relPath)) {
                        foundAny = true;
                        hasSurviving = true;
                        const mode = st.mode & 0o7777;

                        survivingDirModes.set(relPath, mode);
                        survivingDirGids.set(relPath, st.gid);
                        survivingDirAbsPaths.set(relPath, absPath);
                        aclQueryPaths.push({ path: absPath, follow: false });
                        hash.update(`DM\0${relPath}\0${mode}\0${st.gid}\0`);
                    }
                }

                continue;
            }

            if (files.has(relPath)) {
                continue;
            }

            foundAny = true;
            hasSurviving = true;

            if (st.isSymbolicLink()) {
                let target = '';

                try {
                    target = readlinkSync(absPath);
                } catch {
                    target = '<unreadable>';
                }

                const inodeKey = `${st.dev}:${st.ino}`;
                const existingLeader = sharedInodeLeader.get(inodeKey);
                const leader = existingLeader ?? relPath;

                if (existingLeader === undefined) {
                    sharedInodeLeader.set(inodeKey, relPath);
                }

                hash.update(`L\0${relPath}\0${target}\0${st.gid}\0${leader}\0`);
            } else if (st.isFile()) {
                const inodeKey = `${st.dev}:${st.ino}`;
                const existingLeader = sharedInodeLeader.get(inodeKey);
                const leader = existingLeader ?? relPath;

                if (existingLeader === undefined) {
                    sharedInodeLeader.set(inodeKey, relPath);
                }

                depFileEntries.push({ relPath, absPath });
                aclQueryPaths.push({ path: absPath, follow: false });
                hash.update(`F\0${relPath}\0${st.mode & 0o7777}\0${st.gid}\0${leader}\0${st.size}\0`);
                hash.update(readFileSync(absPath));
                hash.update('\0');
            } else {
                hash.update(`O\0${relPath}\0${st.mode}\0${st.gid}\0`);
            }
        }

        return hasSurviving;
    };

    for (const dirName of INSTALLED_DEPENDENCY_ROOTS) {
        const absRoot = join(root, dirName);
        let st;

        try {
            st = lstatSync(absRoot);
        } catch {
            continue;
        }

        if (st.isSymbolicLink()) {
            if (files.has(dirName)) continue;

            foundAny = true;
            let target = '';

            try {
                target = readlinkSync(absRoot);
            } catch {
                target = '<unreadable>';
            }

            hash.update(`RL\0${dirName}\0${target}\0`);

            try {
                const resolvedRoot = realpathSync(absRoot);

                if (lstatSync(resolvedRoot).isDirectory()) {
                    walk(resolvedRoot, dirName);
                }
            } catch {
                hash.update(`RE\0${dirName}\0`);
            }
        } else if (st.isDirectory()) {
            if (!files.has(dirName) && !dirs.has(dirName)) {
                foundAny = true;
                const mode = st.mode & 0o7777;

                survivingDirModes.set(dirName, mode);
                survivingDirGids.set(dirName, st.gid);
                survivingDirAbsPaths.set(dirName, absRoot);
                aclQueryPaths.push({ path: absRoot, follow: false });
                hash.update(`D\0${dirName}\0${mode}\0${st.gid}\0`);
                walk(absRoot, dirName);
            } else if (!files.has(dirName)) {
                const childSurvived = walk(absRoot, dirName);

                if (childSurvived || preservedDirs.has(dirName)) {
                    foundAny = true;
                    const mode = st.mode & 0o7777;

                    survivingDirModes.set(dirName, mode);
                    survivingDirGids.set(dirName, st.gid);
                    survivingDirAbsPaths.set(dirName, absRoot);
                    aclQueryPaths.push({ path: absRoot, follow: false });
                    hash.update(`DM\0${dirName}\0${mode}\0${st.gid}\0`);
                }
            } else {
                walk(absRoot, dirName);
            }
        }
    }

    const orderedCandidateDirs = candidateDirs === undefined
        ? []
        : [...candidateDirs].sort((a, b) => a.length - b.length || a.localeCompare(b));

    if (isMaterializedGate) {
        for (const relDir of orderedCandidateDirs) {
            if (!survivingDirModes.has(relDir)) {
                aclQueryPaths.push({ path: join(root, relDir), follow: false });
            }
        }
    }

    const acls = readPosixAclsBatch(aclQueryPaths);

    for (const [relDir, absPath] of [...survivingDirAbsPaths.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const snap = acls.get(absPath) ?? EMPTY_POSIX_ACL;

        if (snap.access !== null || snap.default !== null) {
            foundAny = true;
            hash.update(`DA\0${relDir}\0${snap.access ?? ''}\0${snap.default ?? ''}\0`);
        }
    }

    for (const { relPath, absPath } of depFileEntries) {
        const snap = acls.get(absPath) ?? EMPTY_POSIX_ACL;

        if (snap.access !== null) {
            foundAny = true;
            hash.update(`FA\0${relPath}\0${snap.access}\0`);
        }
    }

    // AU-11: Bind exact POSIX modes, S_ISGID + GID inheritance, AND inherited default/access POSIX ACLs
    // on recreated / newly created candidate dependency directories. On `root`, predict top-down
    // from `root` and surviving ancestors under current umask, GID & default ACLs; on `gateDir`, read
    // actual on-disk modes, GIDs & ACL xattrs so any umask, GID, or ACL drift fails closed!
    if (orderedCandidateDirs.length > 0) {
        const rootSetgid = (directoryMode(root) ?? 0) & 0o2000;
        const rootGid = directoryGid(root) ?? currentProcessEgid() ?? -1;
        const processEgid = currentProcessEgid() ?? rootGid;
        const effectiveSetgid = new Map<string, number>();
        const effectiveGid = new Map<string, number>();
        const effectiveDefaultAcl = new Map<string, string | null>();

        for (const relDir of orderedCandidateDirs) {
            if (survivingDirModes.has(relDir)) {
                const absPath = survivingDirAbsPaths.get(relDir)!;
                const snap = acls.get(absPath) ?? EMPTY_POSIX_ACL;

                effectiveSetgid.set(relDir, survivingDirModes.get(relDir)! & 0o2000);
                effectiveGid.set(relDir, survivingDirGids.get(relDir) ?? rootGid);
                effectiveDefaultAcl.set(relDir, snap.default);
                continue;
            }

            let mode = -1;
            let gid = -1;
            let accessAcl: string | null = null;
            let defaultAcl: string | null = null;

            if (isMaterializedGate) {
                const absDir = join(root, relDir);

                try {
                    const gateSt = lstatSync(absDir);

                    if (gateSt.isDirectory()) {
                        mode = gateSt.mode & 0o7777;
                        gid = gateSt.gid;
                    }
                } catch {
                    mode = -1;
                    gid = -1;
                }

                const snap = acls.get(absDir) ?? EMPTY_POSIX_ACL;

                accessAcl = snap.access;
                defaultAcl = snap.default;
            } else {
                const slash = relDir.lastIndexOf('/');
                const parentRel = slash === -1 ? '' : relDir.slice(0, slash);
                const parentSgid = slash === -1 ? rootSetgid : (effectiveSetgid.get(parentRel) ?? rootSetgid);
                const parentGid = slash === -1 ? rootGid : (effectiveGid.get(parentRel) ?? rootGid);
                const parentDefAcl = slash === -1
                    ? rootAcl.default
                    : (effectiveDefaultAcl.has(parentRel) ? effectiveDefaultAcl.get(parentRel)! : rootAcl.default);
                const predicted = predictCreatedDirState(parentDefAcl, parentSgid, umask);

                mode = predicted.mode;
                gid = parentSgid !== 0 ? parentGid : processEgid;
                accessAcl = predicted.access;
                defaultAcl = predicted.default;
            }

            effectiveSetgid.set(relDir, mode > 0 ? (mode & 0o2000) : 0);
            effectiveGid.set(relDir, gid);
            effectiveDefaultAcl.set(relDir, defaultAcl);
            foundAny = true;
            hash.update(`DN\0${relDir}\0${mode}\0${gid}\0${accessAcl ?? ''}\0${defaultAcl ?? ''}\0`);
        }
    }

    return foundAny ? hash.digest('hex') : null;
}

/**
 * Resolves the Playwright browser cache path visible to the host before the gate overrides
 * `HOME` and `XDG_CACHE_HOME` to isolated scratch directories, so both `ControlVersion.environment`
 * and `gateEnv` agree on exact browser availability.
 */
function resolvePlaywrightBrowsersPath(baseEnv: NodeJS.ProcessEnv = process.env): string | null {
    const explicit = baseEnv['PLAYWRIGHT_BROWSERS_PATH'];

    if (typeof explicit === 'string' && explicit.trim() !== '') {
        return explicit;
    }

    const xdgCache = baseEnv['XDG_CACHE_HOME'];

    if (typeof xdgCache === 'string' && xdgCache.trim() !== '') {
        const xdgPlaywright = join(xdgCache, 'ms-playwright');

        if (existsSync(xdgPlaywright)) {
            return xdgPlaywright;
        }
    }

    const effectiveHome = typeof baseEnv['HOME'] === 'string' && baseEnv['HOME'].trim() !== ''
        ? baseEnv['HOME']
        : homedir();
    const homePlaywright = join(effectiveHome, '.cache', 'ms-playwright');

    return existsSync(homePlaywright) ? homePlaywright : null;
}

/**
 * Hashes the ignored, untracked local `.env` bytes that `prepareGateRuntimeMounts` mounts read-only
 * into the isolated gate checkout, binding `.env` changes into `ControlVersion.registry` and
 * `postGateRegistry` so editing `.env` invalidates stale gate receipts.
 */
function ignoredDotEnvBytesDigest(
    root: string,
    candidateOid?: string,
    mountedEnvCopyPath?: string | null,
): string | null {
    if (mountedEnvCopyPath !== undefined) {
        return mountedEnvCopyPath === null ? null : fileBytesDigest('/', mountedEnvCopyPath);
    }

    if (root === '') return null;

    const rootEnv = join(root, '.env');

    try {
        if (!lstatSync(rootEnv).isFile()) return null;
    } catch {
        return null;
    }

    const ignored = runGitPrivate(root, ['check-ignore', '-q', '--', '.env']);

    if (ignored.status !== 0) return null;

    const tracked = runGitPrivate(root, ['ls-files', '--', '.env']);

    if (tracked.status !== 0 || tracked.stdout.trim() !== '') return null;

    if (candidateOid !== undefined && candidateOid !== '') {
        const inCandidate = runGitPrivate(root, ['cat-file', '-e', `${candidateOid}:.env`]);

        if (inCandidate.status === 0) return null;
    }

    return fileBytesDigest(root, '.env');
}

function buildRegistryDigest(
    config: RepositoryConfig,
    root: string,
    installedDepsRoot: string = root,
    excludedFiles?: ReadonlySet<string>,
    excludedDirs?: ReadonlySet<string>,
    survivingTrackedDirs?: ReadonlySet<string>,
    candidateDirs?: ReadonlySet<string>,
    isMaterializedGate = false,
    nonDepDirPlan?: NonDependencyDirPlan,
    survivingTrackedFiles?: SurvivingTrackedPlan,
    candidateOid?: string,
    mountedEnvCopyPath?: string | null,
): Digest {
    const umask = currentProcessUmask();
    const rootAcl = installedDepsRoot === ''
        ? EMPTY_POSIX_ACL
        : (readPosixAclsBatch([{ path: installedDepsRoot, follow: true }]).get(installedDepsRoot) ?? EMPTY_POSIX_ACL);

    const sharedInodeLeaders = new Map<string, string>();
    const worktreeSurvivingFiles = installedDepsRoot === ''
        ? null
        : survivingTrackedFilesDigest(installedDepsRoot, survivingTrackedFiles, sharedInodeLeaders);
    const installedDependencies = installedDepsRoot === ''
        ? null
        : installedDependencyTreeDigest(installedDepsRoot, excludedFiles, excludedDirs, survivingTrackedDirs, candidateDirs, isMaterializedGate, rootAcl, umask, sharedInodeLeaders);
    const ignoredDotEnvBytes = ignoredDotEnvBytesDigest(root, candidateOid, mountedEnvCopyPath);

    return digestOfJson({
        gate: config.gate,
        requirementTests: config.requirementTests,
        audits: config.audits,
        configBytes: root === '' ? null : fileBytesDigest(root, 'ladstack.json'),
        dependencyFiles: root === ''
            ? []
            : DEPENDENCY_MANIFEST_FILES.map((file) => ({ file, bytes: fileBytesDigest(root, file) })),
        worktreeRootMode: installedDepsRoot === '' ? null : directoryMode(installedDepsRoot),
        worktreeRootGid: installedDepsRoot === '' ? null : directoryGid(installedDepsRoot),
        worktreeRootAcl: installedDepsRoot === '' ? null : rootAcl,
        worktreeTrackedDirs: installedDepsRoot === ''
            ? null
            : nonDependencyDirModesDigest(installedDepsRoot, nonDepDirPlan, isMaterializedGate, rootAcl, umask),
        worktreeSurvivingFiles,
        installedDependencies,
        ignoredDotEnvBytes,
    });
}

/**
 * Builds a complete versioned ControlVersion snapshotting the pinned list digest, ACTUAL file
 * bytes of every authority / list-level and task-level readFirst / ownerAnswers file, policy,
 * deployment, inventory, gate/config/lockfile registry (including live `ladstack.json` bytes),
 * and the exact effective gate execution environment (AU-11).
 */
export function buildControlVersion(
    run: PunchListRun,
    punchList: PunchList,
    config: RepositoryConfig,
    generationOrRoot: number | string = 1,
    maybeGeneration = 1,
    candidateOid?: string,
): ControlVersion {
    const root = typeof generationOrRoot === 'string' ? generationOrRoot : '';
    const generation = typeof generationOrRoot === 'number' ? generationOrRoot : maybeGeneration;
    const excludedDeps = root === '' ? undefined : excludedDependencySets(root, candidateOid);
    const nonDepDirPlan = root === '' ? undefined : nonDependencyTrackedDirPlan(root, candidateOid);
    const survivingTrackedFiles = root === '' ? undefined : survivingTrackedFilesPlan(root, candidateOid);

    const authority = digestOfJson({
        authority: punchList.authority.map((entry) => ({
            path: entry.path,
            governs: entry.governs,
            version: entry.version ?? null,
            bytes: root === '' ? null : fileBytesDigest(root, entry.path),
        })),
        readFirst: (punchList.readFirst ?? []).map((entry) => ({
            path: entry.path,
            role: entry.role ?? null,
            bytes: root === '' ? null : fileBytesDigest(root, entry.path),
        })),
        taskReadFirst: punchList.tasks.map((task) => ({
            id: task.id,
            readFirst: (task.readFirst ?? []).map((entry) => ({
                path: entry.path,
                role: entry.role ?? null,
                bytes: root === '' ? null : fileBytesDigest(root, entry.path),
            })),
        })),
        ownerAnswers: {
            path: config.ownerAnswers,
            bytes: root === '' ? null : fileBytesDigest(root, config.ownerAnswers),
        },
        decisions: (punchList.decisions ?? []).map((entry) => ({
            id: entry.id,
            decision: entry.decision,
            source: entry.source ?? null,
            sourceBytes: root === '' || entry.source === undefined ? null : fileBytesDigest(root, entry.source),
        })),
    });
    const policy = digestOfJson({ fix: config.risk.fix, person: config.risk.person, frozen: config.frozen });
    const deployment = digestOfJson({ deployment: config.risk.deployment, impossible: config.risk.impossible });
    const inventory = digestOfJson({ requirements: punchList.requirements ?? [], tasks: punchList.tasks.map((task) => ({ id: task.id, mode: task.mode, allowed: task.allowed })) });
    const registry = buildRegistryDigest(config, root, root, excludedDeps?.files, excludedDeps?.dirs, excludedDeps?.survivingTrackedDirs, excludedDeps?.candidateDirs, false, nonDepDirPlan, survivingTrackedFiles, candidateOid);
    const environment = digestOfJson({
        wrapper: config.wrapper,
        caps: config.caps,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        umask: currentProcessUmask(),
        egid: currentProcessEgid(),
        gateEnv: effectiveGateEnvironment(),
        playwrightBrowsersPath: resolvePlaywrightBrowsersPath(process.env),
    });

    return {
        list: run.digest,
        authority,
        policy,
        deployment,
        inventory,
        registry,
        environment,
        generation,
    };
}

/** Compares every control digest (list, authority bytes, policy, deployment, inventory, registry, environment). */
export function sameControlVersion(left: ControlVersion, right: ControlVersion): boolean {
    return left.list === right.list
        && left.authority === right.authority
        && left.policy === right.policy
        && left.deployment === right.deployment
        && left.inventory === right.inventory
        && left.registry === right.registry
        && left.environment === right.environment;
}

export interface PublicationHooks {
    beforePin?: (pub: Publication, privateBuildDir: string) => void | Promise<void>;
    /** Invoked after `C` is fetched into the destination ODB and before `refs/lad/pending/<id>` is pinned. */
    afterTransferBeforePin?: (pub: Publication) => void | Promise<void>;
    afterPin?: (pub: Publication) => void | Promise<void>;
    beforeGate?: (pub: Publication, gateCheckoutDir: string) => void | Promise<void>;
    afterGate?: (pub: Publication) => void | Promise<void>;
    beforeDecision?: (pub: Publication) => void | Promise<void>;
    afterDecision?: (pub: Publication) => void | Promise<void>;
    beforeDetach?: (pub: Publication) => void | Promise<void>;
    beforePrepare?: (pub: Publication) => void | Promise<void>;
    /** Invoked after interactive `git update-ref` returns `prepare: ok` and right before `commit` (AU-19). */
    beforeCommit?: (pub: Publication) => void | Promise<void>;
    afterCommit?: (pub: Publication) => void | Promise<void>;
    beforeStateSave?: (pub: Publication) => void | Promise<void>;
    afterStateSave?: (pub: Publication) => void | Promise<void>;
    beforeEvent?: (pub: Publication) => void | Promise<void>;
    beforeDeleteTopic?: (pub: Publication) => void | Promise<void>;
    /** Test-only hook invoked right before `git merge --no-ff` inside the private checkout. */
    beforePrivateMerge?: (privateBuildDir: string) => void;
    /** Test-only hook invoked after a merge conflict and right before `git merge --abort` (e.g. to force real nonzero abort exit). */
    beforePrivateMergeAbort?: (privateBuildDir: string) => void;
    /** Test-only hook simulating residual `MERGE_HEAD` or broken cleanup after a private merge conflict. */
    corruptPrivateMergeCleanup?: (privateBuildDir: string) => void;
    /** Optional custom gate runner (defaults to runShell over config.gate). */
    runGateCommand?: (command: string, cwd: string, config: RepositoryConfig) => Promise<{ exitCode: number; output: string; cleanupConfirmed?: boolean }>;
}

export interface PublicationIntent {
    state: RunState;
    run: PunchListRun;
    occurrence: number;
    punchList: PunchList;
    by: 'runner' | 'operator';
    deleteTopic: boolean;
    skipRest: boolean;
    /** Unresolved Critical subjects that require an explicit candidate-bound operator Accept/Fix decision. */
    unresolvedCritical: readonly CriticalSubjectCard[];
    /** Candidate-bound operator reply, if supplied for this publication attempt. */
    reply?: GroupReply | null;
    /** Whether a missing mandatory Critical proof holds publication separately from Accept/Fix decisions. */
    missingCriticalProof?: string | null;
    /** Optional explicit actor name recorded on operator decisions. */
    actor?: string;
}

export type PublicationOutcomeKind =
    | 'published'
    | 'held-decision'
    | 'held-policy'
    | 'repair-requested'
    | 'conflict'
    | 'gate-failed'
    | 'rejected'
    | 'recovery'
    | 'external';

export interface PublicationResult {
    outcome: PublicationOutcomeKind;
    publication: Publication | null;
    message: string | null;
    quarantinedPath?: string;
    /** Set when `outcome === 'repair-requested'`: the deduplicated subjects chosen for Fix. */
    fixSubjects?: readonly CriticalSubjectCard[];
    /** Receipt when an operator GroupReply was accepted or replayed idempotently. */
    replyReceipt?: GroupReplyReceipt;
    /** HTTP-style conflict flag when a GroupReply had a stale revision, wrong group, or conflicting payload. */
    conflict?: boolean;
}

export interface ReconcileResult {
    reconciled: boolean;
    actions: string[];
    recoveryHold: string | null;
}

function ensureLeaseValid(lease: RepositoryLease, root: string): void {
    if (!lease.active) {
        throw new Error('publication requires an active repository lease');
    }

    const expected = canonicalGitCommonDir(root);

    if (lease.commonDir !== expected) {
        throw new Error(`repository lease commonDir (${lease.commonDir}) does not match ${expected}`);
    }
}

function runGitPrivate(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
    const result = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
        cwd,
        env: cleanGitEnv(),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });

    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function gitConfigValue(root: string, key: string, fallback: string): string {
    const res = spawnSync('git', ['config', '--get', key], { cwd: root, env: cleanGitEnv(), encoding: 'utf8' });
    const value = res.status === 0 ? res.stdout.trim() : '';

    return value === '' ? fallback : value;
}

/** Restores user write bits recursively so read-only candidate trees can be safely removed. */
function makeTreeWritable(dir: string): void {
    if (!existsSync(dir)) return;

    try {
        const st = lstatSync(dir);

        if (st.isSymbolicLink()) return;
        if (st.isDirectory()) {
            chmodSync(dir, st.mode | 0o700);

            for (const entry of readdirSync(dir)) {
                makeTreeWritable(join(dir, entry));
            }
        } else if (st.isFile()) {
            chmodSync(dir, st.mode | 0o600);
        }
    } catch {
        // Best-effort permission restoration before cleanup.
    }
}

function removePrivateDir(dir: string): void {
    if (!existsSync(dir)) return;

    makeTreeWritable(dir);
    rmSync(dir, { recursive: true, force: true });
}

/** Sweeps an owned private publication directory while leaving `quarantine/` untouched. */
function sweepPublicationDir(storeDir: string, pubId: string): void {
    removePrivateDir(join(storeDir, 'publications', pubId));
}

/** Quarantines a private checkout whose cleanup/abort failed so forensic state is preserved safely. */
function quarantinePrivateDir(storeDir: string, pubId: string, dir: string): string {
    const quarantineRoot = join(storeDir, 'quarantine');

    mkdirSync(quarantineRoot, { recursive: true });

    const dest = join(quarantineRoot, `${pubId}-${Date.now()}`);

    try {
        renameSync(dir, dest);

        return dest;
    } catch {
        return dir;
    }
}

/** Path of the private locked worktree that holds destination `baseRef` across the install barrier (AU-19). */
function installWorktreeDirFor(storeDir: string, pubId: string): string {
    return join(storeDir, 'publications', pubId, 'install-wt');
}

/** Releases any private locked install worktree belonging to `pubId` before reattachment or cleanup (AU-19). */
function releaseInstallWorktree(git: Git, storeDir: string, pubId: string): void {
    const wtDir = installWorktreeDirFor(storeDir, pubId);
    const resolvedWt = realOrResolved(wtDir);
    const registered = git.worktrees().some((wt) => realOrResolved(wt.path) === resolvedWt);

    if (registered || existsSync(wtDir)) {
        git.removeLockedWorktree(wtDir);
        removePrivateDir(wtDir);
    }
}

/**
 * Finds another worktree (foreign checkout) that currently has `ref` checked out.
 * Returns its path, or null when only the allowed checkout (or no worktree) holds `ref`.
 */
function foreignCheckoutOf(git: Git, allowedRoot: string, fullRef: string): string | null {
    const own = realOrResolved(allowedRoot);

    for (const wt of git.worktrees()) {
        if (wt.branch === fullRef && realOrResolved(wt.path) !== own) {
            return wt.path;
        }
    }

    return null;
}

/** Lists every worktree currently checked out on `fullRef`. */
function worktreesOnBranch(git: Git, fullRef: string): string[] {
    return git.worktrees().filter((wt) => wt.branch === fullRef).map((wt) => realOrResolved(wt.path));
}

/** Returns true if ANY worktree (including root) currently has `fullRef` checked out. */
function anyCheckoutOf(git: Git, fullRef: string): string | null {
    return git.worktrees().find((wt) => wt.branch === fullRef)?.path ?? null;
}

/** Marks final skip state on tasks WITHOUT emitting events yet (state is persisted first). */
function markFinalSkips(run: PunchListRun, skipKeys: readonly TaskKey[], tip: Oid): void {
    if (skipKeys.length === 0) return;

    const ids = new Set(skipKeys.map((key) => key[2]));

    for (const task of run.tasks) {
        if (!ids.has(task.id) || task.status === 'done') continue;

        task.status = 'done';
        task.attempt = 0;
        task.startCommit = tip;
        task.endCommit = tip;
        task.skipped = 'skipped by the operator, who merged the branch before this task ran';
    }
}

/** Builds deterministic-eventId skip event records for durable queueing before state persistence (AU-47). */
function buildFinalSkipEvents(run: PunchListRun, pubId: string, skipKeys: readonly TaskKey[]): Record<string, unknown>[] {
    if (skipKeys.length === 0) return [];

    const ids = new Set(skipKeys.map((key) => key[2]));
    const records: Record<string, unknown>[] = [];

    for (const task of run.tasks) {
        if (!ids.has(task.id) || task.skipped === undefined) continue;

        records.push({
            eventId: `pub:${pubId}:skip:${run.occurrence ?? 0}:${task.id}`,
            type: 'task.skipped',
            occurrence: run.occurrence ?? 0,
            punchList: run.id,
            task: task.id,
            reason: task.skipped,
        });
    }

    return records;
}

function buildMergedEvent(run: PunchListRun, pub: Publication): Record<string, unknown> {
    return {
        eventId: `pub:${pub.id}:merged`,
        type: 'punchList.merged',
        occurrence: pub.occurrence,
        punchList: run.id,
        into: pub.baseRef.replace(/^refs\/heads\//, ''),
        commit: pub.C,
        by: pub.by ?? 'runner',
    };
}

/**
 * Returns true if switching `root` from `currentHead` onto `targetBranch` would overwrite any
 * local untracked/ignored file or directory (including an intervening edit written while detached)
 * at a path newly tracked in `targetBranch` whose bytes or type differ from `targetBranch`.
 */
function hasLocalOverwriteRiskOnSwitch(git: Git, root: string, currentHead: Oid, targetBranch: string): boolean {
    const currentTracked = new Set(git.filesAt(currentHead));
    const targetFiles = git.filesAt(targetBranch);
    const gitEnv = cleanGitEnv();

    for (const relPath of targetFiles) {
        if (currentTracked.has(relPath)) continue;

        let slash = relPath.indexOf('/');

        while (slash !== -1) {
            const ancestor = relPath.slice(0, slash);

            try {
                if (!lstatSync(join(root, ancestor)).isDirectory()) {
                    return true;
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                    return true;
                }
            }

            slash = relPath.indexOf('/', slash + 1);
        }

        const absPath = join(root, relPath);
        let st;

        try {
            st = lstatSync(absPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;

            return true;
        }

        const ls = spawnSync('git', ['ls-tree', '-z', targetBranch, '--', relPath], {
            cwd: root,
            env: gitEnv,
            encoding: 'utf8',
        });

        if (ls.status !== 0 || ls.stdout === '') return true;

        const mode = ls.stdout.split(' ', 1)[0];
        const blob = spawnSync('git', ['cat-file', 'blob', `${targetBranch}:${relPath}`], {
            cwd: root,
            env: gitEnv,
            encoding: 'buffer',
            maxBuffer: 64 * 1024 * 1024,
        });

        if (blob.status !== 0 || !Buffer.isBuffer(blob.stdout)) return true;

        if (mode === '120000') {
            try {
                if (!st.isSymbolicLink() || !Buffer.from(readlinkSync(absPath), 'utf8').equals(blob.stdout)) {
                    return true;
                }
            } catch {
                return true;
            }
        } else if (mode === '100644' || mode === '100755') {
            try {
                const localExec = (st.mode & 0o111) !== 0;
                const targetExec = mode === '100755';

                if (!st.isFile() || localExec !== targetExec || !readFileSync(absPath).equals(blob.stdout)) {
                    return true;
                }
            } catch {
                return true;
            }
        } else {
            return true;
        }
    }

    return false;
}

function tryReattachDelegatedCheckout(git: Git, root: string, pub: Publication): void {
    if (pub.cleanupDone === true) return;

    const checkout = pub.checkout;

    if (checkout === null) return;
    if (realOrResolved(root) !== checkout.path) return;
    if (realOrResolved(git.gitDir()) !== realOrResolved(checkout.gitDir)) return;
    if (git.dirtyPaths().length > 0) return;
    if (git.inProgressOperation() !== null) return;

    const currentBranch = git.currentBranch();
    const currentHead = git.head();
    const branchName = pub.baseRef.replace(/^refs\/heads\//, '');
    const topicName = pub.topicRef.replace(/^refs\/heads\//, '');

    // Reattach ONLY when the recorded delegated checkout is still in its exact expected state AND
    // switching onto `branchName` will not overwrite any pre-existing or intervening local file
    // (such as an ignored dependency file whose bytes differ from a newly-tracked path in C).
    const matchesDetachedBase = checkout.originalRef === pub.baseRef && currentBranch === '' && currentHead === pub.B;
    const matchesTopic = checkout.originalRef === pub.topicRef && currentBranch === topicName && currentHead === pub.H;

    if (matchesDetachedBase || matchesTopic) {
        if (hasLocalOverwriteRiskOnSwitch(git, root, currentHead, branchName)) {
            return;
        }

        try {
            git.switchTo(branchName);
        } catch {
            // Never force away intervening edits or conflicting checkout state.
        }
    }
}

function trySafeDeleteTopic(git: Git, pub: Publication, context: RunContext): void {
    if (!pub.deleteTopic) return;

    const currentTopic = git.resolveExactRef(pub.topicRef);
    const currentBase = git.resolveExactRef(pub.baseRef);

    if (currentTopic === null || currentBase === null) return;
    if (currentTopic !== pub.H) return;
    if (anyCheckoutOf(git, pub.topicRef) !== null) return;
    if (!git.isAncestor(pub.H, currentBase)) return;

    const tx = git.updateRefsTransaction([
        `verify ${pub.baseRef} ${currentBase}`,
        `delete ${pub.topicRef} ${pub.H}`,
    ]);

    if (tx.ok) {
        context.print(`  · deleted the merged branch ${pub.topicRef.replace(/^refs\/heads\//, '')}`);
    }
}

function enterRecoveryHold(
    state: RunState,
    run: PunchListRun,
    pub: Publication,
    context: RunContext,
    reason: string,
): string {
    pub.phase = 'recovery';
    pub.reason = reason;
    run.status = 'held';
    state.status = 'held';
    state.reason = reason;
    state.revision = (state.revision ?? 0) + 1;
    queuePendingEvents(state, [{
        eventId: `pub:${pub.id}:recovery:${sha256Hex(reason).slice(0, 12)}`,
        type: 'publication.recovery',
        occurrence: pub.occurrence,
        punchList: run.id,
        reason,
    }]);
    context.store.save(state);
    flushPendingEvents(context.store, state);
    context.git.deleteInternalRef(pendingRefFor(pub.id));
    sweepPublicationDir(context.store.directory, pub.id);

    return reason;
}

/**
 * Unified receipt-and-ancestry finalizer shared across BOTH pre-save (`installing`) and post-save
 * (`published` with `cleanupDone !== true`) recovery boundaries. Records any external descendant
 * advancement past `receipt === pub.C`, preserves `pub.C`, queues durable event intents with state,
 * flushes idempotent events, and executes safe one-time checkout reattachment and requested topic deletion (AU-47, AU-55).
 */
function finalizeReceiptSync(
    context: RunContext,
    state: RunState,
    run: PunchListRun,
    pub: Publication,
    receipt: Oid,
    currentBase: Oid,
): string {
    const { git, store, root } = context;
    const alreadySaved = pub.phase === 'published' && run.status === 'merged';
    const advanced = currentBase !== receipt;

    if (!alreadySaved) {
        markFinalSkips(run, pub.skip, pub.H);
        run.status = 'merged';
        run.pendingCritical = null;
        pub.phase = 'published';
        pub.reason = null;

        if (pub.after === 'pause' && pub.by !== 'operator') {
            run.pausePending = true;
            state.status = 'paused';
            state.reason = `paused after ${run.id}. Commit any manual changes on ${run.base}, then run lad resume.`;
        }
    }

    if (advanced) {
        if (run.externalIntegration?.commit !== currentBase) {
            run.externalIntegration = { commit: currentBase, detectedAt: new Date().toISOString() };
        }

        pub.reason = `base advanced externally from ${receipt.slice(0, 8)} to ${currentBase.slice(0, 8)} after publication`;
    }

    queuePendingEvents(state, [...buildFinalSkipEvents(run, pub.id, pub.skip), buildMergedEvent(run, pub)]);

    if (!alreadySaved || advanced) {
        state.revision = (state.revision ?? 0) + 1;
        store.save(state);
    }

    releaseInstallWorktree(git, store.directory, pub.id);
    flushPendingEvents(store, state);
    tryReattachDelegatedCheckout(git, root, pub);
    trySafeDeleteTopic(git, pub, context);
    git.deleteInternalRef(pendingRefFor(pub.id));
    sweepPublicationDir(store.directory, pub.id);
    pub.cleanupDone = true;
    store.save(state);

    return advanced
        ? `attributed external advancement past receipt ${receipt.slice(0, 8)} to ${currentBase.slice(0, 8)}`
        : alreadySaved
            ? `completed one-time cleanup for published ${pub.id}`
            : `finalized installed publication ${pub.id} at ${receipt.slice(0, 8)}`;
}

async function finalizeReceiptAsync(
    context: RunContext,
    state: RunState,
    run: PunchListRun,
    pub: Publication,
    receipt: Oid,
    currentBase: Oid,
    hooks: PublicationHooks,
): Promise<string> {
    const { git, store, root } = context;
    const alreadySaved = pub.phase === 'published' && run.status === 'merged';
    const advanced = currentBase !== receipt;

    if (!alreadySaved) {
        await hooks.beforeStateSave?.(pub);
        markFinalSkips(run, pub.skip, pub.H);
        run.status = 'merged';
        run.pendingCritical = null;
        pub.phase = 'published';
        pub.reason = null;

        if (pub.after === 'pause' && pub.by !== 'operator') {
            run.pausePending = true;
            state.status = 'paused';
            state.reason = `paused after ${run.id}. Commit any manual changes on ${run.base}, then run lad resume.`;
        }
    }

    if (advanced) {
        if (run.externalIntegration?.commit !== currentBase) {
            run.externalIntegration = { commit: currentBase, detectedAt: new Date().toISOString() };
        }

        pub.reason = `base advanced externally from ${receipt.slice(0, 8)} to ${currentBase.slice(0, 8)} after publication`;
    }

    queuePendingEvents(state, [...buildFinalSkipEvents(run, pub.id, pub.skip), buildMergedEvent(run, pub)]);

    if (!alreadySaved || advanced) {
        state.revision = (state.revision ?? 0) + 1;
        store.save(state);

        if (!alreadySaved) {
            await hooks.afterStateSave?.(pub);
        }
    }

    await hooks.beforeEvent?.(pub);
    releaseInstallWorktree(git, store.directory, pub.id);
    flushPendingEvents(store, state);
    tryReattachDelegatedCheckout(git, root, pub);
    await hooks.beforeDeleteTopic?.(pub);
    trySafeDeleteTopic(git, pub, context);
    git.deleteInternalRef(pendingRefFor(pub.id));
    sweepPublicationDir(store.directory, pub.id);
    pub.cleanupDone = true;
    store.save(state);

    return advanced
        ? `attributed external advancement past receipt ${receipt.slice(0, 8)} to ${currentBase.slice(0, 8)}`
        : alreadySaved
            ? `completed one-time cleanup for published ${pub.id}`
            : `finalized installed publication ${pub.id} at ${receipt.slice(0, 8)}`;
}

/**
 * Synchronous receipt-first crash recovery for non-async callers (such as `extendFromFile`).
 * Inspects `refs/lad/receipts/<id>` BEFORE interpreting `base == B` and BEFORE finalizing cleanup.
 */
export function reconcileSync(
    lease: RepositoryLease,
    context: RunContext,
    state: RunState,
    onlyIndex?: number,
): ReconcileResult {
    ensureLeaseValid(lease, context.root);

    const { git, store, root } = context;
    const actions: string[] = [];
    let recoveryHold: string | null = null;

    // AU-19: Reclaim any dead-PID LAD-owned worktree index locks stranded by a prior SIGKILLed publisher
    // BEFORE reattaching checkouts or retrying publication (never touches real Git index.lock files).
    if (onlyIndex === undefined && git.reclaimStaleLadWorktreeLocks() > 0) {
        actions.push('reclaimed stale LAD worktree index locks from interrupted publisher');
    }

    if (onlyIndex === undefined && flushPendingEvents(store, state) > 0) {
        actions.push('flushed pending event intents');
    }

    for (let index = 0; index < state.punchLists.length; index += 1) {
        if (onlyIndex !== undefined && index !== onlyIndex) continue;

        const run = state.punchLists[index]!;
        const pub = run.publication ?? null;

        if (pub === null) continue;
        if (pub.phase === 'published' && run.status === 'merged' && pub.cleanupDone === true) {
            continue;
        }

        if (pub.phase === 'decision' || pub.phase === 'repair' || pub.phase === 'external' || pub.phase === 'no-change') {
            continue;
        }

        const receipt = git.resolveExactRef(receiptRefFor(pub.id));
        const currentBase = git.resolveExactRef(pub.baseRef);

        // Preserve resumable `authorized` publication while refs are still at (B, H) so an interrupted
        // Accept replay can finish installation instead of losing its recorded decision (AU-50).
        if (pub.phase === 'authorized' && receipt === null && currentBase === pub.B && git.resolveExactRef(pub.topicRef) === pub.H) {
            continue;
        }

        if (pub.phase === 'published' && run.status === 'merged') {
            // Interrupted after saving published state and before finishing cleanup: verify receipt & destination first!
            if (receipt === null || pub.C === null || receipt !== pub.C) {
                recoveryHold = enterRecoveryHold(
                    state,
                    run,
                    pub,
                    context,
                    `published state for ${pub.id} has missing or mismatched receipt (${receipt?.slice(0, 8) ?? 'missing'} vs ${pub.C?.slice(0, 8) ?? 'missing'}); holding for recovery`,
                );
                actions.push(`held publication ${pub.id} after receipt mismatch during post-save cleanup`);
                continue;
            }

            if (currentBase === null || !git.isAncestor(receipt, currentBase)) {
                recoveryHold = enterRecoveryHold(
                    state,
                    run,
                    pub,
                    context,
                    `${pub.baseRef} is at ${currentBase?.slice(0, 8) ?? 'missing'}, which does not contain receipt ${receipt.slice(0, 8)}; an external rewind or divergence occurred after publication save`,
                );
                actions.push(`held publication ${pub.id} after post-save external rewind/divergence`);
                continue;
            }

            actions.push(finalizeReceiptSync(context, state, run, pub, receipt, currentBase));
            continue;
        }

        if (receipt !== null) {
            if (pub.C === null || receipt !== pub.C) {
                recoveryHold = enterRecoveryHold(
                    state,
                    run,
                    pub,
                    context,
                    `receipt ${receiptRefFor(pub.id)} points to ${receipt.slice(0, 8)}, which does not match expected candidate ${pub.C?.slice(0, 8) ?? 'missing'}`,
                );
                actions.push(`held publication ${pub.id} on mismatched receipt`);
                continue;
            }

            if (run.digest !== pub.controls.list) {
                recoveryHold = enterRecoveryHold(
                    state,
                    run,
                    pub,
                    context,
                    `punch list ${run.id} digest changed after publication ${pub.id} installed ${receipt.slice(0, 8)}; holding instead of marking unrun tasks merged`,
                );
                actions.push(`held publication ${pub.id} because list digest diverged from installed controls`);
                continue;
            }

            if (currentBase !== null && git.isAncestor(receipt, currentBase)) {
                actions.push(finalizeReceiptSync(context, state, run, pub, receipt, currentBase));
                continue;
            }

            recoveryHold = enterRecoveryHold(
                state,
                run,
                pub,
                context,
                `${pub.baseRef} is at ${currentBase?.slice(0, 8) ?? 'missing'}, which does not contain receipt ${receipt.slice(0, 8)}; an external rewind or divergence occurred, so the runner will not reinstall ${pub.C.slice(0, 8)}`,
            );
            actions.push(`held publication ${pub.id} after external rewind/divergence`);
            continue;
        }

        // No installation receipt exists.
        if (pub.C !== null && currentBase !== null && git.isAncestor(pub.C, currentBase)) {
            // AU-9 / Row 5: Never classify a receiptless external integration as merged while ANY task
            // remains unfinished, the punch list drifted/cannot be verified, mandatory Critical proof is
            // missing, or any Critical finding remains unresolved!
            const unfinishedTasks = run.tasks.filter((task) => task.status !== 'done');

            if (unfinishedTasks.length > 0) {
                recoveryHold = enterRecoveryHold(
                    state,
                    run,
                    pub,
                    context,
                    `${run.id} cannot be classified externally merged at ${pub.C.slice(0, 8)} without a receipt while tasks remain unfinished (${unfinishedTasks.map((task) => `${task.id}: ${task.status}`).join(', ')})`,
                );
                actions.push(`held receiptless external integration of ${pub.C.slice(0, 8)} because tasks remain unfinished`);
                continue;
            }

            let heldList: PunchList | null = readDigestMatchedPunchList(run, store.directory);

            if (heldList === null) {
                try {
                    heldList = loadPunchList(run);
                } catch (error) {
                    recoveryHold = enterRecoveryHold(
                        state,
                        run,
                        pub,
                        context,
                        `${run.file} could not be verified against digest ${run.digest.slice(0, 12)} while recovering receiptless external integration of ${pub.C.slice(0, 8)}: ${(error as Error).message}`,
                    );
                    actions.push(`held receiptless external integration of ${pub.C.slice(0, 8)} because punch list could not be verified`);
                    continue;
                }
            }

            // AU-9: NEVER guard live punch-list drift verification with `existsSync(run.file)`, which
            // silently returns false on EACCES/ENOTDIR/ELOOP when a parent directory is inaccessible!
            // Treat ONLY genuine `ENOENT` as absent; every other stat/read error fails closed into recoveryHold!
            if (typeof run.file === 'string' && run.file !== '') {
                let liveFileProblem: string | null = null;

                try {
                    const st = lstatSync(run.file);

                    if (!st.isFile()) {
                        liveFileProblem = `${run.file} is no longer a regular file before receiptless external integration of ${pub.C.slice(0, 8)}; holding for review`;
                    } else if (sha256Hex(readFileSync(run.file)) !== run.digest) {
                        liveFileProblem = `${run.file} drifted from pinned digest ${run.digest.slice(0, 12)} before receiptless external integration of ${pub.C.slice(0, 8)}; holding for review`;
                    }
                } catch (error) {
                    const code = (error as NodeJS.ErrnoException).code;

                    if (code !== 'ENOENT') {
                        liveFileProblem = `${run.file} could not be accessed (${(error as Error).message}) before receiptless external integration of ${pub.C.slice(0, 8)}; holding for review`;
                    }
                }

                if (liveFileProblem !== null) {
                    recoveryHold = enterRecoveryHold(state, run, pub, context, liveFileProblem);
                    actions.push(`held receiptless external integration of ${pub.C.slice(0, 8)} because live punch list failed verification`);
                    continue;
                }
            }

            const proofHold = missingCriticalProofReason(heldList, run);

            if (proofHold !== null) {
                recoveryHold = enterRecoveryHold(state, run, pub, context, proofHold);
                actions.push(`held receiptless external integration of ${pub.C.slice(0, 8)} because mandatory Critical proof is missing`);
                continue;
            }

            const openCrit = unresolvedCriticalSubjects(state, run.occurrence ?? index, heldList, run);

            if (openCrit.length > 0) {
                recoveryHold = enterRecoveryHold(
                    state,
                    run,
                    pub,
                    context,
                    `${run.id} cannot be classified externally merged at ${pub.C.slice(0, 8)} without a receipt while ${openCrit.length} critical ${openCrit.length === 1 ? 'finding remains' : 'findings remain'} unresolved (${openCrit.map((c) => c.findingId).join(', ')})`,
                );
                actions.push(`held receiptless external integration of ${pub.C.slice(0, 8)} because Critical findings remain unresolved`);
                continue;
            }

            pub.phase = 'external';
            pub.cleanupDone = true;
            pub.reason = `${pub.C.slice(0, 8)} reached ${pub.baseRef} without a LAD installation receipt`;
            run.status = 'merged';
            run.pendingCritical = null;
            run.externalIntegration = { commit: currentBase, detectedAt: new Date().toISOString() };
            state.revision = (state.revision ?? 0) + 1;
            store.save(state);
            git.deleteInternalRef(pendingRefFor(pub.id));
            sweepPublicationDir(store.directory, pub.id);
            actions.push(`classified external integration of ${pub.C.slice(0, 8)} without receipt`);
            continue;
        }

        if (currentBase === pub.B) {
            releaseInstallWorktree(git, store.directory, pub.id);
            tryReattachDelegatedCheckout(git, root, pub);
            git.deleteInternalRef(pendingRefFor(pub.id));
            sweepPublicationDir(store.directory, pub.id);
            run.publication = null;
            state.revision = (state.revision ?? 0) + 1;
            store.save(state);
            actions.push(`cleaned interrupted pre-install publication ${pub.id}; base still at ${pub.B.slice(0, 8)}`);
            continue;
        }

        recoveryHold = enterRecoveryHold(
            state,
            run,
            pub,
            context,
            `${pub.baseRef} moved from ${pub.B.slice(0, 8)} to ${currentBase?.slice(0, 8) ?? 'missing'} before publication ${pub.id} completed`,
        );
        actions.push(`held publication ${pub.id} after external base movement`);
    }

    return { reconciled: actions.length > 0, actions, recoveryHold };
}

/**
 * Cleans up temporary publication artifacts (pending ref, install worktree, staging directory, and
 * delegated checkout reattachment) for an unfinished publication being abandoned before
 * installation. Never touches already-published or externally integrated publications.
 */
export function cleanupUnpublishedArtifacts(git: Git, root: string, storeDirectory: string, pub: Publication): void {
    if (pub.phase === 'published' || pub.phase === 'external') return;

    releaseInstallWorktree(git, storeDirectory, pub.id);
    tryReattachDelegatedCheckout(git, root, pub);
    git.deleteInternalRef(pendingRefFor(pub.id));
    sweepPublicationDir(storeDirectory, pub.id);
}

/**
 * Receipt-first crash recovery (async variant supporting boundary hooks for fault injection).
 * Always inspects `refs/lad/receipts/<id>` BEFORE interpreting `base == B` or finalizing cleanup.
 */
export async function reconcile(
    lease: RepositoryLease,
    context: RunContext,
    state: RunState,
    hooks: PublicationHooks = {},
): Promise<ReconcileResult> {
    if (Object.keys(hooks).length === 0) {
        return reconcileSync(lease, context, state);
    }

    ensureLeaseValid(lease, context.root);

    const { git, store, root } = context;
    const actions: string[] = [];
    let recoveryHold: string | null = null;

    // AU-19: Reclaim any dead-PID LAD-owned worktree index locks stranded by a prior SIGKILLed publisher
    // BEFORE reattaching checkouts or retrying publication (never touches real Git index.lock files).
    if (git.reclaimStaleLadWorktreeLocks() > 0) {
        actions.push('reclaimed stale LAD worktree index locks from interrupted publisher');
    }

    for (let index = 0; index < state.punchLists.length; index += 1) {
        const run = state.punchLists[index]!;
        const pub = run.publication ?? null;

        if (pub === null) continue;
        if (pub.phase === 'published' && run.status === 'merged' && pub.cleanupDone === true) {
            continue;
        }

        if (pub.phase === 'decision' || pub.phase === 'repair' || pub.phase === 'external' || pub.phase === 'no-change') {
            continue;
        }

        const receipt = git.resolveExactRef(receiptRefFor(pub.id));
        const currentBase = git.resolveExactRef(pub.baseRef);

        // Preserve resumable `authorized` publication while refs are still at (B, H) so an interrupted
        // Accept replay can finish installation instead of losing its recorded decision (AU-50).
        if (pub.phase === 'authorized' && receipt === null && currentBase === pub.B && git.resolveExactRef(pub.topicRef) === pub.H) {
            continue;
        }

        if (pub.phase === 'published' && run.status === 'merged') {
            if (receipt === null || pub.C === null || receipt !== pub.C || currentBase === null || !git.isAncestor(receipt, currentBase)) {
                recoveryHold = enterRecoveryHold(
                    state,
                    run,
                    pub,
                    context,
                    `${pub.baseRef} is at ${currentBase?.slice(0, 8) ?? 'missing'}, which does not match receipt ${receipt?.slice(0, 8) ?? 'missing'} for ${pub.C?.slice(0, 8) ?? 'missing'}; holding for recovery`,
                );
                actions.push(`held publication ${pub.id} after post-save rewind or receipt mismatch`);
                continue;
            }

            actions.push(await finalizeReceiptAsync(context, state, run, pub, receipt, currentBase, hooks));
            continue;
        }

        if (receipt !== null && pub.C !== null && receipt === pub.C && run.digest === pub.controls.list && currentBase !== null && git.isAncestor(receipt, currentBase)) {
            actions.push(await finalizeReceiptAsync(context, state, run, pub, receipt, currentBase, hooks));
            continue;
        }

        // Delegate all other branches to the identical synchronous receipt-first logic on the FULL state (AU-60).
        const single = reconcileSync(lease, context, state, index);

        actions.push(...single.actions);

        if (single.recoveryHold !== null) {
            recoveryHold = single.recoveryHold;
        }
    }

    if (flushPendingEvents(store, state) > 0) {
        actions.push('flushed pending event intents');
    }

    return { reconciled: actions.length > 0, actions, recoveryHold };
}

function isValidSubjectTuple(value: unknown): value is GroupDecision['subject'] {
    if (!Array.isArray(value) || value.length !== 3) return false;

    const [origin, kind, id] = value;

    if (!Array.isArray(origin) || origin.length !== 4) return false;

    const [runId, occ, taskId, attempt] = origin;

    return typeof runId === 'string' && runId !== ''
        && typeof occ === 'number' && Number.isInteger(occ) && occ >= 0
        && typeof taskId === 'string' && taskId !== ''
        && typeof attempt === 'number' && Number.isInteger(attempt) && attempt >= 0
        && (kind === 'finding' || kind === 'obligation')
        && typeof id === 'string' && id !== '';
}

/** Defensively validates the untrusted JSON shape of a GroupReply before dereferencing any field (AU-45). */
export function validateGroupReplyShape(value: unknown): { ok: true; reply: GroupReply } | { ok: false; message: string } {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, message: 'disposition payload must be a JSON object' };
    }

    const raw = value as Record<string, unknown>;

    if (typeof raw['requestId'] !== 'string' || raw['requestId'].trim() === '') {
        return { ok: false, message: 'disposition requires a non-empty string requestId' };
    }

    if (typeof raw['run'] !== 'string' || raw['run'].trim() === '') {
        return { ok: false, message: 'disposition requires a non-empty string run' };
    }

    if (typeof raw['occurrence'] !== 'number' || !Number.isInteger(raw['occurrence']) || raw['occurrence'] < 0) {
        return { ok: false, message: 'disposition requires a non-negative integer occurrence' };
    }

    if (typeof raw['revision'] !== 'number' || !Number.isInteger(raw['revision']) || raw['revision'] < 0) {
        return { ok: false, message: 'disposition requires a non-negative integer revision' };
    }

    if (typeof raw['group'] !== 'string' || raw['group'].trim() === '') {
        return { ok: false, message: 'disposition requires a non-empty string group digest' };
    }

    if (!Array.isArray(raw['decisions'])) {
        return { ok: false, message: 'disposition requires a decisions array' };
    }

    const decisions: GroupDecision[] = [];

    for (let idx = 0; idx < raw['decisions'].length; idx += 1) {
        const entry = raw['decisions'][idx];

        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
            return { ok: false, message: `decisions[${idx}] must be an object` };
        }

        const dec = entry as Record<string, unknown>;

        if (!isValidSubjectTuple(dec['subject'])) {
            return { ok: false, message: `decisions[${idx}].subject must be a valid [AttemptKey, kind, id] tuple` };
        }

        if (dec['choice'] !== 'Accept' && dec['choice'] !== 'Fix') {
            return { ok: false, message: `decisions[${idx}].choice must be "Accept" or "Fix"` };
        }

        if (dec['reason'] !== undefined && typeof dec['reason'] !== 'string') {
            return { ok: false, message: `decisions[${idx}].reason must be a string when provided` };
        }

        decisions.push({ subject: dec['subject'], choice: dec['choice'], reason: typeof dec['reason'] === 'string' ? dec['reason'] : '' });
    }

    return {
        ok: true,
        reply: {
            requestId: raw['requestId'].trim(),
            run: raw['run'],
            occurrence: raw['occurrence'],
            revision: raw['revision'],
            group: raw['group'],
            decisions,
        },
    };
}

/** Deterministic digest of the normalized GroupReply payload for idempotent requestId matching. */
export function canonicalReplyDigest(reply: GroupReply): Digest {
    return digestOfJson({
        run: reply.run,
        occurrence: reply.occurrence,
        revision: reply.revision,
        group: reply.group,
        decisions: [...reply.decisions].map((entry) => ({
            subject: subjectKeyString(entry.subject),
            choice: entry.choice,
            reason: (entry.reason ?? '').trim(),
        })).sort((a, b) => a.subject.localeCompare(b.subject)),
    });
}

function chooseIndependentProfile(excludedVendors: Set<string>, config: RepositoryConfig): string {
    const candidate = allProfiles().find((profile) => !excludedVendors.has(profile.vendor) && unrunnableReason(profile) === null);

    if (candidate !== undefined) return candidate.id;

    const fallbackAny = allProfiles().find((profile) => !excludedVendors.has(profile.vendor));

    return fallbackAny?.id ?? config.defaultProfile;
}

function createRepairTaskRun(
    id: string,
    profileId: string,
    config: RepositoryConfig,
    extra: Partial<TaskRun>,
): TaskRun {
    const settings = resolveSettings([{ profile: profileId }, config.settings, { profile: config.defaultProfile }]);

    return {
        id,
        ...settings,
        status: 'pending',
        sessionId: null,
        startCommit: null,
        endCommit: null,
        rounds: 0,
        turns: 0,
        result: null,
        questions: [],
        runnerQuestion: false,
        nextMessage: null,
        failures: [],
        approvedPackages: [],
        pendingApproval: [],
        reverify: false,
        ...extra,
    };
}

/** Records operator choices from a validated GroupReply so subsequent candidates can display and pre-fill prior Accept decisions without weakening candidate binding. */
function recordPriorCriticalDecisions(run: PunchListRun, candidate: Oid, receipt: GroupReplyReceipt): void {
    const next: Record<string, PriorCriticalDecision> = { ...(run.priorCriticalDecisions ?? {}) };

    for (const decision of receipt.decisions) {
        next[decision.subjectKey] = {
            choice: decision.choice,
            reason: decision.reason,
            candidate,
            at: receipt.at,
            actor: receipt.actor,
        };
    }

    run.priorCriticalDecisions = next;
}

/** Attaches each subject's most recent prior operator decision (if any) onto its card for the decision UI. */
function attachPriorCriticalDecisions(subjects: readonly CriticalSubjectCard[], run: PunchListRun): CriticalSubjectCard[] {
    const prior = run.priorCriticalDecisions;

    if (prior === undefined) {
        return [...subjects];
    }

    return subjects.map((subject) => {
        const previous = prior[subject.subjectKey];

        return previous === undefined ? subject : { ...subject, priorDecision: previous };
    });
}

/**
 * Validates and applies a candidate-bound operator GroupReply to a pending Critical decision group.
 * Enforces defensive shape validation, idempotent replay on identical requestId, 409 conflict on
 * revision/group/payload mismatch, complete explicit Accept/Fix selection with persisted reasons,
 * and controller-recorded actor and timestamp (AU-45).
 */
export function evaluateGroupReply(
    pub: Publication,
    pending: PendingCriticalGroup,
    rawReply: GroupReply,
    actor = 'operator',
): { ok: true; receipt: GroupReplyReceipt; replayed: boolean; fixSubjects: CriticalSubjectCard[] } | { ok: false; conflict: boolean; message: string } {
    const validated = validateGroupReplyShape(rawReply);

    if (!validated.ok) {
        return { ok: false, conflict: false, message: validated.message };
    }

    const reply = validated.reply;
    const replyDigest = canonicalReplyDigest(reply);
    const existing = pub.replies?.[reply.requestId];

    if (existing !== undefined) {
        if (existing.replyDigest === replyDigest) {
            const fixedSet = new Set(existing.fixed);
            const noteByKey = new Map(
                existing.decisions
                    .filter((d) => d.choice === 'Fix' && d.reason.trim() !== '')
                    .map((d) => [d.subjectKey, d.reason.trim()]),
            );

            return {
                ok: true,
                receipt: existing,
                replayed: true,
                fixSubjects: pending.subjects
                    .filter((subject) => fixedSet.has(subject.subjectKey))
                    .map((subject) => {
                        const note = noteByKey.get(subject.subjectKey);

                        return note === undefined ? subject : { ...subject, operatorNote: note };
                    }),
            };
        }

        return { ok: false, conflict: true, message: `requestId "${reply.requestId}" was already used for a different disposition submission` };
    }

    if (reply.run !== pending.run || reply.occurrence !== pending.occurrence) {
        return { ok: false, conflict: true, message: `disposition targets run ${reply.run}#${reply.occurrence}, but the pending decision is for ${pending.run}#${pending.occurrence}` };
    }

    if (reply.revision !== pending.revision) {
        return { ok: false, conflict: true, message: `stale revision ${reply.revision}; current pending decision revision is ${pending.revision}` };
    }

    if (reply.group !== pending.group) {
        return { ok: false, conflict: true, message: `disposition group digest ${reply.group.slice(0, 12)} does not match current candidate group ${pending.group.slice(0, 12)}; re-review the current candidate` };
    }

    const expectedByKey = new Map(pending.subjects.map((subject) => [subject.subjectKey, subject]));
    const seen = new Set<string>();
    const accepted: string[] = [];
    const fixed: string[] = [];
    const fixSubjects: CriticalSubjectCard[] = [];
    const recordedDecisions: RecordedGroupDecision[] = [];

    for (const decision of reply.decisions) {
        const key = subjectKeyString(decision.subject);

        if (!expectedByKey.has(key)) {
            return { ok: false, conflict: true, message: `disposition names unknown subject "${key}"` };
        }

        if (seen.has(key)) {
            return { ok: false, conflict: true, message: `disposition lists subject "${key}" more than once` };
        }

        const trimmedReason = (decision.reason ?? '').trim();

        seen.add(key);
        recordedDecisions.push({
            subject: decision.subject,
            subjectKey: key,
            choice: decision.choice,
            reason: trimmedReason,
        });

        if (decision.choice === 'Accept') {
            accepted.push(key);
        } else {
            fixed.push(key);
            const card = expectedByKey.get(key)!;

            fixSubjects.push(trimmedReason === '' ? card : { ...card, operatorNote: trimmedReason });
        }
    }

    const missing = [...expectedByKey.keys()].filter((key) => !seen.has(key));

    if (missing.length > 0) {
        return { ok: false, conflict: false, message: `missing explicit Accept or Fix selection for: ${missing.join(', ')}` };
    }

    recordedDecisions.sort((left, right) => left.subjectKey.localeCompare(right.subjectKey));

    // Actor and timestamp are strictly controller-recorded (never client-overridable) (AU-45).
    const receipt: GroupReplyReceipt = {
        requestId: reply.requestId,
        group: pending.group,
        revision: pending.revision,
        actor,
        at: new Date().toISOString(),
        outcome: fixed.length > 0 ? 'repair' : 'authorized',
        accepted: accepted.sort(),
        fixed: fixed.sort(),
        decisions: recordedDecisions,
        replyDigest,
    };

    return { ok: true, receipt, replayed: false, fixSubjects };
}

/**
 * Copies a local dependency root (`node_modules` / `vendor`) into the isolated gate checkout with
 * `verbatimSymlinks: true` so internal relative links (like `node_modules/.bin/*`) resolve to the
 * copied tree inside `gateDir`. Validates the dependency root ITSELF first (rejecting symlinked
 * dependency roots before copying/descending) and verifies every nested symlink stays strictly
 * inside `realpathSync(gateDir)` (AU-51).
 */
function validateDependencyTreeInsideGate(
    gateModules: string,
    gateDir: string,
    options: { allowUnmaterializedInsideTargets?: boolean } = {},
): string | null {
    let gateRootStat;

    try {
        gateRootStat = lstatSync(gateModules);
    } catch {
        return null;
    }

    if (gateRootStat.isSymbolicLink()) {
        let target = '';

        try {
            target = readlinkSync(gateModules);
        } catch {
            target = '<unreadable>';
        }

        return `dependency root ${gateModules} is a symlink (${target}) and cannot be safely isolated inside gate checkout`;
    }

    const gateReal = realpathSync(gateDir);
    const isInsideGate = (candidate: string): boolean => candidate === gateReal || candidate.startsWith(`${gateReal}${sep}`);

    if (!gateRootStat.isDirectory() || !isInsideGate(realpathSync(gateModules))) {
        return `isolated dependency root ${gateModules} resolved outside gate checkout`;
    }

    const verifyTree = (dir: string): string | null => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const absPath = join(dir, entry.name);
            const stat = lstatSync(absPath);

            if (stat.isSymbolicLink()) {
                const rawTarget = readlinkSync(absPath);
                const logicalTarget = resolve(dirname(absPath), rawTarget);

                if (!isInsideGate(logicalTarget)) {
                    return `isolated dependency symlink ${absPath} points outside gate checkout (${rawTarget})`;
                }

                try {
                    const resolvedReal = realpathSync(absPath);

                    if (!isInsideGate(resolvedReal)) {
                        return `isolated dependency symlink ${absPath} resolves outside gate checkout (${resolvedReal})`;
                    }
                } catch (err) {
                    const code = (err as NodeJS.ErrnoException).code;

                    if (options.allowUnmaterializedInsideTargets === true && code === 'ENOENT') {
                        continue;
                    }

                    return `isolated dependency symlink ${absPath} has an unresolvable target (${rawTarget})`;
                }

                continue;
            }

            if (stat.isDirectory()) {
                const nested = verifyTree(absPath);

                if (nested !== null) return nested;
            }
        }

        return null;
    };

    return verifyTree(gateModules);
}

function materializeIsolatedDependencies(
    root: string,
    rootModules: string,
    gateModules: string,
    gateDir: string,
    depDir: string,
    excludedFiles: ReadonlySet<string>,
    excludedDirs: ReadonlySet<string>,
    survivingTrackedDirs: ReadonlySet<string>,
    survivingInodeLeaders: Map<string, string>,
): { error: string | null; copiedPaths: string[]; dirModes: { path: string; mode: number; gid: number | null }[]; aclMirrors: { src: string; dst: string; isFile?: boolean }[] } {
    const rootSetgid = (directoryMode(root) ?? 0) & 0o2000;

    const copiedPaths: string[] = [];
    const dirModes: { path: string; mode: number; gid: number | null }[] = [];
    const aclMirrors: { src: string; dst: string; isFile?: boolean }[] = [];
    const survivingModeByRel = new Map<string, number>();

    let rootStat = null;

    try {
        rootStat = lstatSync(rootModules);
    } catch {
        rootStat = null;
    }

    if (rootStat !== null) {
        if (rootStat.isSymbolicLink()) {
            if (!excludedFiles.has(depDir)) {
                let target = '';

                try {
                    target = readlinkSync(rootModules);
                } catch {
                    target = '<unreadable>';
                }

                return {
                    error: `isolated dependency root ${rootModules} is a symlink (${target}) and cannot be safely isolated inside gate checkout`,
                    copiedPaths: [],
                    dirModes: [],
                    aclMirrors: [],
                };
            }
        } else if (!rootStat.isDirectory()) {
            return {
                error: `isolated dependency root ${rootModules} is not a regular directory`,
                copiedPaths: [],
                dirModes: [],
                aclMirrors: [],
            };
        } else {
            if (!excludedFiles.has(depDir) && !excludedDirs.has(depDir)) {
                mkdirSync(gateModules, { recursive: true });
                copiedPaths.push(depDir);
            }

            const overlay = (srcDir: string, dstDir: string, relPrefix: string): boolean => {
                let entries;

                try {
                    entries = readdirSync(srcDir, { withFileTypes: true });
                } catch {
                    return true;
                }

                let hasSurviving = false;

                for (const entry of entries) {
                    const absSrc = join(srcDir, entry.name);
                    const absDst = join(dstDir, entry.name);
                    const relPath = `${relPrefix}/${entry.name}`;
                    let st;

                    try {
                        st = lstatSync(absSrc);
                    } catch {
                        continue;
                    }

                    if (st.isDirectory()) {
                        if (excludedFiles.has(relPath)) continue;

                        // AU-11: Preserve genuinely untracked/ignored directories (even when empty!) AND
                        // their exact POSIX permission bits and ACLs while letting directories whose tracked files
                        // are all removed/replaced revert to Git's recreated mode (including inherited
                        // S_ISGID and default POSIX ACL from surviving parents) unless an ignored child keeps the inode alive.
                        if (!excludedDirs.has(relPath)) {
                            mkdirSync(absDst, { recursive: true });
                            copiedPaths.push(relPath);
                            hasSurviving = true;
                            overlay(absSrc, absDst, relPath);

                            if (existsSync(absDst)) {
                                const mode = st.mode & 0o7777;

                                survivingModeByRel.set(relPath, mode);
                                dirModes.push({ path: absDst, mode, gid: st.gid });
                                aclMirrors.push({ src: absSrc, dst: absDst });
                            }
                        } else {
                            const childSurvived = overlay(absSrc, absDst, relPath);

                            if (childSurvived || survivingTrackedDirs.has(relPath)) {
                                hasSurviving = true;

                                if (existsSync(absDst)) {
                                    const mode = st.mode & 0o7777;

                                    survivingModeByRel.set(relPath, mode);
                                    dirModes.push({ path: absDst, mode, gid: st.gid });
                                    aclMirrors.push({ src: absSrc, dst: absDst });
                                }
                            }
                        }

                        continue;
                    }

                    if (excludedFiles.has(relPath)) {
                        continue;
                    }

                    mkdirSync(dstDir, { recursive: true });

                    if (st.isFile()) {
                        const inodeKey = `${st.dev}:${st.ino}`;
                        const leaderRel = survivingInodeLeaders.get(inodeKey);

                        if (leaderRel !== undefined) {
                            linkSync(join(gateDir, leaderRel), absDst);
                        } else {
                            cpSync(absSrc, absDst, { verbatimSymlinks: true });
                            survivingInodeLeaders.set(inodeKey, relPath);
                            syncPathGid(absDst, st.gid, false);

                            try {
                                chmodSync(absDst, st.mode & 0o7777);
                            } catch {
                                // Best effort; materializedRegistry below verifies exact mode fidelity.
                            }

                            aclMirrors.push({ src: absSrc, dst: absDst, isFile: true });
                        }
                    } else if (st.isSymbolicLink()) {
                        const inodeKey = `${st.dev}:${st.ino}`;
                        const leaderRel = survivingInodeLeaders.get(inodeKey);

                        if (leaderRel !== undefined) {
                            linkSync(join(gateDir, leaderRel), absDst);
                        } else {
                            symlinkSync(readlinkSync(absSrc), absDst);
                            survivingInodeLeaders.set(inodeKey, relPath);
                            syncPathGid(absDst, st.gid, false);
                        }
                    } else {
                        cpSync(absSrc, absDst, { verbatimSymlinks: true });
                    }

                    copiedPaths.push(relPath);
                    hasSurviving = true;
                }

                return hasSurviving;
            };

            const rootChildSurvived = overlay(rootModules, gateModules, depDir);

            if (existsSync(gateModules) && (!excludedDirs.has(depDir) || rootChildSurvived || survivingTrackedDirs.has(depDir))) {
                const mode = rootStat.mode & 0o7777;

                survivingModeByRel.set(depDir, mode);
                dirModes.push({ path: gateModules, mode, gid: rootStat.gid });
                aclMirrors.push({ src: rootModules, dst: gateModules });
            }
        }
    }

    // AU-11: Propagate POSIX S_ISGID (0o2000) top-down across any recreated or newly created
    // directories in `gateModules` (and strip any spurious temp-dir S_ISGID when parent lacks it)
    // so the isolated gate observes the exact mode Git's mkdir() produces in the installed checkout.
    const propagateSetgid = (absDir: string, relPath: string, parentSetgid: number): void => {
        let gateSt;

        try {
            gateSt = lstatSync(absDir);
        } catch {
            return;
        }

        if (!gateSt.isDirectory()) return;

        let effectiveMode: number;

        if (survivingModeByRel.has(relPath)) {
            effectiveMode = survivingModeByRel.get(relPath)!;
        } else {
            effectiveMode = (gateSt.mode & 0o777) | parentSetgid;

            if ((gateSt.mode & 0o7777) !== effectiveMode) {
                dirModes.push({ path: absDir, mode: effectiveMode, gid: null });
            }
        }

        const childSetgid = effectiveMode & 0o2000;
        let entries;

        try {
            entries = readdirSync(absDir);
        } catch {
            return;
        }

        for (const name of entries) {
            propagateSetgid(join(absDir, name), `${relPath}/${name}`, childSetgid);
        }
    };

    propagateSetgid(gateModules, depDir, rootSetgid);

    if (copiedPaths.length === 0) {
        return { error: null, copiedPaths, dirModes, aclMirrors };
    }

    // AU-11: Defer ENOENT target validation until the caller has materialized ALL dependency roots
    // (`node_modules` and `vendor`), so cross-root links like `node_modules/.bin/tool -> ../vendor/...`
    // validate cleanly after every root is present while lexical escapes still fail immediately.
    return { error: validateDependencyTreeInsideGate(gateModules, gateDir, { allowUnmaterializedInsideTargets: true }), copiedPaths, dirModes, aclMirrors };
}

const GATE_SCRATCH_DIRS = [
    'bootstrap/cache',
    'storage/app',
    'storage/framework/cache',
    'storage/framework/sessions',
    'storage/framework/testing',
    'storage/framework/views',
    'storage/logs',
    'public/build',
    'tests/Browser/Screenshots',
    'test-results',
    '.phpunit.cache',
    '.phpstan.cache',
    'node_modules/.vite-temp',
    'node_modules/.vite',
    'node_modules/.cache',
    'vendor/pestphp/pest/.temp',
    'vendor/pestphp/pest-plugin-browser/.temp',
] as const;

const DEPENDENCY_SCRATCH_LEAF_NAMES = new Set(['.temp', '.tmp', '.cache']);
const NODE_MODULES_SCRATCH_PATTERN = /^\.(?:cache|temp|tmp|vite(?:-[a-z0-9_-]+)?)$/i;

/**
 * Auto-discovers existing dot-prefixed tool scratch directories inside installed `vendor/<org>/<pkg>/`
 * (e.g. `vendor/pestphp/pest/.temp`, `vendor/pestphp/pest-plugin-browser/.temp`,
 * `vendor/nunomaduro/collision/.temp`) and `node_modules/` (e.g. `.vite-temp`, `.vite`, `.cache`)
 * so LAD Stack does not have to hardcode each ecosystem package's scratch directory one by one.
 */
function discoverDependencyScratchDirs(gateDir: string): string[] {
    const discovered: string[] = [];

    const readRealDirs = (dir: string): string[] => {
        try {
            if (!lstatSync(dir).isDirectory()) return [];

            return readdirSync(dir, { withFileTypes: true })
                .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
                .map((entry) => entry.name)
                .sort();
        } catch {
            return [];
        }
    };

    for (const name of readRealDirs(join(gateDir, 'node_modules'))) {
        if (NODE_MODULES_SCRATCH_PATTERN.test(name)) {
            discovered.push(`node_modules/${name}`);
        }
    }

    const vendorRoot = join(gateDir, 'vendor');

    for (const org of readRealDirs(vendorRoot)) {
        const orgDir = join(vendorRoot, org);

        for (const pkg of readRealDirs(orgDir)) {
            const pkgDir = join(orgDir, pkg);

            for (const child of readRealDirs(pkgDir)) {
                if (DEPENDENCY_SCRATCH_LEAF_NAMES.has(child)) {
                    discovered.push(`vendor/${org}/${pkg}/${child}`);
                }
            }
        }
    }

    return discovered;
}

function mirrorScratchSkeleton(srcDir: string, dstDir: string): void {
    mkdirSync(dstDir, { recursive: true });

    let entries;

    try {
        entries = readdirSync(srcDir, { withFileTypes: true });
    } catch {
        return;
    }

    for (const entry of entries) {
        const srcPath = join(srcDir, entry.name);
        const dstPath = join(dstDir, entry.name);

        if (entry.isDirectory()) {
            mirrorScratchSkeleton(srcPath, dstPath);
        } else if (entry.isFile() && !entry.isSymbolicLink() && (entry.name === '.gitignore' || entry.name === '.gitkeep')) {
            copyFileSync(srcPath, dstPath);
        }
    }
}

/**
 * Prepares isolated `bwrap` bind overlays for gitignored runtime/build scratch directories (e.g. Laravel
 * `storage/*`, `bootstrap/cache`, `public/build`, `tests/Browser/Screenshots`, `test-results`, `.phpunit.cache`,
 * Vite `node_modules/.vite-temp` / `.vite` / `.cache`, and `vendor/pestphp/pest-plugin-browser/.temp`)
 * and a read-only `.env` mount so candidate gate commands run cleanly while every tracked file, installed
 * package file inside `vendor/` and `node_modules/`, and `.git/` remain strictly kernel-enforced `MS_RDONLY`
 * inside `bwrap`.
 */
export function prepareGateRuntimeMounts(
    root: string,
    gateDir: string,
    gateDirReal: string,
    gateTmpReal: string,
): { roBindPairs: BwrapBindPair[]; rwBindPairs: BwrapBindPair[]; mountedEnvCopyPath: string | null; cleanup: () => void } {
    const roBindPairs: BwrapBindPair[] = [];
    const rwBindPairs: BwrapBindPair[] = [];
    const tempPlaceholders: string[] = [];
    let mountedEnvCopyPath: string | null = null;

    const isPlaceholderSafe = (relDir: string): boolean => {
        const ignored = runGitPrivate(gateDir, ['check-ignore', '-q', '--', `${relDir}/__lad_scratch_probe__`]);

        if (ignored.status !== 0) return false;

        const tracked = runGitPrivate(gateDir, ['ls-files', '--', relDir]);

        if (tracked.status !== 0) return false;

        const files = tracked.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');

        return files.every((file) => {
            if (!(file.endsWith('/.gitignore') || file.endsWith('/.gitkeep') || file === '.gitignore' || file === '.gitkeep')) {
                return false;
            }

            try {
                const st = lstatSync(join(gateDir, file));

                return st.isFile() && !st.isSymbolicLink();
            } catch {
                return false;
            }
        });
    };

    const scratchCandidates = [...new Set([
        ...GATE_SCRATCH_DIRS,
        ...discoverDependencyScratchDirs(gateDir),
    ])];

    for (const relDir of scratchCandidates) {
        if (!isPlaceholderSafe(relDir)) continue;

        const gateTarget = join(gateDir, relDir);
        const gateTargetReal = join(gateDirReal, relDir);
        const parentDir = dirname(gateTarget);
        const expectedParentReal = join(gateDirReal, dirname(relDir));
        let parentReal: string;

        try {
            if (!lstatSync(parentDir).isDirectory()) continue;
            parentReal = realpathSync(parentDir);
        } catch {
            continue;
        }

        if (parentReal !== expectedParentReal) continue;

        const scratchDir = join(gateTmpReal, 'gate-scratch', relDir.replaceAll('/', '__'));
        let existsAsDir = false;
        let existsAny = false;

        try {
            const st = lstatSync(gateTarget);

            existsAny = true;
            existsAsDir = st.isDirectory();
        } catch {
            existsAny = false;
        }

        if (existsAsDir) {
            mirrorScratchSkeleton(gateTarget, scratchDir);
            rwBindPairs.push({ src: scratchDir, dst: gateTargetReal });
            continue;
        }

        if (existsAny) continue;

        if (relDir === '.phpunit.cache' && !existsSync(join(gateDir, 'phpunit.xml')) && !existsSync(join(gateDir, 'phpunit.xml.dist'))) {
            continue;
        }

        try {
            mkdirSync(gateTarget);
            tempPlaceholders.push(gateTarget);
            mkdirSync(scratchDir, { recursive: true });
            rwBindPairs.push({ src: scratchDir, dst: gateTargetReal });
        } catch {
            // Parent directory may be intentionally read-only in strict permission-parity tests.
        }
    }

    const rootEnv = join(root, '.env');
    const gateEnvPath = join(gateDir, '.env');

    if (existsSync(rootEnv) && !existsSync(gateEnvPath)) {
        try {
            if (lstatSync(rootEnv).isFile()) {
                const ignored = runGitPrivate(gateDir, ['check-ignore', '-q', '--', '.env']);
                const tracked = runGitPrivate(gateDir, ['ls-files', '--', '.env']);

                if (ignored.status === 0 && tracked.status === 0 && tracked.stdout.trim() === '') {
                    const envCopyDir = join(gateTmpReal, 'gate-env');
                    const envCopyPath = join(envCopyDir, '.env');

                    mkdirSync(envCopyDir, { recursive: true });
                    copyFileSync(rootEnv, envCopyPath);
                    writeFileSync(gateEnvPath, '');
                    tempPlaceholders.push(gateEnvPath);
                    roBindPairs.push({ src: envCopyPath, dst: join(gateDirReal, '.env') });
                    mountedEnvCopyPath = envCopyPath;
                }
            }
        } catch {
            // Skip optional .env mount if gateDir root is intentionally non-writable.
        }
    }

    const cleanup = (): void => {
        for (let i = tempPlaceholders.length - 1; i >= 0; i -= 1) {
            try {
                rmSync(tempPlaceholders[i]!, { recursive: true, force: true });
            } catch {
                // Best effort; gateDir itself is removed in outer finally.
            }
        }
    };

    return { roBindPairs, rwBindPairs, mountedEnvCopyPath, cleanup };
}

/**
 * Runs the complete repository integration gate against a separately materialized, isolated view of
 * exact candidate `C` checked out on a local branch matching `pub.baseRef`, with read-only tracked
 * inputs, isolated dependency copies and scratch `TMPDIR`, sanitized `GIT_*` env, and strict
 * per-command tracked-file immutability verification.
 */
async function runGateOnCandidate(
    context: RunContext,
    punchListId: string,
    pub: Publication,
    C: Oid,
    objectFormat: 'sha1' | 'sha256',
    hooks: PublicationHooks,
): Promise<{ ok: true; receipt: GateReceipt } | { ok: false; failures: string[] }> {
    const { config, store, root } = context;
    const gateRoot = join(store.directory, 'publications', pub.id);
    const gateDir = join(gateRoot, 'gate');
    const gateTmp = join(gateRoot, 'gate-tmp');
    const baseBranch = pub.baseRef.replace(/^refs\/heads\//, '');

    removePrivateDir(gateDir);
    removePrivateDir(gateTmp);
    mkdirSync(gateDir, { recursive: true });
    mkdirSync(gateTmp, { recursive: true });

    // AU-11: Strip any accidental ACL inherited from `/tmp` or store parent, and match the live
    // worktree root's GID and S_ISGID (0o2000) bit immediately while keeping owner rwx during init/fetch.
    // Note: on Linux `chown()` clears S_ISGID, so ALWAYS sync GID BEFORE `chmodSync()`!
    applyPosixAclsBatch([{ path: gateDir, clearAccess: true, clearDefault: true }]);

    const worktreeRootMode = directoryMode(root);
    const worktreeRootGid = directoryGid(root);

    syncPathGid(gateDir, worktreeRootGid, true);

    if (worktreeRootMode !== null) {
        try {
            chmodSync(gateDir, (worktreeRootMode | 0o700) & 0o7777);
        } catch {
            // Best effort; materializedRegistry below enforces exact worktree root mode parity.
        }
    }

    try {
        const init = runGitPrivate(gateDir, ['init', '--quiet', `--object-format=${objectFormat}`]);

        if (init.status !== 0) return { ok: false, failures: [`could not initialize isolated gate checkout: ${init.stderr.trim()}`] };

        const gateGit = new Git(gateDir);

        gateGit.verifyPrivateCheckout(gateDir);

        const fetch = runGitPrivate(gateDir, ['fetch', '--no-tags', '--quiet', root, pendingRefFor(pub.id)]);

        if (fetch.status !== 0) return { ok: false, failures: [`could not materialize pinned candidate ${C.slice(0, 8)} in gate checkout: ${fetch.stderr.trim()}`] };

        // AU-11: Pre-create EVERY surviving worktree directory (both non-dependency and dependency
        // roots) inside `gateDir` with its exact GID, S_ISGID bit, AND default POSIX ACL BEFORE running
        // `git checkout`, so Git's `mkdir()`/`open()` for newly created and recreated candidate
        // directories and files observes the EXACT same kernel GID/ACL inheritance, S_ISGID, and process
        // umask as `git switch` in the live worktree!
        const excludedDeps = excludedDependencySets(root, C);
        const nonDepDirPlan = nonDependencyTrackedDirPlan(root, C);
        const survivingTrackedFiles = survivingTrackedFilesPlan(root, C);
        const preSeedSurvivingDirs = [...new Set([
            ...nonDepDirPlan.survivingDirs.keys(),
            ...excludedDeps.survivingTrackedDirs,
        ])].sort((a, b) => a.length - b.length || a.localeCompare(b));
        const rootSurvivingAclMap = readPosixAclsBatch([
            { path: root, follow: true },
            ...preSeedSurvivingDirs.map((relDir) => ({ path: join(root, relDir), follow: false })),
        ]);
        const rootAcl = rootSurvivingAclMap.get(root) ?? EMPTY_POSIX_ACL;
        const preSeedAclOps: ApplyPosixAclOp[] = [];

        if (rootAcl.default !== null) {
            preSeedAclOps.push({ path: gateDir, default: rootAcl.default });
        }

        for (const relDir of preSeedSurvivingDirs) {
            const absSrc = join(root, relDir);
            const absDst = join(gateDir, relDir);
            let st;

            try {
                st = lstatSync(absSrc);
            } catch {
                continue;
            }

            if (!st.isDirectory()) continue;

            mkdirSync(absDst, { recursive: true });
            syncPathGid(absDst, st.gid, false);

            try {
                chmodSync(absDst, ((st.mode & 0o7777) | 0o700) & 0o7777);
            } catch {
                // Best effort; materializedRegistry below enforces exact parity.
            }

            const snap = rootSurvivingAclMap.get(absSrc) ?? EMPTY_POSIX_ACL;

            preSeedAclOps.push({
                path: absDst,
                clearAccess: true,
                clearDefault: true,
                ...(snap.default === null ? {} : { default: snap.default }),
            });
        }

        applyPosixAclsBatch(preSeedAclOps);

        // Check out C on a local branch named after the destination base so branch-dependent gates observe the exact target branch.
        const checkout = runGitPrivate(gateDir, ['checkout', '--quiet', '-B', baseBranch, C]);

        if (checkout.status !== 0) return { ok: false, failures: [`could not check out candidate ${C.slice(0, 8)} on branch ${baseBranch}: ${checkout.stderr.trim()}`] };

        const pendingDirModes: { path: string; mode: number; gid: number | null }[] = [];
        const finalAclMirrors: { src: string; dst: string; follow?: boolean; isFile?: boolean }[] = [];

        // AU-11: Synchronize surviving non-dependency tracked directory modes, GIDs, ACLs, and top-down
        // S_ISGID (0o2000) inheritance onto recreated/new non-dependency tracked dirs in `gateDir`.
        {
            const rootSetgid = (worktreeRootMode ?? 0) & 0o2000;
            const effectiveSetgid = new Map<string, number>();

            for (const relDir of nonDepDirPlan.orderedCandidateDirs) {
                const absDir = join(gateDir, relDir);
                let gateSt;

                try {
                    gateSt = lstatSync(absDir);
                } catch {
                    continue;
                }

                if (!gateSt.isDirectory()) continue;

                if (nonDepDirPlan.survivingDirs.has(relDir)) {
                    const planned = nonDepDirPlan.survivingDirs.get(relDir)!;

                    effectiveSetgid.set(relDir, planned.mode & 0o2000);
                    pendingDirModes.push({ path: absDir, mode: planned.mode, gid: planned.gid });
                    finalAclMirrors.push({ src: join(root, relDir), dst: absDir });
                } else {
                    const slash = relDir.lastIndexOf('/');
                    const parentSgid = slash === -1 ? rootSetgid : (effectiveSetgid.get(relDir.slice(0, slash)) ?? rootSetgid);
                    const effectiveMode = (gateSt.mode & 0o777) | parentSgid;

                    effectiveSetgid.set(relDir, parentSgid);

                    if ((gateSt.mode & 0o7777) !== effectiveMode) {
                        pendingDirModes.push({ path: absDir, mode: effectiveMode, gid: null });
                    }
                }
            }
        }

        const survivingInodeLeaders = new Map<string, string>();

        for (const depDir of INSTALLED_DEPENDENCY_ROOTS) {
            const rootModules = join(root, depDir);
            const gateModules = join(gateDir, depDir);
            let hasGateDep = false;

            try {
                lstatSync(gateModules);
                hasGateDep = true;
            } catch {
                hasGateDep = false;
            }

            if (hasGateDep) {
                const trackedDepErr = validateDependencyTreeInsideGate(gateModules, gateDir, { allowUnmaterializedInsideTargets: true });

                if (trackedDepErr !== null) {
                    return { ok: false, failures: [trackedDepErr] };
                }
            }

            const { error: depErr, copiedPaths, dirModes, aclMirrors } = materializeIsolatedDependencies(root, rootModules, gateModules, gateDir, depDir, excludedDeps.files, excludedDeps.dirs, excludedDeps.survivingTrackedDirs, survivingInodeLeaders);

            if (depErr !== null) {
                return { ok: false, failures: [depErr] };
            }

            pendingDirModes.push(...dirModes);
            finalAclMirrors.push(...aclMirrors);

            if (copiedPaths.length > 0) {
                const excludeLines = hasGateDep
                    ? copiedPaths.map((relPath) => `/${relPath}`).join('\n')
                    : depDir;

                appendFileSync(join(gateDir, '.git', 'info', 'exclude'), `\n${excludeLines}\n`);
            }
        }

        // AU-11: Run strict post-materialization symlink confinement validation AFTER all ignored
        // dependency targets have been copied into `gateDir`, so tracked `.bin/*` symlinks pointing
        // to ignored installed targets inside `vendor/` or `node_modules/` resolve cleanly while
        // any escaping or unresolvable symlink is still rejected.
        for (const depDir of INSTALLED_DEPENDENCY_ROOTS) {
            const gateModules = join(gateDir, depDir);
            const postDepErr = validateDependencyTreeInsideGate(gateModules, gateDir);

            if (postDepErr !== null) {
                return { ok: false, failures: [postDepErr] };
            }
        }

        const gateHead = gateGit.head();
        const gateBranch = gateGit.currentBranch();
        const gateParents = gateGit.parentsOf(gateHead);

        if (gateHead !== C || gateBranch !== baseBranch || gateParents.length !== 2 || gateParents[0] !== pub.B || gateParents[1] !== pub.H) {
            return { ok: false, failures: [`gate checkout identity mismatch: expected ${baseBranch}@${C} with parents [${pub.B}, ${pub.H}]`] };
        }

        const tree = gateGit.treeOf(C);

        // AU-11: Mirror exact surviving tracked files' GID, POSIX mode, `system.posix_acl_access`,
        // hard-link inode equivalence (`-ef`, unified with copied ignored dependency files!), and
        // surviving tracked symlinks' GID (Git leaves tracked files and symlinks whose `(mode, blobOid)`
        // in `HEAD` equals `C` untouched in place on disk, so their live GID, mode, extended access ACL,
        // and hard links survive installation!).
        for (const relPath of survivingTrackedFiles.regularFiles) {
            const absSrc = join(root, relPath);
            const absDst = join(gateDir, relPath);

            try {
                const srcSt = lstatSync(absSrc);
                const dstSt = lstatSync(absDst);

                if (!srcSt.isFile() || !dstSt.isFile()) continue;

                const inodeKey = `${srcSt.dev}:${srcSt.ino}`;
                const leaderRel = survivingInodeLeaders.get(inodeKey);

                if (leaderRel !== undefined) {
                    // Hard link to canonical leader in `gateDir` so `stat`/`-ef` observe identical inode, mode, GID, and ACL!
                    unlinkSync(absDst);
                    linkSync(join(gateDir, leaderRel), absDst);
                    continue;
                }

                survivingInodeLeaders.set(inodeKey, relPath);
                syncPathGid(absDst, srcSt.gid, false);

                const srcMode = srcSt.mode & 0o7777;

                if (srcSt.gid !== dstSt.gid || (dstSt.mode & 0o7777) !== srcMode) {
                    chmodSync(absDst, srcMode);
                }

                finalAclMirrors.push({ src: absSrc, dst: absDst, isFile: true });
            } catch {
                // Skip vanished entries; materializedRegistry below enforces exact parity.
            }
        }

        for (const relPath of survivingTrackedFiles.symlinks) {
            const absSrc = join(root, relPath);
            const absDst = join(gateDir, relPath);

            try {
                const srcSt = lstatSync(absSrc);
                const dstSt = lstatSync(absDst);

                if (!srcSt.isSymbolicLink() || !dstSt.isSymbolicLink()) continue;

                const inodeKey = `${srcSt.dev}:${srcSt.ino}`;
                const leaderRel = survivingInodeLeaders.get(inodeKey);

                if (leaderRel !== undefined) {
                    unlinkSync(absDst);
                    linkSync(join(gateDir, leaderRel), absDst);
                    continue;
                }

                survivingInodeLeaders.set(inodeKey, relPath);
                syncPathGid(absDst, srcSt.gid, false);
            } catch {
                // Skip vanished entries; materializedRegistry below enforces exact symlink GID and hard-link parity.
            }
        }

        // AU-11: Apply exact surviving directory GIDs and POSIX modes bottom-up (deepest first) AFTER
        // overlay and surviving-file sync (syncing GID before chmod so Linux never strips S_ISGID).
        pendingDirModes.sort((a, b) => b.path.length - a.path.length);

        for (const { path: absDir, mode, gid } of pendingDirModes) {
            try {
                if (existsSync(absDir)) {
                    syncPathGid(absDir, gid, false);
                    chmodSync(absDir, mode);
                }
            } catch {
                // Best effort; materializedRegistry check below enforces exact mode & GID parity.
            }
        }

        // AU-11: Mirror the live worktree root's exact GID and POSIX mode (including S_ISGID 0o2000,
        // sticky, and permission bits like 02751) onto `gateDir` itself BEFORE restoring extended
        // POSIX ACLs (so chown runs first, chmod sets special bits second, and setxattr restores ACLs third).
        syncPathGid(gateDir, worktreeRootGid, true);

        if (worktreeRootMode !== null) {
            try {
                chmodSync(gateDir, worktreeRootMode);
            } catch {
                // Best effort; materializedRegistry below refuses gating on any mode mismatch.
            }
        }

        finalAclMirrors.push({ src: root, dst: gateDir, follow: true });
        finalAclMirrors.sort((a, b) => b.dst.length - a.dst.length);

        const finalSrcAcls = readPosixAclsBatch(finalAclMirrors.map((m) => ({ path: m.src, follow: m.follow === true })));
        const finalAclOps: ApplyPosixAclOp[] = [];
        const seenDst = new Set<string>();

        for (const mirror of finalAclMirrors) {
            if (seenDst.has(mirror.dst)) continue;
            seenDst.add(mirror.dst);

            const snap = finalSrcAcls.get(mirror.src) ?? EMPTY_POSIX_ACL;

            if (mirror.isFile) {
                finalAclOps.push({
                    path: mirror.dst,
                    follow: false,
                    clearAccess: snap.access === null,
                    ...(snap.access === null ? {} : { access: snap.access }),
                });
            } else {
                finalAclOps.push({
                    path: mirror.dst,
                    follow: mirror.follow === true,
                    clearAccess: snap.access === null,
                    clearDefault: snap.default === null,
                    ...(snap.access === null ? {} : { access: snap.access }),
                    ...(snap.default === null ? {} : { default: snap.default }),
                });
            }
        }

        applyPosixAclsBatch(finalAclOps);

        await hooks.beforeGate?.(pub, gateDir);

        // AU-11: Hash the ACTUAL dependency bytes and surviving/inherited modes, GIDs, and ACLs
        // materialized inside `gateDir` (the exact read-only view the gate executes against!) and refuse
        // gating if they differ from `pub.controls.registry` (closing any TOCTOU or unmirrorable GID gap!).
        const materializedRegistry = buildRegistryDigest(config, root, gateDir, excludedDeps.files, excludedDeps.dirs, excludedDeps.survivingTrackedDirs, excludedDeps.candidateDirs, true, nonDepDirPlan, survivingTrackedFiles, C);

        if (materializedRegistry !== pub.controls.registry) {
            return {
                ok: false,
                failures: ['installed dependency snapshot materialized in isolated gate checkout does not match pinned ControlVersion; re-build and re-gate'],
            };
        }

        const observations: Digest[] = [];
        const failures: string[] = [];
        const gateDirReal = realpathSync(gateDir);
        const gateTmpReal = realpathSync(gateTmp);
        const baseGateEnv = effectiveGateEnvironment();
        const playwrightBrowsersPath = resolvePlaywrightBrowsersPath(process.env);
        const playwrightBrowsersReal = playwrightBrowsersPath !== null && existsSync(playwrightBrowsersPath)
            ? realOrResolved(playwrightBrowsersPath)
            : null;
        const gateEnv: NodeJS.ProcessEnv = {
            ...baseGateEnv,
            TMPDIR: gateTmpReal,
            HOME: gateTmpReal,
            XDG_CACHE_HOME: join(gateTmpReal, 'cache'),
            NPM_CONFIG_CACHE: join(gateTmpReal, 'npm-cache'),
            ...(playwrightBrowsersPath !== null ? { PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsersPath } : {}),
        };
        const runtimeMounts = prepareGateRuntimeMounts(root, gateDir, gateDirReal, gateTmpReal);
        const runner = hooks.runGateCommand ?? ((command, cwd, cfg) => runShell(command, cwd, cfg.caps, {
            env: gateEnv,
            readOnlyMount: {
                cwd: gateDirReal,
                roBinds: [
                    gateDirReal,
                    ...(playwrightBrowsersReal !== null && playwrightBrowsersReal !== gateDirReal ? [playwrightBrowsersReal] : []),
                ],
                roBindPairs: runtimeMounts.roBindPairs,
                rwBinds: [gateTmpReal],
                rwBindPairs: runtimeMounts.rwBindPairs,
            },
        }));

        try {
            for (const command of config.gate) {
                const where = `${baseBranch}@${C.slice(0, 8)}`;

                context.print(`  · gate on ${where}: ${command}`);
                store.event({ type: 'gate.started', run: context.store.runId, occurrence: pub.occurrence, punchList: punchListId, where, candidate: C, command });

                const outcome = await runner(command, gateDir, config);

                store.event({ type: 'gate.ended', run: context.store.runId, occurrence: pub.occurrence, punchList: punchListId, where, candidate: C, command, exitCode: outcome.exitCode });
                observations.push(digestOfJson({ command, candidate: C, exitCode: outcome.exitCode, outputDigest: sha256Hex(outcome.output) }));

                if (outcome.cleanupConfirmed === false) {
                    failures.push(`\`${command}\` left unconfirmed descendant processes after termination; holding publication for operator inspection`);
                    break;
                }

                if (outcome.exitCode !== 0) {
                    failures.push(`\`${command}\` exited ${outcome.exitCode}:\n${tail(outcome.output)}`);
                }

                // Verify EVERY gate command preserved exact candidate HEAD, branch, and tracked bytes before running the next command.
                const liveHead = gateGit.head();
                const liveBranch = gateGit.currentBranch();
                const mutatedTracked = gateGit.diffHeadNames();
                const dirtyTracked = gateGit.trackedDirtyPaths();

                if (liveHead !== C || liveBranch !== baseBranch) {
                    failures.push(`\`${command}\` mutated candidate checkout identity from ${baseBranch}@${C.slice(0, 8)} to ${liveBranch || 'HEAD'}@${liveHead.slice(0, 8)}`);
                    break;
                }

                if (mutatedTracked.length > 0 || dirtyTracked.length > 0) {
                    const changed = mutatedTracked.length > 0 ? mutatedTracked : dirtyTracked;

                    failures.push(`\`${command}\` mutated tracked candidate inputs (${changed.slice(0, 6).join(', ')}); integration gate must test exact unmodified ${C.slice(0, 8)}`);
                    break;
                }
            }
        } finally {
            runtimeMounts.cleanup();
        }

        if (failures.length > 0) {
            return { ok: false, failures };
        }

        // AU-11: Re-verify materialized gate dependency bytes, mounted `.env`, and surviving file/dir metadata match the receipt controls after all commands ran.
        const postGateRegistry = buildRegistryDigest(config, root, gateDir, excludedDeps.files, excludedDeps.dirs, excludedDeps.survivingTrackedDirs, excludedDeps.candidateDirs, true, nonDepDirPlan, survivingTrackedFiles, C, runtimeMounts.mountedEnvCopyPath);

        if (postGateRegistry !== pub.controls.registry) {
            return {
                ok: false,
                failures: ['installed dependency snapshot in isolated gate checkout changed during gate execution; refusing gate receipt'],
            };
        }

        return {
            ok: true,
            receipt: {
                candidate: C,
                tree,
                parents: [pub.B, pub.H],
                controls: { ...pub.controls, registry: postGateRegistry },
                oracle: digestOfJson({ gate: config.gate, baseRef: pub.baseRef, topicRef: pub.topicRef }),
                observations,
            },
        };
    } finally {
        removePrivateDir(gateDir);
        removePrivateDir(gateTmp);
    }
}

/**
 * Finds pending tasks or outstanding obligations that cannot be bypassed via `--skip-rest`:
 * any pending independent review/audit task, any pending task covering a Critical requirement,
 * any pending generated repair/verification job, any pending `REMEDIATION` required by open
 * auto-fix findings (such as a confirmed routine High from a completed audit), or missing
 * Critical proofs (AU-5).
 */
function unskippablePendingTasks(
    punchList: PunchList,
    run: PunchListRun,
    pendingTasks: readonly TaskRun[],
    riskBar: RiskBar,
    missingCriticalProof?: string | null,
): string[] {
    const criticalReqs = new Set((punchList.requirements ?? []).filter((req) => req.severity === 'critical').map((req) => req.id));
    const openAutoFix = settledFindings(punchList, run, { requireCriticalProof: true }).filter((finding) => finding.status === 'open' && autoFix(finding, riskBar));
    const blocked: string[] = [];

    for (const taskRun of pendingTasks) {
        if (taskRun.repairJobId !== undefined) {
            blocked.push(`${taskRun.id} (bounded repair job ${taskRun.repairJobId})`);
            continue;
        }

        if (taskRun.repairVerifyOf !== undefined) {
            blocked.push(`${taskRun.id} (independent repair verification for ${taskRun.repairVerifyOf})`);
            continue;
        }

        const def = punchList.tasks.find((item) => item.id === taskRun.id);

        if (def === undefined) continue;

        if (MANDATORY_REVIEW_MODES.has(def.mode)) {
            blocked.push(`${def.id} (${def.mode})`);
            continue;
        }

        if ((def.covers ?? []).some((reqId) => criticalReqs.has(reqId))) {
            blocked.push(`${def.id} (covers critical requirement)`);
            continue;
        }

        if (def.mode === 'REMEDIATION' && openAutoFix.length > 0) {
            const ids = openAutoFix.map((finding) => finding.id ?? finding.title).slice(0, 4).join(', ');

            blocked.push(`${def.id} (REMEDIATION required by unresolved auto-fix findings: ${ids})`);
            continue;
        }

        if (missingCriticalProof !== undefined && missingCriticalProof !== null && (def.covers ?? []).length > 0) {
            blocked.push(`${def.id} (required for missing Critical proof)`);
        }
    }

    if (blocked.length === 0 && openAutoFix.length > 0) {
        const ids = openAutoFix.map((finding) => finding.id ?? finding.title).slice(0, 4).join(', ');

        blocked.push(`unresolved auto-fix findings (${ids}) require remediation before --skip-rest`);
    }

    return blocked;
}

/**
 * Single authoritative publisher for both automatic (`finishPunchList`) and explicit operator
 * (`mergeHeldBranch`, CLI `lad resume --merge`, watch `/api/continue`) publication paths.
 */
export async function publish(
    lease: RepositoryLease,
    context: RunContext,
    intent: PublicationIntent,
    hooks: PublicationHooks = {},
): Promise<PublicationResult> {
    ensureLeaseValid(lease, context.root);

    const { git, store, config, root } = context;
    const { state, run, occurrence, punchList, by, deleteTopic, skipRest, unresolvedCritical } = intent;

    // Step 0: Reconcile any prior interrupted publication first.
    const reconciled = await reconcile(lease, context, state, hooks);

    if (reconciled.recoveryHold !== null) {
        return { outcome: 'recovery', publication: run.publication ?? null, message: reconciled.recoveryHold };
    }

    if (run.status === 'merged' && run.publication != null && (run.publication.phase === 'published' || run.publication.phase === 'no-change' || run.publication.phase === 'external')) {
        return {
            outcome: run.publication.phase === 'external' ? 'external' : 'published',
            publication: run.publication,
            message: null,
        };
    }

    // AU-58: Verification recovery holds require explicit recovery; never authorize publication over one.
    if (run.recoveryHold != null) {
        return {
            outcome: 'recovery',
            publication: run.publication ?? null,
            conflict: true,
            message: `occurrence ${occurrence} (${run.id}) is under a verification recovery hold (${run.recoveryHold.reason}); recover checkout state and complete verification before publishing.`,
        };
    }

    // Step 1: Validate early-merge (--skip-rest) and ordinary-merge preconditions BEFORE any state mutation.
    // AU-64: When replying to (or resuming) a candidate-bound Critical decision that ALREADY admitted
    // a valid `--skip-rest` set, preserve and revalidate that exact admitted skip intent!
    const skipKeys: TaskKey[] = [];
    const activeAdmittedSkipPub = run.publication != null
        && (run.publication.phase === 'decision' || run.publication.phase === 'authorized')
        && (run.publication.skip?.length ?? 0) > 0
        ? run.publication
        : null;
    const resumingAdmittedSkip = activeAdmittedSkipPub !== null && run.status === 'held' && (intent.reply != null || skipRest);

    if (resumingAdmittedSkip) {
        const admittedIds = new Set(activeAdmittedSkipPub.skip.map((key) => key[2]));
        const startedUnfinished = run.tasks.filter((task) => task.status !== 'done' && (task.status !== 'pending' || task.sessionId !== null || task.turns > 0));

        if (startedUnfinished.length > 0) {
            return { outcome: 'rejected', publication: null, conflict: true, message: `${startedUnfinished.map((task) => task.id).join(', ')} started and is not done; cannot complete admitted skip-rest decision.` };
        }

        const pending = run.tasks.filter((task) => task.status === 'pending');
        const newlyAddedNotAdmitted = pending.filter((task) => !admittedIds.has(task.id));

        if (newlyAddedNotAdmitted.length > 0) {
            return {
                outcome: 'rejected',
                publication: null,
                conflict: true,
                message: `pending task(s) ${newlyAddedNotAdmitted.map((task) => task.id).join(', ')} were not part of the admitted skip-rest decision; re-submit --skip-rest to revalidate.`,
            };
        }

        const effectiveBar = state.riskBar ?? config.risk;
        const unskippable = unskippablePendingTasks(punchList, run, pending, effectiveBar, intent.missingCriticalProof);

        if (unskippable.length > 0) {
            return { outcome: 'rejected', publication: null, conflict: true, message: `cannot skip mandatory review, remediation, or critical check tasks with --skip-rest: ${unskippable.join(', ')}` };
        }

        for (const task of pending) {
            skipKeys.push([state.runId, occurrence, task.id]);
        }
    } else if (skipRest) {
        if (state.status !== 'stopped' && state.status !== 'paused') {
            return { outcome: 'rejected', publication: null, message: 'Only a stopped or paused run can merge with --skip-rest.' };
        }

        if (run.status !== 'running') {
            return { outcome: 'rejected', publication: null, message: 'The stopped run has no punch list in progress to merge.' };
        }

        const startedUnfinished = run.tasks.filter((task) => task.status !== 'done' && (task.status !== 'pending' || task.sessionId !== null || task.turns > 0));

        if (startedUnfinished.length > 0) {
            return { outcome: 'rejected', publication: null, message: `${startedUnfinished.map((task) => task.id).join(', ')} started and is not done. Resume the run until it is done, then merge.` };
        }

        const pending = run.tasks.filter((task) => task.status === 'pending');
        const effectiveBar = state.riskBar ?? config.risk;
        const unskippable = unskippablePendingTasks(punchList, run, pending, effectiveBar, intent.missingCriticalProof);

        if (unskippable.length > 0) {
            return { outcome: 'rejected', publication: null, message: `cannot skip mandatory review, remediation, or critical check tasks with --skip-rest: ${unskippable.join(', ')}` };
        }

        for (const task of pending) {
            skipKeys.push([state.runId, occurrence, task.id]);
        }
    } else {
        if (by === 'operator' && (state.status !== 'held' || run.status !== 'held')) {
            return { outcome: 'rejected', publication: null, message: 'Only a held run has a branch to merge.' };
        }

        // AU-58: Ordinary merge requires every task in the occurrence to be `done`.
        const unfinished = run.tasks.filter((task) => task.status !== 'done');

        if (unfinished.length > 0) {
            return {
                outcome: 'rejected',
                publication: null,
                conflict: true,
                message: `cannot publish ${run.id} via ordinary merge while tasks remain unfinished (${unfinished.map((task) => `${task.id}: ${task.status}`).join(', ')}); complete all tasks first.`,
            };
        }
    }

    // Step 2: Validate destination/source refs, main prohibition, clean tree, worktrees, and Git markers.
    const baseRef = fullLocalRef(run.base);
    const topicRef = fullLocalRef(run.branch);
    const baseSymbolic = git.symbolicRef(baseRef);

    if (baseRef === 'refs/heads/main' || run.base === 'main' || baseSymbolic === 'refs/heads/main') {
        return { outcome: 'rejected', publication: null, message: 'LAD Stack never publishes directly into refs/heads/main; merge main manually after review.' };
    }

    if (topicRef === baseRef) {
        return { outcome: 'rejected', publication: null, message: `${run.id} ran on ${run.base}, so it has no branch to merge.` };
    }

    if (!git.isDirectLocalBranch(baseRef)) {
        return { outcome: 'rejected', publication: null, message: `${baseRef} is not an eligible direct local branch ref.` };
    }

    if (!git.isDirectLocalBranch(topicRef)) {
        return { outcome: 'rejected', publication: null, message: `${run.branch} doesn't exist. Merge its last commit into ${run.base} yourself, then run lad resume.` };
    }

    const op = git.inProgressOperation();

    if (op !== null) {
        return { outcome: 'rejected', publication: null, message: `the repository has an in-progress Git operation (${op}); finish or abort it first.` };
    }

    if (git.dirtyPaths().length > 0) {
        return { outcome: 'rejected', publication: null, message: `The working tree isn't clean, so the runner can't merge ${run.branch}. Keep or discard the changes yourself first.` };
    }

    const foreignBase = foreignCheckoutOf(git, root, baseRef);

    if (foreignBase !== null) {
        return { outcome: 'rejected', publication: null, message: `${run.base} is checked out in another worktree (${foreignBase}); LAD refuses to mutate a foreign checkout.` };
    }

    if (deleteTopic) {
        const foreignTopic = foreignCheckoutOf(git, root, topicRef);

        if (foreignTopic !== null) {
            return { outcome: 'rejected', publication: null, message: `${run.branch} is checked out in another worktree (${foreignTopic}); cannot delete an occupied branch.` };
        }
    }

    // Verify pinned punch list has not drifted on disk.
    try {
        loadPunchList(run);
    } catch (error) {
        return { outcome: 'rejected', publication: null, message: (error as Error).message };
    }

    const B = git.resolveExactRef(baseRef)!;
    const H = git.resolveExactRef(topicRef)!;
    const lastAdmittedH = run.tasks.findLast((task) => task.status === 'done' && task.endCommit !== null)?.endCommit ?? null;

    // Enforce exact admitted topic tip H on EVERY publication path, including --skip-rest.
    if (lastAdmittedH !== null && H !== lastAdmittedH) {
        return { outcome: 'rejected', publication: null, message: `${run.branch} moved from last admitted commit ${lastAdmittedH.slice(0, 8)} to ${H.slice(0, 8)}; re-admit the branch before publishing.` };
    }

    if (lastAdmittedH === null && H !== B) {
        return { outcome: 'rejected', publication: null, message: `${run.branch} has commits at ${H.slice(0, 8)} with no admitted task commit; re-admit before publishing.` };
    }

    // Check missing mandatory Critical proof BEFORE any contained-tip shortcut (AU-9).
    if (intent.missingCriticalProof !== undefined && intent.missingCriticalProof !== null) {
        run.status = 'held';
        state.status = 'held';
        state.reason = intent.missingCriticalProof;
        state.revision = (state.revision ?? 0) + 1;
        store.save(state);

        return { outcome: 'held-policy', publication: run.publication ?? null, message: intent.missingCriticalProof };
    }

    // PL-1 R-1: Reject any publication (including no-change) if pinned admission authority has drifted.
    if (run.authoritySnapshot !== undefined) {
        const authorityCheck = verifyAuthoritySnapshot(root, punchList, config, run.authoritySnapshot);

        if (!authorityCheck.ok) {
            const driftedPaths = authorityCheck.drifted.map((entry) => entry.logicalPath).join(', ');

            return {
                outcome: 'rejected',
                publication: null,
                conflict: true,
                message: `pinned authority drifted before publication (${driftedPaths}); re-admit the updated authority to create a new revision`,
            };
        }
    }

    if (git.isAncestor(H, B)) {
        const isNoChange = run.tasks.every((task) => task.startCommit === null || task.endCommit === null || task.startCommit === task.endCommit);

        // AU-57: Unresolved Critical findings MUST be explicitly decided (Accept/Fix) BEFORE
        // no-change or contained-tip completion can ever mark the occurrence merged!
        if (unresolvedCritical.length > 0) {
            const controls = buildControlVersion(run, punchList, config, root, (run.publication?.controls.generation ?? 0) + 1, B);
            const existingPub = run.publication ?? null;
            const canReuseNoChange = existingPub !== null
                && (existingPub.phase === 'decision' || existingPub.phase === 'authorized')
                && existingPub.B === B
                && existingPub.H === H
                && existingPub.C === B
                && sameControlVersion(existingPub.controls, controls);
            const pub: Publication = canReuseNoChange && existingPub !== null
                ? {
                    ...existingPub,
                    by,
                    deleteTopic: existingPub.deleteTopic || deleteTopic,
                    skip: skipKeys.length > 0 ? skipKeys : existingPub.skip,
                }
                : {
                    id: `${state.runId}-${occurrence}-${randomUUID().slice(0, 8)}`,
                    revision: (state.revision ?? 0) + 1,
                    run: state.runId,
                    occurrence,
                    baseRef,
                    topicRef,
                    B,
                    H,
                    C: B,
                    controls,
                    gate: null,
                    group: null,
                    authorization: null,
                    skip: skipKeys,
                    deleteTopic,
                    after: run.after,
                    checkout: null,
                    phase: 'decision',
                    by,
                    reason: null,
                    replies: {},
                    admittedRepairs: existingPub?.admittedRepairs ?? [],
                    cleanupDone: false,
                };
            const groupDigest = computeGroupDigest({
                run: state.runId,
                occurrence,
                B,
                H,
                C: B,
                controls: pub.controls,
                subjectKeys: unresolvedCritical.map((entry) => entry.subjectKey),
            });

            if (pub.group !== groupDigest) {
                pub.group = groupDigest;
                pub.authorization = null;
                pub.replies = {};
                pub.revision = (state.revision ?? 0) + 1;
                state.revision = pub.revision;
            }

            const pendingGroup: PendingCriticalGroup = {
                run: state.runId,
                occurrence,
                revision: pub.revision,
                B,
                H,
                C: B,
                group: groupDigest,
                controls: pub.controls,
                subjects: attachPriorCriticalDecisions(unresolvedCritical, run),
            };

            run.pendingCritical = pendingGroup;
            pub.phase = 'decision';
            run.publication = pub;
            store.save(state);
            await hooks.beforeDecision?.(pub);

            const reply = intent.reply ?? null;

            if (reply === null) {
                run.status = 'held';
                state.status = 'held';
                pub.reason = [
                    `${run.branch} made no new commits beyond ${run.base} (${B.slice(0, 8)}), but left ${unresolvedCritical.length === 1 ? 'a critical finding' : `${unresolvedCritical.length} critical findings`} open, so the runner did not complete it:`,
                    ...unresolvedCritical.map((item) => `- ${item.title} (${item.location}${item.disputed ? '; the remediation disputes it' : ''}) [${item.findingId}]`),
                    `Submit one candidate-bound Accept/Fix disposition for group ${groupDigest.slice(0, 12)} (revision ${pub.revision}) via lad resume --merge --dispositions <file> or lad watch.`,
                ].join('\n');
                state.reason = pub.reason;
                store.save(state);

                return { outcome: 'held-decision', publication: pub, message: pub.reason };
            }

            const verdict = evaluateGroupReply(pub, pendingGroup, reply, intent.actor ?? 'operator');

            if (!verdict.ok) {
                return { outcome: 'rejected', publication: pub, message: verdict.message, conflict: verdict.conflict };
            }

            pub.replies = { ...(pub.replies ?? {}), [verdict.receipt.requestId]: verdict.receipt };
            recordPriorCriticalDecisions(run, B, verdict.receipt);

            if (verdict.receipt.outcome === 'repair') {
                pub.phase = 'repair';
                const newlyAdmitted: CriticalSubjectCard[] = [];
                const admitted = new Set(pub.admittedRepairs ?? []);

                for (const subject of verdict.fixSubjects) {
                    const repairKey = `${pendingGroup.group}:${subject.subjectKey}`;

                    if (!admitted.has(repairKey)) {
                        admitted.add(repairKey);
                        newlyAdmitted.push(subject);
                    }
                }

                pub.admittedRepairs = [...admitted];

                const jobId = `repair-${sha256Hex(canonicalJson({ group: pendingGroup.group, fixed: verdict.receipt.fixed })).slice(0, 10)}`;
                const verifyTaskId = `${jobId}-audit`;

                if (pub.repairJob?.id !== jobId) {
                    const originVendors = new Set<string>();

                    for (const subject of verdict.fixSubjects) {
                        const originRun = run.tasks.find((entry) => entry.id === subject.task);
                        const vendor = originRun === undefined ? undefined : findProfile(originRun.profile)?.vendor;

                        if (vendor !== undefined) originVendors.add(vendor);
                    }

                    const repairProfile = chooseIndependentProfile(originVendors, config);
                    const repairVendor = findProfile(repairProfile)?.vendor;
                    const verifyProfile = chooseIndependentProfile(new Set(repairVendor === undefined ? [] : [repairVendor]), config);

                    if (!run.tasks.some((entry) => entry.repairJobId === jobId)) {
                        run.tasks.push(
                            createRepairTaskRun(jobId, repairProfile, config, { repairJobId: jobId, repairSubjects: verdict.fixSubjects }),
                            createRepairTaskRun(verifyTaskId, verifyProfile, config, { repairVerifyOf: jobId }),
                        );
                    }

                    pub.repairJob = {
                        id: jobId, group: pendingGroup.group, taskId: jobId, verifyTaskId,
                        subjects: verdict.fixSubjects, admittedAt: verdict.receipt.at, status: 'pending',
                    };
                }

                run.pendingCritical = null;
                run.status = 'running';
                state.status = 'stopped';
                pub.reason = `queued bounded repair job ${jobId} for ${verdict.fixSubjects.map((s) => s.findingId).join(', ')}`;
                state.reason = pub.reason;
                state.revision = (state.revision ?? 0) + 1;
                queuePendingEvents(state, [{
                    eventId: `pub:${pub.id}:reply:${verdict.receipt.requestId}`,
                    type: 'publication.decision',
                    occurrence,
                    punchList: run.id,
                    candidate: B,
                    group: pendingGroup.group,
                    repairJobId: jobId,
                    receipt: verdict.receipt,
                }]);
                store.save(state);
                await hooks.afterDecision?.(pub);
                flushPendingEvents(store, state);

                return {
                    outcome: 'repair-requested',
                    publication: pub,
                    message: state.reason,
                    fixSubjects: newlyAdmitted,
                    replyReceipt: verdict.receipt,
                };
            }

            if (isNoChange) {
                run.noChangeCompleted = true;
            } else {
                run.externalIntegration = { commit: B, detectedAt: new Date().toISOString() };
            }

            const containedId = pub.id;

            markFinalSkips(run, skipKeys, H);
            run.status = 'merged';
            run.pendingCritical = null;
            pub.phase = isNoChange ? 'no-change' : 'external';
            pub.cleanupDone = true;
            pub.reason = null;
            state.revision = (state.revision ?? 0) + 1;
            queuePendingEvents(state, [
                {
                    eventId: `pub:${pub.id}:reply:${verdict.receipt.requestId}`,
                    type: 'publication.decision',
                    occurrence,
                    punchList: run.id,
                    candidate: B,
                    group: pendingGroup.group,
                    receipt: verdict.receipt,
                },
                ...buildFinalSkipEvents(run, containedId, skipKeys),
                {
                    eventId: `pub:${state.runId}:${occurrence}:contained:${H}`,
                    type: 'punchList.merged',
                    occurrence,
                    punchList: run.id,
                    into: run.base,
                    commit: B,
                    by: isNoChange ? by : 'external',
                    noChange: isNoChange,
                },
            ]);
            store.save(state);
            await hooks.afterDecision?.(pub);
            flushPendingEvents(store, state);

            return {
                outcome: isNoChange ? 'published' : 'external',
                publication: pub,
                message: null,
                replyReceipt: verdict.receipt,
            };
        }

        if (isNoChange) {
            run.noChangeCompleted = true;
        } else {
            run.externalIntegration = { commit: B, detectedAt: new Date().toISOString() };
        }

        const containedId = `${state.runId}-${occurrence}-contained-${H.slice(0, 12)}`;

        markFinalSkips(run, skipKeys, H);
        run.status = 'merged';
        run.pendingCritical = null;
        state.revision = (state.revision ?? 0) + 1;
        queuePendingEvents(state, [
            ...buildFinalSkipEvents(run, containedId, skipKeys),
            {
                eventId: `pub:${state.runId}:${occurrence}:contained:${H}`,
                type: 'punchList.merged',
                occurrence,
                punchList: run.id,
                into: run.base,
                commit: B,
                by: isNoChange ? by : 'external',
                noChange: isNoChange,
            },
        ]);
        store.save(state);
        flushPendingEvents(store, state);

        return { outcome: isNoChange ? 'published' : 'external', publication: null, message: null };
    }

    // Exclusive repair phase guard (AU-6): once Fix admitted a repair job, no fresh Accept/Fix reply
    // can replace it until the repair job completes and produces a new candidate C'.
    const activePub = run.publication ?? null;

    if (activePub !== null && activePub.phase === 'repair' && activePub.repairJob?.status === 'pending') {
        if (intent.reply !== undefined && intent.reply !== null) {
            const validated = validateGroupReplyShape(intent.reply);

            if (validated.ok) {
                const existing = activePub.replies?.[validated.reply.requestId];

                if (existing !== undefined && existing.replyDigest === canonicalReplyDigest(validated.reply)) {
                    return {
                        outcome: 'repair-requested',
                        publication: activePub,
                        message: activePub.reason ?? state.reason ?? 'Bounded repair job already queued.',
                        fixSubjects: [],
                        replyReceipt: existing,
                    };
                }
            }
        }

        return {
            outcome: 'rejected',
            publication: activePub,
            conflict: true,
            message: `publication is in exclusive repair phase for job ${activePub.repairJob.id}; complete and independently verify the repair before deciding on the resulting candidate`,
        };
    }

    // PL-1 R-1: Reject publication immediately if pinned admission authority has drifted.
    if (run.authoritySnapshot !== undefined) {
        const authorityCheck = verifyAuthoritySnapshot(root, punchList, config, run.authoritySnapshot);

        if (!authorityCheck.ok) {
            const driftedPaths = authorityCheck.drifted.map((entry) => entry.logicalPath).join(', ');

            return {
                outcome: 'rejected',
                publication: null,
                conflict: true,
                message: `pinned authority drifted before publication (${driftedPaths}); re-admit the updated authority to create a new revision`,
            };
        }
    }

    const existingPub = run.publication ?? null;

    // Short-circuit valid Fix dispositions on an unchanged (B, H) pending Critical group BEFORE
    // re-building or re-gating a merge candidate: Fix discards the candidate to run bounded repair
    // (which will build and gate a fresh candidate C' afterward), whereas Accept still requires full
    // ControlVersion + gate-receipt parity below.
    if (
        intent.reply !== undefined
        && intent.reply !== null
        && run.pendingCritical !== undefined
        && run.pendingCritical !== null
        && run.pendingCritical.B === B
        && run.pendingCritical.H === H
        && unresolvedCritical.length > 0
    ) {
        const shaped = validateGroupReplyShape(intent.reply);

        if (shaped.ok && shaped.reply.decisions.some((decision) => decision.choice === 'Fix')) {
            const pendingGroup = run.pendingCritical;
            const fixPub: Publication = existingPub !== null && existingPub.B === B && existingPub.H === H
                ? {
                    ...existingPub,
                    C: pendingGroup.C,
                    revision: pendingGroup.revision,
                    group: pendingGroup.group,
                    by,
                    deleteTopic: existingPub.deleteTopic || deleteTopic,
                    skip: skipKeys.length > 0 ? skipKeys : existingPub.skip,
                }
                : {
                    id: `${state.runId}-${occurrence}-${randomUUID().slice(0, 8)}`,
                    revision: pendingGroup.revision,
                    run: state.runId,
                    occurrence,
                    baseRef,
                    topicRef,
                    B,
                    H,
                    C: pendingGroup.C,
                    controls: pendingGroup.controls,
                    gate: null,
                    group: pendingGroup.group,
                    authorization: null,
                    skip: skipKeys,
                    deleteTopic,
                    after: run.after,
                    checkout: null,
                    phase: 'decision',
                    by,
                    reason: null,
                    replies: {},
                    admittedRepairs: existingPub?.admittedRepairs ?? [],
                    cleanupDone: false,
                };
            const verdict = evaluateGroupReply(fixPub, pendingGroup, intent.reply, intent.actor ?? 'operator');

            if (verdict.ok && verdict.receipt.outcome === 'repair') {
                if (existingPub !== null && (existingPub.id !== fixPub.id || existingPub.phase === 'building' || existingPub.phase === 'testing')) {
                    git.deleteInternalRef(pendingRefFor(existingPub.id));
                    sweepPublicationDir(store.directory, existingPub.id);
                }

                fixPub.replies = { ...(fixPub.replies ?? {}), [verdict.receipt.requestId]: verdict.receipt };
                recordPriorCriticalDecisions(run, pendingGroup.C, verdict.receipt);
                fixPub.phase = 'repair';
                const newlyAdmitted: CriticalSubjectCard[] = [];
                const admitted = new Set(fixPub.admittedRepairs ?? []);

                for (const subject of verdict.fixSubjects) {
                    const repairKey = `${pendingGroup.group}:${subject.subjectKey}`;

                    if (!admitted.has(repairKey)) {
                        admitted.add(repairKey);
                        newlyAdmitted.push(subject);
                    }
                }

                fixPub.admittedRepairs = [...admitted];

                const jobId = `repair-${sha256Hex(canonicalJson({ group: pendingGroup.group, fixed: verdict.receipt.fixed })).slice(0, 10)}`;
                const verifyTaskId = `${jobId}-audit`;

                if (fixPub.repairJob?.id !== jobId) {
                    const originVendors = new Set<string>();

                    for (const subject of verdict.fixSubjects) {
                        const originRun = run.tasks.find((entry) => entry.id === subject.task);
                        const vendor = originRun === undefined ? undefined : findProfile(originRun.profile)?.vendor;

                        if (vendor !== undefined) originVendors.add(vendor);
                    }

                    const repairProfile = chooseIndependentProfile(originVendors, config);
                    const repairVendor = findProfile(repairProfile)?.vendor;
                    const verifyProfile = chooseIndependentProfile(new Set(repairVendor === undefined ? [] : [repairVendor]), config);

                    if (!run.tasks.some((entry) => entry.repairJobId === jobId)) {
                        run.tasks.push(
                            createRepairTaskRun(jobId, repairProfile, config, {
                                repairJobId: jobId,
                                repairSubjects: verdict.fixSubjects,
                            }),
                            createRepairTaskRun(verifyTaskId, verifyProfile, config, {
                                repairVerifyOf: jobId,
                            }),
                        );
                    }

                    fixPub.repairJob = {
                        id: jobId,
                        group: pendingGroup.group,
                        taskId: jobId,
                        verifyTaskId,
                        subjects: verdict.fixSubjects,
                        admittedAt: verdict.receipt.at,
                        status: 'pending',
                    };
                }

                run.publication = fixPub;
                run.pendingCritical = null;
                run.status = 'running';
                state.status = 'stopped';
                fixPub.reason = `queued bounded repair job ${jobId} for ${verdict.fixSubjects.map((s) => s.findingId).join(', ')} on candidate ${pendingGroup.C.slice(0, 8)}; run lad resume to execute and independently verify it before deciding on the new candidate`;
                state.reason = fixPub.reason;
                state.revision = (state.revision ?? 0) + 1;
                queuePendingEvents(state, [{
                    eventId: `pub:${fixPub.id}:reply:${verdict.receipt.requestId}`,
                    type: 'publication.decision',
                    occurrence,
                    punchList: run.id,
                    candidate: pendingGroup.C,
                    group: pendingGroup.group,
                    repairJobId: jobId,
                    receipt: verdict.receipt,
                }]);
                store.save(state);
                await hooks.afterDecision?.(fixPub);
                flushPendingEvents(store, state);

                return {
                    outcome: 'repair-requested',
                    publication: fixPub,
                    message: state.reason,
                    fixSubjects: newlyAdmitted,
                    replyReceipt: verdict.receipt,
                };
            }
        }
    }

    const reuseCandidate = existingPub !== null && existingPub.C !== null && git.commitExistsInOdb(existingPub.C) ? existingPub.C : undefined;
    const controls = buildControlVersion(run, punchList, config, root, (run.publication?.controls.generation ?? 0) + 1, reuseCandidate);
    const canReuseCandidate = existingPub !== null
        && (existingPub.phase === 'decision' || existingPub.phase === 'testing' || existingPub.phase === 'authorized')
        && existingPub.B === B
        && existingPub.H === H
        && existingPub.C !== null
        && existingPub.gate !== null
        && sameControlVersion(existingPub.controls, controls)
        && sameControlVersion(existingPub.gate.controls, controls)
        && git.commitExistsInOdb(existingPub.C);

    let pub: Publication;
    let C: Oid;

    if (canReuseCandidate && existingPub !== null) {
        pub = {
            ...existingPub,
            by,
            deleteTopic: existingPub.deleteTopic || deleteTopic,
            skip: skipKeys.length > 0 ? skipKeys : existingPub.skip,
        };
        C = existingPub.C!;
        git.setInternalRef(pendingRefFor(pub.id), C);
    } else {
        // Retire superseded pending pin and private directory before creating a fresh publication intent.
        if (existingPub !== null) {
            git.deleteInternalRef(pendingRefFor(existingPub.id));
            sweepPublicationDir(store.directory, existingPub.id);
        }

        const objectFormat = git.objectFormat();
        const pubId = `${state.runId}-${occurrence}-${randomUUID().slice(0, 8)}`;

        pub = {
            id: pubId,
            revision: (state.revision ?? 0) + 1,
            run: state.runId,
            occurrence,
            baseRef,
            topicRef,
            B,
            H,
            C: null,
            controls,
            gate: null,
            group: null,
            authorization: null,
            skip: skipKeys,
            deleteTopic,
            after: run.after,
            checkout: null,
            phase: 'building',
            by,
            reason: null,
            replies: {},
            admittedRepairs: existingPub?.admittedRepairs ?? [],
            cleanupDone: false,
        };

        // Journal B, H and ownership BEFORE private merge construction.
        run.publication = pub;
        state.revision = pub.revision;
        store.save(state);

        // Step 3: Build exact two-parent C in controller-owned private checkout with matching object format & clean env.
        const buildDir = join(store.directory, 'publications', pub.id, 'build');

        removePrivateDir(buildDir);
        mkdirSync(buildDir, { recursive: true });

        const authorName = gitConfigValue(root, 'user.name', 'LAD Stack');
        const authorEmail = gitConfigValue(root, 'user.email', 'lad@local');
        const init = runGitPrivate(buildDir, ['init', '--quiet', `--object-format=${objectFormat}`]);

        if (init.status !== 0) {
            sweepPublicationDir(store.directory, pub.id);
            run.publication = null;
            store.save(state);

            return { outcome: 'rejected', publication: null, message: `failed to initialize private merge checkout: ${init.stderr.trim()}` };
        }

        const privateGit = new Git(buildDir);

        privateGit.verifyPrivateCheckout(buildDir);

        runGitPrivate(buildDir, ['config', 'user.name', authorName]);
        runGitPrivate(buildDir, ['config', 'user.email', authorEmail]);

        const fetchInputs = runGitPrivate(buildDir, ['fetch', '--no-tags', '--quiet', root, B, H]);

        if (fetchInputs.status !== 0) {
            sweepPublicationDir(store.directory, pub.id);
            run.publication = null;
            store.save(state);

            return { outcome: 'rejected', publication: null, message: `failed to fetch B and H into private checkout: ${fetchInputs.stderr.trim()}` };
        }

        const detach = runGitPrivate(buildDir, ['switch', '--quiet', '--detach', B]);

        if (detach.status !== 0) {
            sweepPublicationDir(store.directory, pub.id);
            run.publication = null;
            store.save(state);

            return { outcome: 'rejected', publication: null, message: `failed to check out B in private checkout: ${detach.stderr.trim()}` };
        }

        hooks.beforePrivateMerge?.(buildDir);

        const merge = privateGit.mergeNoFastForward(H, mergeMessage(run, punchList), {
            beforeAbort: hooks.beforePrivateMergeAbort,
        });

        if (!merge.merged) {
            let quarantinedPath: string | undefined;

            if (hooks.corruptPrivateMergeCleanup !== undefined) {
                hooks.corruptPrivateMergeCleanup(buildDir);
            }

            const residualMergeHead = existsSync(join(privateGit.gitDir(), 'MERGE_HEAD'));
            const residualDirty = privateGit.dirtyPaths().length > 0;
            const cleanupFailed = merge.aborted === false || residualMergeHead || residualDirty;

            if (cleanupFailed) {
                quarantinedPath = quarantinePrivateDir(store.directory, pub.id, buildDir);
            } else {
                sweepPublicationDir(store.directory, pub.id);
            }

            run.publication = null;
            state.revision = (state.revision ?? 0) + 1;
            store.save(state);

            const prefix = by === 'operator'
                ? `Merging ${run.branch} into ${run.base} conflicted, so the runner stopped the merge and changed nothing. Settle the conflict yourself, then run lad resume.`
                : `merging ${run.branch} into ${run.base} conflicted, so the runner aborted the merge. ${run.base} changed during the run; settle it yourself, then run lad resume.`;
            const suffix = quarantinedPath === undefined ? '' : `\nPrivate merge cleanup failed${merge.abortDetail ? ` (${merge.abortDetail})` : ''}; quarantined at ${quarantinedPath}.`;

            return {
                outcome: 'conflict',
                publication: null,
                message: `${prefix}${suffix}\n${merge.detail}`,
                ...(quarantinedPath === undefined ? {} : { quarantinedPath }),
            };
        }

        C = privateGit.head();
        const parents = privateGit.parentsOf(C);

        if (parents.length !== 2 || parents[0] !== B || parents[1] !== H) {
            sweepPublicationDir(store.directory, pub.id);
            run.publication = null;
            store.save(state);

            return { outcome: 'rejected', publication: null, message: `constructed merge commit ${C.slice(0, 8)} does not have exact parents [${B.slice(0, 8)}, ${H.slice(0, 8)}]` };
        }

        // Transfer C and reachable objects from private ODB into destination ODB and pin under refs/lad/pending/<id>.
        pub.C = C;
        await hooks.beforePin?.(pub, buildDir);

        const transfer = git.fetchCommitFrom(buildDir, C);

        removePrivateDir(buildDir);

        if (!transfer.ok || !git.commitExistsInOdb(C)) {
            sweepPublicationDir(store.directory, pub.id);
            run.publication = null;
            store.save(state);

            return { outcome: 'rejected', publication: null, message: `failed to import candidate ${C.slice(0, 8)} into destination object database: ${transfer.stderr}` };
        }

        const destParents = git.parentsOf(C);

        if (destParents.length !== 2 || destParents[0] !== B || destParents[1] !== H) {
            sweepPublicationDir(store.directory, pub.id);
            run.publication = null;
            store.save(state);

            return { outcome: 'rejected', publication: null, message: `imported candidate ${C.slice(0, 8)} parents mismatch in destination ODB` };
        }

        await hooks.afterTransferBeforePin?.(pub);

        git.setInternalRef(pendingRefFor(pub.id), C);
        // AU-11: Bind controls.registry strictly relative to exact candidate commit `C` (independent of
        // which branch `root` happens to have checked out) before persisting testing phase and gating!
        pub.controls = buildControlVersion(run, punchList, config, root, pub.controls.generation, C);
        pub.phase = 'testing';
        store.save(state);
        await hooks.afterPin?.(pub);

        // Step 4: Run complete integration gate on exact C (always, even when tree(C) === tree(H)).
        const gateOutcome = await runGateOnCandidate(context, run.id, pub, C, objectFormat, hooks);

        if (!gateOutcome.ok) {
            git.deleteInternalRef(pendingRefFor(pub.id));
            sweepPublicationDir(store.directory, pub.id);
            run.publication = null;
            state.revision = (state.revision ?? 0) + 1;
            store.save(state);

            return {
                outcome: 'gate-failed',
                publication: null,
                message: `the done gate fails on candidate ${C.slice(0, 8)} (${run.branch} merged into ${run.base}); ${run.base} was not modified:\n${gateOutcome.failures.join('\n')}`,
            };
        }

        pub.gate = gateOutcome.receipt;
        store.save(state);
        await hooks.afterGate?.(pub);
    }

    // Step 5: Grouped candidate-bound decision gate for EVERY unresolved Critical subject.
    if (unresolvedCritical.length > 0) {
        const groupDigest = computeGroupDigest({
            run: state.runId,
            occurrence,
            B,
            H,
            C,
            controls: pub.controls,
            subjectKeys: unresolvedCritical.map((entry) => entry.subjectKey),
        });

        if (pub.group !== groupDigest) {
            pub.group = groupDigest;
            pub.authorization = null;
            pub.replies = {};
            pub.revision = (state.revision ?? 0) + 1;
            state.revision = pub.revision;
        }

        const pendingGroup: PendingCriticalGroup = {
            run: state.runId,
            occurrence,
            revision: pub.revision,
            B,
            H,
            C,
            group: groupDigest,
            controls: pub.controls,
            subjects: attachPriorCriticalDecisions(unresolvedCritical, run),
        };

        run.pendingCritical = pendingGroup;
        pub.phase = 'decision';
        run.publication = pub;
        store.save(state);
        await hooks.beforeDecision?.(pub);

        const reply = intent.reply ?? null;

        if (reply === null) {
            run.status = 'held';
            state.status = 'held';
            const lines = [
                `${run.branch} is tested at candidate ${C.slice(0, 8)}, and left ${unresolvedCritical.length === 1 ? 'a critical finding' : `${unresolvedCritical.length} critical findings`} open, so the runner did not merge it:`,
                ...unresolvedCritical.map((item) => `- ${item.title} (${item.location}${item.disputed ? '; the remediation disputes it' : ''}) [${item.findingId}]${item.affects ? ` — Affects: ${item.affects}` : ''}${item.trigger ? ` Trigger: ${item.trigger}` : ''}`),
                `Submit one candidate-bound Accept/Fix disposition for group ${groupDigest.slice(0, 12)} (revision ${pub.revision}) via lad resume --merge --dispositions <file> or lad watch.`,
            ];

            pub.reason = lines.join('\n');
            state.reason = pub.reason;
            store.save(state);

            return { outcome: 'held-decision', publication: pub, message: pub.reason };
        }

        const verdict = evaluateGroupReply(pub, pendingGroup, reply, intent.actor ?? 'operator');

        if (!verdict.ok) {
            return {
                outcome: 'rejected',
                publication: pub,
                message: verdict.message,
                conflict: verdict.conflict,
            };
        }

        pub.replies = { ...(pub.replies ?? {}), [verdict.receipt.requestId]: verdict.receipt };
        recordPriorCriticalDecisions(run, C, verdict.receipt);

        if (verdict.receipt.outcome === 'repair') {
            // Persist the Fix receipt, exclusive `repair` phase, bounded repair job, and generated
            // repair/verification tasks in ONE single atomic state snapshot (AU-6).
            pub.phase = 'repair';
            const newlyAdmitted: CriticalSubjectCard[] = [];
            const admitted = new Set(pub.admittedRepairs ?? []);

            for (const subject of verdict.fixSubjects) {
                const repairKey = `${pendingGroup.group}:${subject.subjectKey}`;

                if (!admitted.has(repairKey)) {
                    admitted.add(repairKey);
                    newlyAdmitted.push(subject);
                }
            }

            pub.admittedRepairs = [...admitted];

            const jobId = `repair-${sha256Hex(canonicalJson({ group: pendingGroup.group, fixed: verdict.receipt.fixed })).slice(0, 10)}`;
            const verifyTaskId = `${jobId}-audit`;

            if (pub.repairJob?.id !== jobId) {
                const originVendors = new Set<string>();

                for (const subject of verdict.fixSubjects) {
                    const originRun = run.tasks.find((entry) => entry.id === subject.task);
                    const vendor = originRun === undefined ? undefined : findProfile(originRun.profile)?.vendor;

                    if (vendor !== undefined) originVendors.add(vendor);
                }

                const repairProfile = chooseIndependentProfile(originVendors, config);
                const repairVendor = findProfile(repairProfile)?.vendor;
                const verifyProfile = chooseIndependentProfile(new Set(repairVendor === undefined ? [] : [repairVendor]), config);

                if (!run.tasks.some((entry) => entry.repairJobId === jobId)) {
                    run.tasks.push(
                        createRepairTaskRun(jobId, repairProfile, config, {
                            repairJobId: jobId,
                            repairSubjects: verdict.fixSubjects,
                        }),
                        createRepairTaskRun(verifyTaskId, verifyProfile, config, {
                            repairVerifyOf: jobId,
                        }),
                    );
                }

                pub.repairJob = {
                    id: jobId,
                    group: pendingGroup.group,
                    taskId: jobId,
                    verifyTaskId,
                    subjects: verdict.fixSubjects,
                    admittedAt: verdict.receipt.at,
                    status: 'pending',
                };
            }

            run.pendingCritical = null;
            run.status = 'running';
            state.status = 'stopped';
            pub.reason = `queued bounded repair job ${jobId} for ${verdict.fixSubjects.map((s) => s.findingId).join(', ')} on candidate ${C.slice(0, 8)}; run lad resume to execute and independently verify it before deciding on the new candidate`;
            state.reason = pub.reason;
            state.revision = (state.revision ?? 0) + 1;
            queuePendingEvents(state, [{
                eventId: `pub:${pub.id}:reply:${verdict.receipt.requestId}`,
                type: 'publication.decision',
                occurrence,
                punchList: run.id,
                candidate: C,
                group: pendingGroup.group,
                repairJobId: jobId,
                receipt: verdict.receipt,
            }]);
            store.save(state);
            await hooks.afterDecision?.(pub);
            flushPendingEvents(store, state);

            return {
                outcome: 'repair-requested',
                publication: pub,
                message: state.reason,
                fixSubjects: newlyAdmitted,
                replyReceipt: verdict.receipt,
            };
        }

        queuePendingEvents(state, [{
            eventId: `pub:${pub.id}:reply:${verdict.receipt.requestId}`,
            type: 'publication.decision',
            occurrence,
            punchList: run.id,
            candidate: C,
            group: pendingGroup.group,
            receipt: verdict.receipt,
        }]);
        store.save(state);
        await hooks.afterDecision?.(pub);

        pub.authorization = digestOfJson({
            candidate: C,
            group: pendingGroup.group,
            receipt: verdict.receipt,
            controls: pub.controls,
        });
        store.save(state);
        flushPendingEvents(store, state);
    } else if (by === 'runner' && run.after === 'hold') {
        pub.phase = 'decision';
        run.status = 'held';
        run.publication = pub;
        state.status = 'held';
        state.reason = `${run.branch} is done and held for your review. Merge it into ${run.base} with the page's Merge button or lad resume --merge, or merge it yourself, then run lad resume.`;
        store.save(state);

        return { outcome: 'held-policy', publication: pub, message: state.reason };
    } else {
        pub.authorization = digestOfJson({ candidate: C, by, controls: pub.controls, after: run.after });
    }

    // Step 6: Pre-install revalidation under the same lease (authorized -> installing).
    const validateInstallPreconditions = (exclusiveBaseHolder?: string): string | null => {
        const liveB = git.resolveExactRef(baseRef);
        const liveH = git.resolveExactRef(topicRef);

        if (liveB !== B) {
            return `${run.base} moved from ${B.slice(0, 8)} to ${liveB?.slice(0, 8) ?? 'missing'} before installation; re-build and re-gate a new candidate.`;
        }

        if (liveH !== H) {
            return `${run.branch} moved from ${H.slice(0, 8)} to ${liveH?.slice(0, 8) ?? 'missing'} before installation; re-admit before publishing.`;
        }

        const liveOp = git.inProgressOperation();

        if (liveOp !== null) {
            return `repository entered an in-progress Git operation (${liveOp}) before installation; refusing installation.`;
        }

        if (exclusiveBaseHolder !== undefined) {
            const expectedHolder = realOrResolved(exclusiveBaseHolder);
            const holders = worktreesOnBranch(git, baseRef);
            const intruders = holders.filter((path) => path !== expectedHolder);

            if (intruders.length > 0) {
                return `${run.base} is checked out in a foreign worktree (${intruders[0]}); refusing installation.`;
            }

            if (holders.length !== 1 || holders[0] !== expectedHolder) {
                return `exclusive install worktree lost occupancy of ${run.base}; refusing installation.`;
            }
        } else {
            const liveForeign = foreignCheckoutOf(git, root, baseRef);

            if (liveForeign !== null) {
                return `${run.base} is checked out in a foreign worktree (${liveForeign}); refusing installation.`;
            }
        }

        if (git.dirtyPaths().length > 0) {
            return `working tree became dirty before installation; refusing installation.`;
        }

        let livePunchList: PunchList;

        try {
            livePunchList = loadPunchList(run);
        } catch (error) {
            return (error as Error).message;
        }

        if (run.authoritySnapshot !== undefined) {
            const authorityCheck = verifyAuthoritySnapshot(root, livePunchList, config, run.authoritySnapshot);

            if (!authorityCheck.ok) {
                const driftedPaths = authorityCheck.drifted.map((entry) => entry.logicalPath).join(', ');

                return `pinned authority drifted before installation (${driftedPaths}); re-admit the updated authority to create a new revision.`;
            }
        }

        const liveControls = buildControlVersion(run, livePunchList, config, root, pub.controls.generation, pub.C ?? undefined);

        if (!sameControlVersion(pub.controls, liveControls) || pub.gate === null || !sameControlVersion(pub.gate.controls, liveControls)) {
            return `control inputs (authority files, policy, deployment, registry, or execution environment) changed before installation; re-gate and re-authorize a new candidate.`;
        }

        return null;
    };

    pub.phase = 'authorized';
    store.save(state);

    const preDetachError = validateInstallPreconditions();

    if (preDetachError !== null) {
        git.deleteInternalRef(pendingRefFor(pub.id));
        sweepPublicationDir(store.directory, pub.id);
        run.publication = null;
        store.save(state);

        return { outcome: 'rejected', publication: null, conflict: true, message: preDetachError };
    }

    // Persist checkout disposition and `installing` phase BEFORE detaching or touching public refs.
    const currentBranch = git.currentBranch();
    const originalRef = currentBranch === '' ? 'HEAD' : fullLocalRef(currentBranch);

    pub.checkout = {
        path: realOrResolved(root),
        gitDir: git.gitDir(),
        originalRef,
        head: git.head(),
    };
    pub.phase = 'installing';
    store.save(state);

    // Step 7: Acquire a private locked Git worktree on destination `baseRef` BEFORE detaching
    // the delegated checkout so `baseRef` is NEVER unoccupied across the detach-to-commit barrier,
    // and execute an interactive two-phase `git update-ref --stdin` transaction that re-verifies
    // exclusive occupancy and controls AFTER `prepare: ok` and BEFORE `commit` (AU-19).
    const installWtDir = installWorktreeDirFor(store.directory, pub.id);
    const baseBranchName = baseRef.replace(/^refs\/heads\//, '');
    let tx: { ok: boolean; stderr: string; abortedByCallback?: boolean; callbackError?: unknown } = { ok: false, stderr: 'installation did not execute' };
    let barrierRejectMessage: string | null = null;
    class InstallPreconditionError extends Error {}

    releaseInstallWorktree(git, store.directory, pub.id);
    mkdirSync(join(store.directory, 'publications', pub.id), { recursive: true });

    const acquiredWt = git.addLockedBranchWorktree(installWtDir, baseBranchName, B, `lad-install-${pub.id}`);

    if (!acquiredWt.ok) {
        git.deleteInternalRef(pendingRefFor(pub.id));
        sweepPublicationDir(store.directory, pub.id);
        run.publication = null;
        store.save(state);

        return { outcome: 'rejected', publication: null, conflict: true, message: `could not acquire exclusive install worktree on ${run.base}: ${acquiredWt.stderr}` };
    }

    const headHolds: WorktreeHeadHold[] = [];

    try {
        // If the delegated checkout is currently on baseRef, cleanly detach at B while install-wt already holds baseRef.
        if (originalRef === baseRef) {
            await hooks.beforeDetach?.(pub);
            git.detachAt(B);
        }

        await hooks.beforePrepare?.(pub);

        const preCommitError = validateInstallPreconditions(installWtDir);

        if (preCommitError !== null) {
            barrierRejectMessage = preCommitError;
        } else {
            tx = await git.updateRefsTransactionInteractive([
                `verify ${topicRef} ${H}`,
                `update ${baseRef} ${C} ${B}`,
                `create ${receiptRefFor(pub.id)} ${C}`,
            ], async () => {
                // AU-19: While refs/heads/<base>.lock is held by `prepare: ok`, lock EVERY
                // non-install worktree's HEAD.lock via native Git `verify HEAD` and keep those
                // holds open until AFTER `commit` completes so no detached foreign worktree can
                // attach to `baseRef` between final occupancy check and commit!
                const lockedHeads = await git.holdOtherWorktreeHeads(installWtDir);

                if (!lockedHeads.ok) {
                    throw new InstallPreconditionError(`could not lock existing worktree HEADs for exclusive ${run.base} installation: ${lockedHeads.stderr}`);
                }

                headHolds.push(...lockedHeads.holds);

                const postLockError = validateInstallPreconditions(installWtDir);

                if (postLockError !== null) {
                    throw new InstallPreconditionError(postLockError);
                }

                await hooks.beforeCommit?.(pub);

                const postPrepareError = validateInstallPreconditions(installWtDir);

                if (postPrepareError !== null) {
                    throw new InstallPreconditionError(postPrepareError);
                }
            }, installWtDir);
        }
    } finally {
        await Promise.all(headHolds.map((hold) => hold.release()));
        releaseInstallWorktree(git, store.directory, pub.id);
    }

    if (tx.abortedByCallback === true && !(tx.callbackError instanceof InstallPreconditionError)) {
        throw tx.callbackError;
    }

    if (barrierRejectMessage !== null) {
        tryReattachDelegatedCheckout(git, root, pub);
        git.deleteInternalRef(pendingRefFor(pub.id));
        sweepPublicationDir(store.directory, pub.id);
        run.publication = null;
        store.save(state);

        return { outcome: 'rejected', publication: null, conflict: true, message: barrierRejectMessage };
    }

    if (!tx.ok) {
        tryReattachDelegatedCheckout(git, root, pub);
        git.deleteInternalRef(pendingRefFor(pub.id));
        sweepPublicationDir(store.directory, pub.id);
        run.publication = null;
        store.save(state);

        const reason = tx.abortedByCallback === true
            ? tx.stderr
            : `atomic ref transaction failed for ${run.base} (${B.slice(0, 8)} -> ${C.slice(0, 8)}): ${tx.stderr}`;

        return { outcome: 'rejected', publication: null, conflict: tx.abortedByCallback === true, message: reason };
    }

    await hooks.afterCommit?.(pub);

    // Step 8: Persist published state, final skips, and after:pause atomically FIRST, then emit idempotent events and run one-time cleanup.
    await hooks.beforeStateSave?.(pub);
    markFinalSkips(run, pub.skip, H);
    run.status = 'merged';
    run.pendingCritical = null;
    pub.phase = 'published';
    pub.reason = null;
    state.revision = (state.revision ?? 0) + 1;

    if (by === 'runner' && run.after === 'pause') {
        run.pausePending = true;
        state.status = 'paused';
        state.reason = `paused after ${run.id}. Commit any manual changes on ${run.base}, then run lad resume.`;
    }

    queuePendingEvents(state, [...buildFinalSkipEvents(run, pub.id, pub.skip), buildMergedEvent(run, pub)]);
    store.save(state);
    await hooks.afterStateSave?.(pub);
    await hooks.beforeEvent?.(pub);
    flushPendingEvents(store, state);
    context.print(`  ✓ merged ${run.branch} into ${run.base} (${C.slice(0, 8)})`);

    tryReattachDelegatedCheckout(git, root, pub);
    await hooks.beforeDeleteTopic?.(pub);
    trySafeDeleteTopic(git, pub, context);
    git.deleteInternalRef(pendingRefFor(pub.id));
    sweepPublicationDir(store.directory, pub.id);
    pub.cleanupDone = true;
    store.save(state);

    return {
        outcome: 'published',
        publication: pub,
        message: null,
        ...(intent.reply !== undefined && intent.reply !== null ? { replyReceipt: pub.replies?.[intent.reply.requestId] } : {}),
    };
}
