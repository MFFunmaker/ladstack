import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Proof } from './checks.ts';
import { compileObligations, sha256Hex } from './kernel.ts';
import type { AuthoritySnapshot, CompilationTarget, ControlVersion, CriticalSubjectCard, ExecutionProfile, Observation, PendingCriticalGroup, PriorCriticalDecision, Publication } from './kernel.ts';
import type { FindingOrigin } from './origins.ts';
import {
    atomicWriteFile,
    cleanGitEnv,
    detectGitCommonDir,
    fsyncDirectory,
    isRepositoryLocked,
    linkedWorktreePaths,
    lockedAppendJsonl,
    lockedAppendRawJsonlLine,
    readJsonlSafe,
    withFileLock,
} from './ownership.ts';
import type { SettingsLayer } from './profiles.ts';
import { isRunnable, validatePunchListText } from './punch-list.ts';
import type { After, PunchList, Task } from './punch-list.ts';
import { phaseContractForTask } from './result.ts';
import type { ReviewFinding, TaskResult } from './result.ts';
import type { RiskBar } from './risk.ts';

export type TaskStatus = 'pending' | 'running' | 'needs_input' | 'blocked' | 'failed' | 'done';
export type PunchListStatus = 'pending' | 'running' | 'held' | 'merged' | 'done' | 'abandoned';
export type RunStatus = 'running' | 'needs_input' | 'paused' | 'held' | 'blocked' | 'failed' | 'stopped' | 'done' | 'abandoned';

export function isTerminalRunStatus(status: RunStatus | string): boolean {
    return status === 'done' || status === 'abandoned';
}

export function isTerminalPunchListStatus(status: PunchListStatus | string): boolean {
    return status === 'merged' || status === 'done' || status === 'abandoned';
}

export interface Question {
    question: string;
    options: string[];
    recommendation: string | null;
    /** The index of the recommended option, or null. Questions saved before this field existed don't have it. */
    recommended?: number | null;
    /** Optional finding references tying a question to specific finding IDs (used to park rare-Critical-only questions). */
    findingRefs?: string[];
    /** True when the question asks solely for Accept/Fix disposition on the linked rare Critical finding(s). */
    dispositionOnly?: boolean;
    /** Discriminated routing kind: 'rare-critical-disposition' parks deterministically with runner-synthesized prompt; 'blocking' always blocks. */
    kind?: 'rare-critical-disposition' | 'blocking';
}

export interface ParkedQuestion {
    at: string;
    task: string;
    occurrence: number;
    questions: Question[];
    findingRefs: string[];
}

export interface TaskRun {
    id: string;
    status: TaskStatus;
    profile: string;
    /** The main agent's effort. Absent in runs saved before this field; such a task uses its profile's own effort. */
    effort?: string;
    /** The profile whose model the subagents use, or null for the main agent's model. */
    subagentProfile?: string | null;
    /** The subagents' effort, or null for the main agent's effort. */
    subagentEffort?: string | null;
    sessionId: string | null;
    startCommit: string | null;
    endCommit: string | null;
    /** Repair rounds used; the task fails after three. */
    rounds: number;
    turns: number;
    /** Positive attempt number durably allocated before independent submissions or repair jobs. Zero when skipped. */
    attempt?: number;
    result: TaskResult | null;
    /** Open questions, from the agent or from the runner's own checks. */
    questions: Question[];
    /** true when the open questions came from the runner, such as approving a package. */
    runnerQuestion: boolean;
    /** Rare-Critical-only questions parked without stalling the active run. */
    parkedQuestions?: ParkedQuestion[];
    /** Controller-owned typed list of frozen paths awaiting revert on the current retry round. */
    frozenRevertPaths?: string[];
    /** Negotiated wire contract for this task session ('v1' for legacy sessions, 'phase' for Wave 1 projections). */
    wireContract?: 'v1' | 'phase';
    /** The message the next turn sends: a repair request, an answer, or a nudge to continue. */
    nextMessage: string | null;
    /** Messages from the user that the agent has not received. The next turn sends them after nextMessage. */
    steers?: string[];
    failures: string[];
    approvedPackages: string[];
    /** Packages or install-time code the open runner question asks about. */
    pendingApproval: string[];
    /** What the runner saw when it reran tests on the start commit. Absent when it reran none, and in runs saved before this field. */
    proofs?: Proof[];
    /** true after an approval, so the next pass re-runs the checks without a new turn. */
    reverify: boolean;
    /** Why the runner marked the task done without a session, such as a post-review after a closing review that changed nothing. */
    skipped?: string;
    /** The operator's answers to the agent's questions, in order. Absent in runs saved before this field. */
    answers?: { questions: string[]; answer: string }[];
    /** For a review or an audit: where the lines that its findings name came from. Absent in runs saved before this field. */
    origins?: FindingOrigin[];
    /** Findings durably recorded by originating attempt so continuation turns never erase earlier Critical findings. */
    recordedFindings?: { attempt: number; turn: number; finding: ReviewFinding }[];
    /** Controller-issued repair job ID authorizing this task to settle specific operator-selected Critical subjects. */
    repairJobId?: string;
    /** Exact originating Critical subjects authorized for a controller-issued repair job. */
    repairSubjects?: readonly CriticalSubjectCard[];
    /** For a post-repair independent verification audit: the repair job ID whose commits it audits. */
    repairVerifyOf?: string;
    /** Registered verifier observations recorded for this task (PL-1 R-1). */
    observations?: Observation[];
    /** Durable controller-owned locked worktree holding active or unfinished writable turn state (AU-61). */
    turnWorktree?: { path: string; branch: string; preTurnHead: string; createdAt: string } | null;
    /**
     * The canonical checkout as a read-only task found it at its first turn: HEAD and the porcelain status lines.
     * Its checks then flag only the commits and changes made after that, not the operator's own work on another branch.
     */
    readOnlyBaseline?: { head: string; dirty: string[] } | null;
    /** Durable Wave 3 blind-first two-turn audit disclosure state (PL-3 R-3). */
    blindAudit?: {
        phase: 'cold_pending' | 'disclosed' | 'completed' | 'invalidated';
        attempt?: number;
        dispatchInFlight?: boolean;
        briefDigest: string;
        storyDigest: string;
        treeOid: string;
        firstTurnDigest: string | null;
        outboxSeq: number;
        statePath: string;
    } | null;
}

export interface VerificationRecoveryHold {
    kind: 'proof-restore';
    task: string;
    checkoutPath?: string | null;
    expectedBranch: string;
    expectedHead: string | null;
    observedBranch: string | null;
    observedHead: string;
    observedDirtyCount: number;
    reason: string;
    at: string;
}

export interface PunchListRunProvenance {
    repository: string;
    /** Active repository path used to open this RunStore (e.g. primary checkout after a linked worktree moved) (AU-38). */
    openedRepository?: string;
    storeDirectory: string;
    runId: string;
}

const PUNCH_LIST_RUN_PROVENANCE = new WeakMap<PunchListRun, PunchListRunProvenance>();

/**
 * Returns the durable `RunStore` provenance (`repository`, `storeDirectory`, `runId`) captured
 * when `run` was loaded via `RunStore.load()`, without mutating `run`'s serialized JSON shape (AU-34).
 */
export function punchListRunProvenance(run: PunchListRun): PunchListRunProvenance | undefined {
    return PUNCH_LIST_RUN_PROVENANCE.get(run);
}

export interface PunchListRun {
    /** Optional owning run ID when carried on the punch list run for run-scoped attribution checks. */
    runId?: string;
    file: string;
    digest: string;
    id: string;
    /** Immutable zero-based queue position of this punch list inside RunState.punchLists. */
    occurrence?: number;
    branch: string;
    base: string;
    after: After;
    status: PunchListStatus;
    tasks: TaskRun[];
    /** Durable publication state for the single pretested two-parent publisher. */
    publication?: Publication | null;
    /** Active candidate-bound grouped Critical decision screen awaiting Accept/Fix choices. */
    pendingCritical?: PendingCriticalGroup | null;
    /** Durable map of prior operator Critical dispositions keyed by canonical subjectKey across repair cycles. */
    priorCriticalDecisions?: Record<string, PriorCriticalDecision>;
    /** External integration metadata when a human integrated H outside LAD or advanced base past a LAD receipt. */
    externalIntegration?: { commit: string; detectedAt: string } | null;
    /** True when the list completed legitimately with zero new commits (`H === B`, no merge commit needed) (AU-48). */
    noChangeCompleted?: boolean;
    /** True while an `after: pause` stop for this merged list has not yet been consumed by explicit `lad resume`. */
    pausePending?: boolean;
    /** Explicit verification-recovery hold recorded when proof checkout restoration fails (AU-28, AU-58). */
    recoveryHold?: VerificationRecoveryHold | null;
    /** True while this run is executing tasks in isolated controller turn worktrees so `root` stays on the operator's branch across inter-task restarts (AU-61). */
    isolatedWorktreeMode?: boolean;
    /** Pinned authority byte snapshot captured at run admission and rechecked at dispatch, extension, and publication (PL-1 R-1). */
    authoritySnapshot?: AuthoritySnapshot;
    /** Recorded when an unfinished punch list was abandoned, preserving any archived branch ref and tip commit. */
    abandoned?: {
        at: string;
        branchAction: 'kept' | 'deleted' | 'archived' | 'none';
        archivedRef: string | null;
        tipOid: string | null;
        unmergedCommits: number;
    } | null;
}

export interface RunState {
    runId: string;
    repository: string;
    createdAt: string;
    status: RunStatus;
    reason: string | null;
    /** Timestamp when the operator abandoned this run before completion. */
    abandonedAt?: string | null;
    punchLists: PunchListRun[];
    /** Monotonic state revision incremented on durable updates. Absent in legacy runs. */
    revision?: number;
    /** Activation sequence assigned when this run became active. */
    activationSequence?: number;
    /** True when a watch disposition durably handed off remaining queued/repair work for continuation (AU-23). */
    continuationPending?: boolean;
    /** Durable replayable event intents persisted atomically with state transitions until flushed into events.jsonl (AU-47). */
    pendingEvents?: Record<string, unknown>[];
    /** Pinned risk bar captured when the run started, for historical policy attribution. */
    riskBar?: RiskBar;
    /** How many requests of the run's inbox the runner has handled. Absent means none. */
    inboxDone?: number;
    /**
     * The full path of each program the run starts, by its name (claude, codex, dcg), as lad run's preflight found
     * it. Every later turn, answer, and resume uses these, whatever PATH that process has. Absent in older runs.
     */
    programs?: Record<string, string>;
}

/**
 * A request that a person sends to a run from another process: the lad steer and lad set commands, and the lad watch page.
 * The runner that drives the run handles each request once, in order.
 */
export type InboxRequest =
    /** A message for the agent of the task that is running. now: stop the agent's turn to deliver it at once. */
    | { kind: 'steer'; text: string; now: boolean }
    /** New settings for one task (optionally occurrence-qualified), or for every task that hasn't started when task is null. */
    | { kind: 'set'; task: string | null; occurrence?: number | null; settings: SettingsLayer }
    /** Stop the run after the turn that is running. */
    | { kind: 'stop' };

export type InboxItem = InboxRequest & { at: string };

/** Legacy per-checkout state directory hashed by checkout path under an explicit or active XDG state home. */
export function checkoutStateDirectory(repository: string, stateHome = process.env['XDG_STATE_HOME'] ?? join(homedir(), '.local', 'state')): string {
    const absolute = resolve(repository);
    const hash = createHash('sha256').update(absolute).digest('hex').slice(0, 8);

    return join(stateHome, 'ladstack', `${basename(absolute)}-${hash}`);
}

/**
 * Canonical common-directory-keyed state directory shared across the primary checkout and every
 * linked worktree of the same Git repository. For a standard non-bare repo whose common directory
 * is `<primary>/.git`, this resolves to the same path as `checkoutStateDirectory(<primary>)`.
 */
export function repositoryStateDirectory(repository: string, stateHome?: string): string {
    const { commonDir, isGit } = detectGitCommonDir(repository);
    const keyPath = isGit && basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;

    return checkoutStateDirectory(keyPath, stateHome);
}

export interface TrackedUnfinishedRun {
    runId: string;
    baseDirectory: string;
    directory: string;
    status: RunStatus;
    createdAt: string;
    updatedAt: string;
}

export interface CompletedRunRecord {
    runId: string;
    baseDirectory: string;
    completedAt: string;
}

export interface RepositoryActiveRunPointer {
    runId: string;
    baseDirectory: string;
    directory: string;
    status: RunStatus;
    createdAt: string;
    updatedAt: string;
    /** Monotonic cross-tier Lamport write sequence so equal or rolled-back wall clocks never resurrect stale tiers (AU-26). */
    sequence?: number;
    knownBaseDirectories: string[];
    unfinishedRuns?: TrackedUnfinishedRun[];
    completedRuns?: CompletedRunRecord[];
}

function buildPointerSnapshot(
    base: Pick<RepositoryActiveRunPointer, 'runId' | 'baseDirectory' | 'directory' | 'status' | 'createdAt' | 'updatedAt' | 'sequence'>,
    knownBaseDirectories: string[],
    unfinishedRuns: TrackedUnfinishedRun[],
    completedRuns: CompletedRunRecord[],
): RepositoryActiveRunPointer {
    return {
        runId: base.runId,
        baseDirectory: base.baseDirectory,
        directory: base.directory,
        status: base.status,
        createdAt: base.createdAt,
        updatedAt: base.updatedAt,
        ...(base.sequence !== undefined && Number.isFinite(base.sequence) && base.sequence > 0 ? { sequence: base.sequence } : {}),
        knownBaseDirectories,
        ...(unfinishedRuns.length > 0 ? { unfinishedRuns } : {}),
        ...(completedRuns.length > 0 ? { completedRuns } : {}),
    };
}

/**
 * XDG-independent known-state-roots registry anchored inside `<git-common-dir>/lad/known-roots.json`,
 * recording every state base directory that holds or reserved a run for this repository so switching
 * `XDG_STATE_HOME` can never hide a pending-activation or legacy run (AU-54, AU-26).
 */
function repositoryKnownRootsPath(repository: string): string | null {
    const { commonDir, isGit } = detectGitCommonDir(repository);

    return isGit ? join(commonDir, 'lad', 'known-roots.json') : null;
}

function readGitConfigKnownRoots(repository: string, commonDir: string): string[] {
    const configPath = join(commonDir, 'config');

    try {
        if (!existsSync(configPath)) {
            return [];
        }

        const result = spawnSync('git', ['config', '--local', '--includes', '--get-all', 'lad.knownStateRoot'], {
            cwd: repository,
            env: cleanGitEnv(),
            encoding: 'utf8',
        });

        if (result.status !== 0) return [];

        return result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    } catch {
        return [];
    }
}

export function readRepositoryKnownRoots(repository: string): string[] {
    const { commonDir, isGit } = detectGitCommonDir(repository);

    if (!isGit) return [];

    const seen = new Set<string>();
    const roots: string[] = [];
    const push = (entry: string): void => {
        if (entry === '') return;

        const resolvedEntry = resolve(entry);

        if (seen.has(resolvedEntry)) return;
        seen.add(resolvedEntry);
        roots.push(entry);
    };
    for (const candidatePath of [join(commonDir, 'lad', 'known-roots.json'), join(commonDir, 'info', 'lad-known-roots.json')]) {
        if (!existsSync(candidatePath)) continue;

        try {
            const parsed = JSON.parse(readFileSync(candidatePath, 'utf8')) as unknown;

            if (Array.isArray(parsed)) {
                for (const entry of parsed) {
                    if (typeof entry === 'string') push(entry);
                }
            }
        } catch {
            // Continue checking remaining fallback registries even if one file is unreadable.
        }
    }

    for (const entry of readGitConfigKnownRoots(repository, commonDir)) {
        push(entry);
    }

    return roots;
}

function registerRepositoryStateRoot(repository: string, baseDirectory: string): void {
    const { commonDir, isGit } = detectGitCommonDir(repository);

    if (!isGit || baseDirectory === '') return;

    const path = join(commonDir, 'lad', 'known-roots.json');
    const resolvedBase = resolve(baseDirectory);

    // Check whether known-roots.json itself already records this root (so a root previously saved
    // only in git-config or info fallback gets backfilled once `.git/lad` becomes writable again).
    let inJsonFile = false;

    if (existsSync(path)) {
        try {
            const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;

            if (Array.isArray(parsed)) {
                inJsonFile = parsed.some((entry) => typeof entry === 'string' && entry !== '' && resolve(entry) === resolvedBase);
            }
        } catch {
            inJsonFile = false;
        }
    }

    if (inJsonFile) return;

    try {
        const lockPath = join(dirname(path), 'known-roots.lock');

        withFileLock(lockPath, () => {
            const latest = readRepositoryKnownRoots(repository);
            const next = latest.some((entry) => resolve(entry) === resolvedBase) ? latest : [...latest, resolvedBase];

            atomicWriteFile(path, `${JSON.stringify(next, null, 2)}\n`);
        });

        return;
    } catch {
        // AU-26: If `<git-common-dir>/lad` is temporarily unwritable (e.g. EACCES/0555), fall back
        // to Git's repository-local config, and if `.git/config.lock` is simultaneously contended,
        // fall back to `<git-common-dir>/info/lad-known-roots.json` so switching XDG roots NEVER
        // loses discovery of legacy runs!
    }

    if (readGitConfigKnownRoots(repository, commonDir).some((entry) => resolve(entry) === resolvedBase)) {
        return;
    }

    try {
        const cfg = spawnSync('git', ['config', '--local', '--add', 'lad.knownStateRoot', resolvedBase], {
            cwd: repository,
            env: cleanGitEnv(),
            encoding: 'utf8',
        });

        if (cfg.status === 0) return;
    } catch {
        // Fall through to `<git-common-dir>/info/lad-known-roots.json` when `.git/config.lock` is held.
    }

    try {
        const infoPath = join(commonDir, 'info', 'lad-known-roots.json');
        const infoLockPath = join(commonDir, 'info', 'lad-known-roots.lock');

        withFileLock(infoLockPath, () => {
            const latest = readRepositoryKnownRoots(repository);
            const next = latest.some((entry) => resolve(entry) === resolvedBase) ? latest : [...latest, resolvedBase];

            atomicWriteFile(infoPath, `${JSON.stringify(next, null, 2)}\n`);
        });
    } catch {
        // Repository metadata is completely read-only.
    }
}

/**
 * XDG-independent active-run pointer anchored inside the repository's Git common directory
 * (`<git-common-dir>/lad/active-run.json`), or null for non-Git directories (AU-26).
 */
export function repositoryActivePointerPath(repository: string): string | null {
    const { commonDir, isGit } = detectGitCommonDir(repository);

    return isGit ? join(commonDir, 'lad', 'active-run.json') : null;
}

function parseRepositoryActivePointer(raw: string): RepositoryActiveRunPointer | null {
    try {
        const parsed = JSON.parse(raw) as Partial<RepositoryActiveRunPointer>;

        if (typeof parsed.runId !== 'string' || typeof parsed.baseDirectory !== 'string' || typeof parsed.directory !== 'string') {
            return null;
        }

        const rawUnfinished: unknown[] = Array.isArray(parsed.unfinishedRuns) ? parsed.unfinishedRuns : [];
        const unfinishedRuns: TrackedUnfinishedRun[] = rawUnfinished
            .filter((entry): entry is Partial<TrackedUnfinishedRun> => entry !== null && typeof entry === 'object')
            .filter((entry) => typeof entry.runId === 'string' && entry.runId !== ''
                && typeof entry.baseDirectory === 'string' && entry.baseDirectory !== ''
                && typeof entry.directory === 'string' && entry.directory !== '')
            .map((entry) => ({
                runId: entry.runId!,
                baseDirectory: entry.baseDirectory!,
                directory: entry.directory!,
                status: (entry.status ?? 'running') as RunStatus,
                createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : '',
                updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '',
            }))
            .filter((entry) => !isTerminalRunStatus(entry.status));

        const rawCompleted: unknown[] = Array.isArray(parsed.completedRuns) ? parsed.completedRuns : [];
        const completedRuns: CompletedRunRecord[] = rawCompleted
            .filter((entry): entry is Partial<CompletedRunRecord> => entry !== null && typeof entry === 'object')
            .filter((entry) => typeof entry.runId === 'string' && entry.runId !== ''
                && typeof entry.baseDirectory === 'string' && entry.baseDirectory !== '')
            .map((entry) => ({
                runId: entry.runId!,
                baseDirectory: entry.baseDirectory!,
                completedAt: typeof entry.completedAt === 'string' ? entry.completedAt : '',
            }));

        const sequence = typeof parsed.sequence === 'number' && Number.isFinite(parsed.sequence) && parsed.sequence > 0
            ? Math.floor(parsed.sequence)
            : undefined;

        return buildPointerSnapshot(
            {
                runId: parsed.runId,
                baseDirectory: parsed.baseDirectory,
                directory: parsed.directory,
                status: (parsed.status ?? 'running') as RunStatus,
                createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
                updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
                ...(sequence !== undefined ? { sequence } : {}),
            },
            Array.isArray(parsed.knownBaseDirectories)
                ? parsed.knownBaseDirectories.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
                : [],
            unfinishedRuns,
            completedRuns,
        );
    } catch {
        return null;
    }
}

function readGitConfigActivePointer(repository: string, commonDir: string): RepositoryActiveRunPointer | null {
    const configPath = join(commonDir, 'config');

    if (!existsSync(configPath)) return null;

    try {
        const res = spawnSync('git', ['config', '--local', '--includes', '--get', 'lad.activeRun'], {
            cwd: repository,
            env: cleanGitEnv(),
            encoding: 'utf8',
        });

        if (res.status !== 0 || res.stdout.trim() === '') return null;

        return parseRepositoryActivePointer(res.stdout.trim());
    } catch {
        return null;
    }
}

/**
 * Reads the XDG-independent active-run pointer across all durable tiers (`<git-common-dir>/lad/active-run.json`,
 * `git config --local lad.activeRun`, and `<git-common-dir>/info/lad-active-run.json`) without creating any
 * files or directories (AU-26).
 */
export function readRepositoryActivePointer(repository: string): RepositoryActiveRunPointer | null {
    const { commonDir, isGit } = detectGitCommonDir(repository);

    if (!isGit) return null;

    const candidates: RepositoryActiveRunPointer[] = [];

    for (const candidatePath of [join(commonDir, 'lad', 'active-run.json'), join(commonDir, 'info', 'lad-active-run.json')]) {
        if (!existsSync(candidatePath)) continue;

        try {
            const parsed = parseRepositoryActivePointer(readFileSync(candidatePath, 'utf8'));

            if (parsed !== null) candidates.push(parsed);
        } catch {
            // Continue checking remaining tiers.
        }
    }

    const fromConfig = readGitConfigActivePointer(repository, commonDir);

    if (fromConfig !== null) candidates.push(fromConfig);
    if (candidates.length === 0) return null;

    const mergedKnown = new Set<string>();

    for (const candidate of candidates) {
        if (candidate.baseDirectory !== '') mergedKnown.add(candidate.baseDirectory);
        for (const dir of candidate.knownBaseDirectories) mergedKnown.add(dir);
        for (const entry of candidate.unfinishedRuns ?? []) {
            if (entry.baseDirectory !== '') mergedKnown.add(entry.baseDirectory);
        }
        for (const entry of candidate.completedRuns ?? []) {
            if (entry.baseDirectory !== '') mergedKnown.add(entry.baseDirectory);
        }
    }

    const maxSequence = candidates.reduce((best, candidate) => Math.max(best, candidate.sequence ?? 0), 0);

    candidates.sort((a, b) => {
        if ((a.sequence ?? 0) !== (b.sequence ?? 0)) return (b.sequence ?? 0) - (a.sequence ?? 0);
        if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
        if ((a.completedRuns?.length ?? 0) !== (b.completedRuns?.length ?? 0)) {
            return (b.completedRuns?.length ?? 0) - (a.completedRuns?.length ?? 0);
        }
        if (isTerminalRunStatus(a.status) !== isTerminalRunStatus(b.status)) return isTerminalRunStatus(a.status) ? -1 : 1;

        return b.createdAt.localeCompare(a.createdAt);
    });

    const winner = candidates[0]!;
    // AU-26: Collect terminal completion tombstones across ALL tiers so switching writes between
    // `.git/lad/active-run.json`, `git config lad.activeRun`, and `.git/info/lad-active-run.json`
    // under lock contention can NEVER resurrect a positively-completed or abandoned run from a stale tier!
    const completedByKey = new Map<string, CompletedRunRecord>();
    const recordCompleted = (runId: string, baseDirectory: string, completedAt: string): void => {
        if (runId === '' || baseDirectory === '') return;

        const key = `${resolve(baseDirectory)}::${runId}`;
        const prev = completedByKey.get(key);

        if (prev === undefined || completedAt >= prev.completedAt) {
            completedByKey.set(key, { runId, baseDirectory, completedAt });
        }
    };

    for (const candidate of candidates) {
        if (isTerminalRunStatus(candidate.status)) {
            recordCompleted(candidate.runId, candidate.baseDirectory, candidate.updatedAt);
        }

        for (const doneEntry of candidate.completedRuns ?? []) {
            recordCompleted(doneEntry.runId, doneEntry.baseDirectory, doneEntry.completedAt);
        }
    }

    const mergedUnfinished = new Map<string, TrackedUnfinishedRun>();
    const considerUnfinished = (entry: TrackedUnfinishedRun): void => {
        if (isTerminalRunStatus(entry.status)) return;

        const key = `${resolve(entry.baseDirectory)}::${entry.runId}`;

        // A LAD run's transition to a terminal status (`done` or `abandoned`) is monotonic: once confirmed
        // terminal in any tier, a stale snapshot in another tier must never resurrect it as unfinished.
        if (completedByKey.has(key)) return;

        const prev = mergedUnfinished.get(key);

        if (prev === undefined || entry.updatedAt > prev.updatedAt) {
            mergedUnfinished.set(key, entry);
        }
    };

    for (const candidate of candidates) {
        for (const entry of candidate.unfinishedRuns ?? []) {
            considerUnfinished(entry);
        }

        if (!isTerminalRunStatus(candidate.status)) {
            considerUnfinished({
                runId: candidate.runId,
                baseDirectory: candidate.baseDirectory,
                directory: candidate.directory,
                status: candidate.status,
                createdAt: candidate.createdAt,
                updatedAt: candidate.updatedAt,
            });
        }
    }

    const unfinishedList = [...mergedUnfinished.values()].sort((a, b) => (
        b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId)
    ));
    const completedList = [...completedByKey.values()].sort((a, b) => (
        b.completedAt.localeCompare(a.completedAt) || b.runId.localeCompare(a.runId)
    ));
    const winnerKey = `${resolve(winner.baseDirectory)}::${winner.runId}`;
    let primary: Pick<RepositoryActiveRunPointer, 'runId' | 'baseDirectory' | 'directory' | 'status' | 'createdAt' | 'updatedAt' | 'sequence'> = {
        runId: winner.runId,
        baseDirectory: winner.baseDirectory,
        directory: winner.directory,
        status: winner.status,
        createdAt: winner.createdAt,
        updatedAt: winner.updatedAt,
        ...(maxSequence > 0 ? { sequence: maxSequence } : {}),
    };

    if (!isTerminalRunStatus(winner.status) && completedByKey.has(winnerKey)) {
        if (unfinishedList.length > 0) {
            const surviving = unfinishedList[0]!;

            primary = {
                ...primary,
                runId: surviving.runId,
                baseDirectory: surviving.baseDirectory,
                directory: surviving.directory,
                status: surviving.status,
                createdAt: surviving.createdAt,
            };
        } else {
            primary = { ...primary, status: 'done' };
        }
    }

    return buildPointerSnapshot(primary, [...mergedKnown], unfinishedList, completedList);
}

/**
 * Persists the repository active-run pointer across three durable tiers:
 * 1. `<git-common-dir>/lad/active-run.json` (canonical),
 * 2. `git config --local lad.activeRun` (when `.git/lad` is read-only),
 * 3. `<git-common-dir>/info/lad-active-run.json` (when BOTH `.git/lad` is read-only AND `.git/config.lock` is held) (AU-26).
 */
function writeRepositoryActivePointer(repository: string, buildNext: (existing: RepositoryActiveRunPointer | null) => RepositoryActiveRunPointer | null): boolean {
    const { commonDir, isGit } = detectGitCommonDir(repository);

    if (!isGit) return false;

    const primaryPath = join(commonDir, 'lad', 'active-run.json');
    const primaryLock = join(commonDir, 'lad', 'active-run.lock');
    const infoPath = join(commonDir, 'info', 'lad-active-run.json');
    const infoLock = join(commonDir, 'info', 'lad-active-run.lock');
    const computeStampedNext = (): RepositoryActiveRunPointer | null => {
        const existing = readRepositoryActivePointer(repository);
        const next = buildNext(existing);

        if (next === null) return null;

        const nextSequence = Math.max(existing?.sequence ?? 0, next.sequence ?? 0) + 1;

        return buildPointerSnapshot(
            { ...next, sequence: nextSequence },
            next.knownBaseDirectories,
            next.unfinishedRuns ?? [],
            next.completedRuns ?? [],
        );
    };

    try {
        let wrote = false;

        withFileLock(primaryLock, () => {
            const next = computeStampedNext();

            if (next === null) return;
            atomicWriteFile(primaryPath, `${JSON.stringify(next, null, 2)}\n`);
            wrote = true;

            // Keep Tier 2 and Tier 3 fallbacks fresh if they already exist so stale copies don't linger.
            if (existsSync(infoPath)) {
                try {
                    atomicWriteFile(infoPath, `${JSON.stringify(next, null, 2)}\n`);
                } catch {
                    // Best effort; primary pointer carries full completedRuns tombstones.
                }
            }

            if (readGitConfigActivePointer(repository, commonDir) !== null) {
                try {
                    spawnSync('git', ['config', '--local', 'lad.activeRun', JSON.stringify(next)], {
                        cwd: repository,
                        env: cleanGitEnv(),
                        encoding: 'utf8',
                    });
                } catch {
                    // Best effort when config.lock is held.
                }
            }
        });

        return wrote;
    } catch {
        // Fall through to Tier 2 (`git config`) and Tier 3 (`info/lad-active-run.json`).
    }

    const nextFallback = computeStampedNext();

    if (nextFallback === null) return false;

    const compact = JSON.stringify(nextFallback);

    try {
        const cfg = spawnSync('git', ['config', '--local', 'lad.activeRun', compact], {
            cwd: repository,
            env: cleanGitEnv(),
            encoding: 'utf8',
        });

        if (cfg.status === 0) {
            if (existsSync(infoPath)) {
                try {
                    atomicWriteFile(infoPath, `${JSON.stringify(nextFallback, null, 2)}\n`);
                } catch {
                    // Best effort; git config carries full completedRuns tombstones.
                }
            }

            return true;
        }
    } catch {
        // Fall through to `<git-common-dir>/info/lad-active-run.json` when `.git/config.lock` is contended.
    }

    try {
        let wrote = false;

        withFileLock(infoLock, () => {
            const next = computeStampedNext();

            if (next === null) return;
            atomicWriteFile(infoPath, `${JSON.stringify(next, null, 2)}\n`);
            wrote = true;
        });

        return wrote;
    } catch {
        return false;
    }
}

function readPositiveRunStatus(directory: string, expectedRunId: string): RunStatus | null {
    try {
        const parsed = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8')) as Partial<RunState>;

        return typeof parsed.status === 'string' && parsed.runId === expectedRunId ? (parsed.status as RunStatus) : null;
    } catch {
        return null;
    }
}

/**
 * AU-54: Returns true when an existing repository active-run pointer still names a DIFFERENT
 * unfinished run whose own `state.json` cannot be positively read and confirmed `status === 'done'`
 * (e.g. offline volume, `chmod 000` / `EACCES`, corrupt snapshot, or still unfinished).
 */
function shouldPreserveExistingUnfinishedPointer(existing: RepositoryActiveRunPointer | null, incomingRunId: string): boolean {
    if (existing === null || isTerminalRunStatus(existing.status) || existing.runId === incomingRunId) {
        return false;
    }

    const existingStatus = readPositiveRunStatus(existing.directory, existing.runId);

    return existingStatus === null || !isTerminalRunStatus(existingStatus);
}

function mergeTrackedUnfinishedRuns(
    existing: RepositoryActiveRunPointer | null,
    update?: TrackedUnfinishedRun,
): { unfinished: TrackedUnfinishedRun[]; completed: CompletedRunRecord[] } {
    const byKey = new Map<string, TrackedUnfinishedRun>();
    const completedByKey = new Map<string, CompletedRunRecord>();
    const now = update?.updatedAt || new Date().toISOString();
    const markDone = (runId: string, baseDirectory: string, completedAt: string): void => {
        if (runId === '' || baseDirectory === '') return;

        const key = `${resolve(baseDirectory)}::${runId}`;

        byKey.delete(key);

        const prev = completedByKey.get(key);

        if (prev === undefined || completedAt >= prev.completedAt) {
            completedByKey.set(key, { runId, baseDirectory, completedAt });
        }
    };
    const add = (entry: TrackedUnfinishedRun): void => {
        if (entry.runId === '' || entry.baseDirectory === '') return;
        if (isTerminalRunStatus(entry.status)) {
            markDone(entry.runId, entry.baseDirectory, entry.updatedAt || now);

            return;
        }

        const key = `${resolve(entry.baseDirectory)}::${entry.runId}`;

        if (completedByKey.has(key)) return;

        const prev = byKey.get(key);

        if (prev === undefined || entry.updatedAt >= prev.updatedAt) {
            byKey.set(key, entry);
        }
    };

    if (existing !== null) {
        for (const doneEntry of existing.completedRuns ?? []) {
            markDone(doneEntry.runId, doneEntry.baseDirectory, doneEntry.completedAt);
        }

        if (isTerminalRunStatus(existing.status)) {
            markDone(existing.runId, existing.baseDirectory, existing.updatedAt);
        }

        for (const entry of existing.unfinishedRuns ?? []) {
            add(entry);
        }

        if (!isTerminalRunStatus(existing.status)) {
            add({
                runId: existing.runId,
                baseDirectory: existing.baseDirectory,
                directory: existing.directory,
                status: existing.status,
                createdAt: existing.createdAt,
                updatedAt: existing.updatedAt,
            });
        }
    }

    // Prune ONLY tracked entries whose own `state.json` is positively read and confirmed terminal
    // (`done` or `abandoned`), recording durable tombstones so stale tiers can never resurrect them once offline (AU-26, AU-54).
    for (const [key, entry] of [...byKey.entries()]) {
        const positiveStatus = readPositiveRunStatus(entry.directory, entry.runId);

        if (completedByKey.has(key)) {
            byKey.delete(key);
        } else if (positiveStatus !== null && isTerminalRunStatus(positiveStatus)) {
            markDone(entry.runId, entry.baseDirectory, now);
        }
    }

    if (update !== undefined) {
        const updateKey = `${resolve(update.baseDirectory)}::${update.runId}`;

        if (isTerminalRunStatus(update.status)) {
            markDone(update.runId, update.baseDirectory, update.updatedAt || now);
        } else if (!completedByKey.has(updateKey)) {
            byKey.set(updateKey, update);
        }
    }

    return {
        unfinished: [...byKey.values()].sort((a, b) => (
            b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId)
        )),
        completed: [...completedByKey.values()].sort((a, b) => (
            b.completedAt.localeCompare(a.completedAt) || b.runId.localeCompare(a.runId)
        )),
    };
}

function sameTrackedUnfinishedList(left: readonly TrackedUnfinishedRun[], right: readonly TrackedUnfinishedRun[]): boolean {
    if (left.length !== right.length) return false;

    for (let i = 0; i < left.length; i += 1) {
        const a = left[i]!;
        const b = right[i]!;

        if (a.runId !== b.runId || resolve(a.baseDirectory) !== resolve(b.baseDirectory) || a.status !== b.status) {
            return false;
        }
    }

    return true;
}

function sameCompletedRunList(left: readonly CompletedRunRecord[], right: readonly CompletedRunRecord[]): boolean {
    if (left.length !== right.length) return false;

    const leftKeys = new Set(left.map((entry) => `${resolve(entry.baseDirectory)}::${entry.runId}`));

    return right.every((entry) => leftKeys.has(`${resolve(entry.baseDirectory)}::${entry.runId}`));
}

/**
 * Records a discovered unfinished legacy run in the repository active-run pointer (across all fallback
 * tiers), preserving every other known unfinished owner so completing one online legacy run can NEVER
 * hide a second offline legacy held owner (AU-26).
 */
function recordDiscoveredUnfinishedPointer(repository: string, state: RunState, baseDirectory: string): void {
    if (isTerminalRunStatus(state.status)) return;

    const current = readRepositoryActivePointer(repository);
    const targetKey = `${resolve(baseDirectory)}::${state.runId}`;

    if ((current?.completedRuns ?? []).some((entry) => `${resolve(entry.baseDirectory)}::${entry.runId}` === targetKey)) {
        return;
    }

    const alreadyTracked = current !== null
        && (
            (!isTerminalRunStatus(current.status) && current.runId === state.runId && resolve(current.baseDirectory) === resolve(baseDirectory))
            || (current.unfinishedRuns ?? []).some((entry) => `${resolve(entry.baseDirectory)}::${entry.runId}` === targetKey && entry.status === state.status)
        );

    if (alreadyTracked) return;

    writeRepositoryActivePointer(repository, (existing) => {
        const now = new Date().toISOString();
        const incoming: TrackedUnfinishedRun = {
            runId: state.runId,
            baseDirectory,
            directory: join(baseDirectory, state.runId),
            status: state.status,
            createdAt: state.createdAt,
            updatedAt: now,
        };
        const knownSet = new Set<string>(existing?.knownBaseDirectories ?? []);

        if (existing !== null && existing.baseDirectory !== '') knownSet.add(existing.baseDirectory);
        knownSet.add(baseDirectory);

        const { unfinished: nextUnfinished, completed: nextCompleted } = mergeTrackedUnfinishedRuns(existing, incoming);

        if (existing !== null && !isTerminalRunStatus(existing.status)) {
            const existingKnown = existing.knownBaseDirectories ?? [];
            const missingKnown = [...knownSet].some((dir) => !existingKnown.includes(dir));
            const existingUnfinished = existing.unfinishedRuns ?? [];
            const existingCompleted = existing.completedRuns ?? [];

            if (!missingKnown
                && sameTrackedUnfinishedList(existingUnfinished, nextUnfinished)
                && sameCompletedRunList(existingCompleted, nextCompleted)) {
                return null;
            }

            return buildPointerSnapshot(
                { ...existing, updatedAt: now },
                [...knownSet],
                nextUnfinished,
                nextCompleted,
            );
        }

        return {
            runId: state.runId,
            baseDirectory,
            directory: join(baseDirectory, state.runId),
            status: state.status,
            createdAt: state.createdAt,
            updatedAt: now,
            knownBaseDirectories: [...knownSet],
            ...(nextUnfinished.length > 0 ? { unfinishedRuns: nextUnfinished } : {}),
            ...(nextCompleted.length > 0 ? { completedRuns: nextCompleted } : {}),
        };
    });
}

function isRepositoryStateRoot(repository: string, base: string): boolean {
    const resolvedBase = resolve(base);

    if (resolvedBase === resolve(repositoryStateDirectory(repository))) return true;
    if (resolvedBase === resolve(checkoutStateDirectory(repository))) return true;

    for (const worktree of linkedWorktreePaths(repository)) {
        if (resolvedBase === resolve(checkoutStateDirectory(worktree))) return true;
    }

    const pointer = readRepositoryActivePointer(repository);

    if (pointer !== null) {
        if (resolve(pointer.baseDirectory) === resolvedBase) return true;
        if (pointer.knownBaseDirectories.some((entry) => resolve(entry) === resolvedBase)) return true;
    }

    if (readRepositoryKnownRoots(repository).some((entry) => resolve(entry) === resolvedBase)) return true;

    return false;
}

/**
 * State directories associated with a repository without creating any folders: the canonical
 * common-directory-keyed state directory first, followed by XDG-independent recorded roots from
 * `<git-common-dir>/lad/active-run.json`, the invoking checkout's legacy per-worktree directory,
 * every linked worktree's legacy per-worktree directory, and any existing pre-upgrade default
 * `~/.local/state/ladstack` root for this repository (AU-26).
 */
export function discoverStateDirectories(repository: string): string[] {
    const seen = new Set<string>();
    const dirs: string[] = [];
    const add = (dir: string): void => {
        if (dir === '' || seen.has(dir)) return;

        seen.add(dir);
        dirs.push(dir);
    };

    add(repositoryStateDirectory(repository));

    const pointer = readRepositoryActivePointer(repository);

    if (pointer !== null) {
        add(pointer.baseDirectory);

        for (const known of pointer.knownBaseDirectories) {
            add(known);
        }
    }

    for (const knownRoot of readRepositoryKnownRoots(repository)) {
        add(knownRoot);
    }

    add(checkoutStateDirectory(repository));

    const worktrees = linkedWorktreePaths(repository);

    for (const worktree of worktrees) {
        add(checkoutStateDirectory(worktree));
    }

    // Also discover existing pre-upgrade runs stored under the default XDG state home when XDG_STATE_HOME changes (AU-26).
    const defaultHome = join(homedir(), '.local', 'state');

    if (process.env['XDG_STATE_HOME'] !== undefined && resolve(process.env['XDG_STATE_HOME']) !== resolve(defaultHome)) {
        const defaultCanonical = repositoryStateDirectory(repository, defaultHome);

        if (existsSync(defaultCanonical)) add(defaultCanonical);

        const defaultCheckout = checkoutStateDirectory(repository, defaultHome);

        if (existsSync(defaultCheckout)) add(defaultCheckout);

        for (const worktree of worktrees) {
            const defaultWt = checkoutStateDirectory(worktree, defaultHome);

            if (existsSync(defaultWt)) add(defaultWt);
        }
    }

    return dirs;
}

/** Sortable UTC timestamp prefix (YYYYMMDD-HHMMSS) shared by plan filenames and run IDs. */
export function runTimestamp(now = new Date()): string {
    return now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}

/** Unique timestamp-plus-UUID run ID that sorts chronologically even under identical clocks. */
export function newRunId(now = new Date()): string {
    return `${runTimestamp(now)}-${randomUUID()}`;
}

export interface RunStoreOptions {
    /** When false, constructing the store creates no directories on disk (read-only discovery). */
    create?: boolean;
    /** Whether the first complete save on a brand-new run activates `current`. Defaults to true for writable stores. */
    activateOnFirstSave?: boolean;
}

export class RunStore {
    readonly repository: string;
    readonly directory: string;
    readonly baseDirectory: string;
    readonly runId: string;
    private readonly current: string;
    private readonly activationFile: string;
    private readonly activationPendingFile: string;
    private readonly activateOnFirstSave: boolean;
    private readonly trackRepositoryPointer: boolean;
    private eventSeq = 0;

    /**
     * @param base The folder that holds the runs. lad bench gives its own, so a bench run is never the repository's
     *   latest run and never adds notes to its ledger.
     */
    constructor(repository: string, runId: string, base = repositoryStateDirectory(repository), options: RunStoreOptions = {}) {
        this.repository = resolve(repository);
        this.runId = runId;
        this.baseDirectory = base;
        this.current = join(base, 'current');
        this.activationFile = join(base, 'activation.seq');
        this.directory = join(base, runId);
        this.activationPendingFile = join(this.directory, '.activation-pending');
        this.activateOnFirstSave = options.activateOnFirstSave ?? true;
        this.trackRepositoryPointer = isRepositoryStateRoot(this.repository, base);

        if (options.create === true) {
            mkdirSync(join(this.directory, 'transcripts'), { recursive: true });
        }
    }

    /**
     * Reserves a brand-new run directory using exclusive `mkdir` with a timestamp-plus-UUID name,
     * guaranteeing two same-second writers never collide. Durably records activation intent inside
     * the reserved directory and does not activate `current` until the first complete state snapshot
     * is written (AU-54).
     */
    static reserve(repository: string, now = new Date(), base = repositoryStateDirectory(repository), suffix?: string): RunStore {
        mkdirSync(base, { recursive: true });

        for (let attempt = 0; attempt < 32; attempt += 1) {
            const runId = suffix === undefined ? newRunId(now) : `${newRunId(now)}-${suffix}`;
            const directory = join(base, runId);

            try {
                mkdirSync(directory);
                mkdirSync(join(directory, 'transcripts'));
                atomicWriteFile(join(directory, '.activation-pending'), `${runId}\n`);
                fsyncDirectory(base);

                // AU-54: Register this repository state root inside `<git-common-dir>/lad/known-roots.json`
                // immediately at reservation time so even a first-run activation EACCES stays visible across XDG switches!
                if (isRepositoryStateRoot(repository, base)) {
                    registerRepositoryStateRoot(repository, base);
                }

                return new RunStore(repository, runId, base, { create: false, activateOnFirstSave: true });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            }
        }

        throw new Error(`could not reserve a unique run directory under ${base}`);
    }

    /** The store of one of the repository's runs, or null when it doesn't exist. Has zero filesystem side effects. */
    static find(repository: string, runId: string): RunStore | null {
        for (const base of discoverStateDirectories(repository)) {
            if (existsSync(join(base, runId, 'state.json'))) {
                return new RunStore(repository, runId, base, { create: false, activateOnFirstSave: false });
            }
        }

        return null;
    }

    /**
     * Recovers any complete `state.json` snapshot that still carries `.activation-pending` across
     * all discovered state directories by completing its `current` pointer installation under
     * `current.lock`. Callers should hold the repository lease (AU-54).
     */
    static recoverPendingActivations(repository: string): RunStore[] {
        const recovered: RunStore[] = [];
        const existingDirs: string[] = [];

        for (const base of discoverStateDirectories(repository)) {
            if (!existsSync(base)) continue;

            existingDirs.push(base);

            let entries;

            try {
                entries = readdirSync(base, { withFileTypes: true });
            } catch {
                continue;
            }

            const pendingComplete: { runId: string; createdAt: string }[] = [];

            for (const entry of entries) {
                if (!entry.isDirectory() || entry.name === 'bench' || entry.name === 'starts') continue;

                const dir = join(base, entry.name);
                const stateFile = join(dir, 'state.json');
                const pendingFile = join(dir, '.activation-pending');

                if (!existsSync(stateFile) || !existsSync(pendingFile)) continue;

                try {
                    const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as Partial<RunState>;

                    if (typeof parsed.runId !== 'string' || typeof parsed.status !== 'string') continue;

                    pendingComplete.push({
                        runId: entry.name,
                        createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
                    });
                } catch {
                    // Incomplete or unreadable state.json cannot be activated.
                }
            }

            pendingComplete.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId));

            for (const item of pendingComplete) {
                const store = new RunStore(repository, item.runId, base, { create: false, activateOnFirstSave: true });

                try {
                    store.activate();
                    recovered.push(store);
                } catch {
                    // Preserve visibility via known-roots registration even if baseDirectory is still temporarily unwritable.
                }
            }
        }

        for (const dir of existingDirs) {
            registerRepositoryStateRoot(repository, dir);
        }

        // AU-26: Migrate any existing pre-upgrade state roots into the XDG-independent repository pointer
        // under lease (with git-config and info/ fallback tiers) so subsequent runs under a different
        // XDG_STATE_HOME always see them even if the legacy volume goes offline!
        if (repositoryActivePointerPath(repository) !== null && existingDirs.length > 0) {
            const latest = RunStore.latest(repository);

            if (latest !== null) {
                writeRepositoryActivePointer(repository, (existing) => {
                    const knownSet = new Set<string>(existing?.knownBaseDirectories ?? []);

                    if (existing !== null && existing.baseDirectory !== '') knownSet.add(existing.baseDirectory);
                    for (const dir of existingDirs) knownSet.add(dir);

                    const snapshot = latest.load();
                    const now = new Date().toISOString();
                    const { unfinished: nextUnfinished, completed: nextCompleted } = mergeTrackedUnfinishedRuns(existing, {
                        runId: latest.runId,
                        baseDirectory: latest.baseDirectory,
                        directory: latest.directory,
                        status: snapshot.status,
                        createdAt: snapshot.createdAt,
                        updatedAt: now,
                    });

                    if (shouldPreserveExistingUnfinishedPointer(existing, latest.runId)) {
                        const missingKnown = [...knownSet].some((dir) => !(existing!.knownBaseDirectories ?? []).includes(dir));
                        const unfinishedChanged = !sameTrackedUnfinishedList(existing!.unfinishedRuns ?? [], nextUnfinished);
                        const completedChanged = !sameCompletedRunList(existing!.completedRuns ?? [], nextCompleted);

                        return missingKnown || unfinishedChanged || completedChanged
                            ? buildPointerSnapshot(
                                { ...existing!, updatedAt: now },
                                [...knownSet],
                                nextUnfinished,
                                nextCompleted,
                            )
                            : null;
                    }

                    const primary = isTerminalRunStatus(snapshot.status) && nextUnfinished.length > 0
                        ? nextUnfinished[0]!
                        : {
                            runId: latest.runId,
                            baseDirectory: latest.baseDirectory,
                            directory: latest.directory,
                            status: snapshot.status,
                            createdAt: snapshot.createdAt,
                            updatedAt: now,
                        };
                    const needsWrite = existing === null
                        || existing.runId !== primary.runId
                        || existing.status !== primary.status
                        || [...knownSet].some((dir) => !(existing.knownBaseDirectories ?? []).includes(dir))
                        || !sameTrackedUnfinishedList(existing.unfinishedRuns ?? [], nextUnfinished)
                        || !sameCompletedRunList(existing.completedRuns ?? [], nextCompleted);

                    if (!needsWrite) return null;

                    return {
                        runId: primary.runId,
                        baseDirectory: primary.baseDirectory,
                        directory: primary.directory,
                        status: primary.status,
                        createdAt: primary.createdAt,
                        updatedAt: now,
                        knownBaseDirectories: [...knownSet],
                        ...(nextUnfinished.length > 0 ? { unfinishedRuns: nextUnfinished } : {}),
                        ...(nextCompleted.length > 0 ? { completedRuns: nextCompleted } : {}),
                    };
                });
            }
        }

        return recovered;
    }

    /**
     * Enumerates every unfinished (`status !== 'done'`) complete run across all discovered common,
     * XDG-independent, and legacy worktree state directories, including complete `state.json`
     * snapshots awaiting activation recovery (`.activation-pending`), newest first. Has zero
     * filesystem side effects (AU-26, AU-54).
     */
    static unfinished(repository: string): { store: RunStore; state: RunState }[] {
        const seen = new Set<string>();
        const found: { store: RunStore; state: RunState }[] = [];
        const consider = (base: string, runId: string): void => {
            const key = `${resolve(base)}::${runId}`;

            if (seen.has(key) || runId === '') return;

            const dir = join(base, runId);
            const stateFile = join(dir, 'state.json');

            if (!existsSync(stateFile)) return;

            try {
                const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as RunState;

                if (typeof parsed.runId !== 'string' || typeof parsed.status !== 'string') return;
                // AU-26: Record discovered roots containing real run snapshots into the repository-scoped
                // known-roots registry (and active-run fallback tiers for unfinished runs) so switching to
                // another custom XDG root or taking the legacy volume offline never hides unfinished runs!
                registerRepositoryStateRoot(repository, base);
                seen.add(key);
                if (isTerminalRunStatus(parsed.status)) return;

                recordDiscoveredUnfinishedPointer(repository, parsed, base);
                found.push({
                    store: new RunStore(repository, runId, base, { create: false, activateOnFirstSave: false }),
                    state: parsed,
                });
            } catch {
                // Ignore incomplete or unreadable state files when scanning for unfinished runs.
            }
        };

        const pointer = readRepositoryActivePointer(repository);

        if (pointer !== null) {
            const completedKeys = new Set(
                (pointer.completedRuns ?? []).map((entry) => `${resolve(entry.baseDirectory)}::${entry.runId}`),
            );
            const trackedCandidates: TrackedUnfinishedRun[] = [
                {
                    runId: pointer.runId,
                    baseDirectory: pointer.baseDirectory,
                    directory: pointer.directory,
                    status: pointer.status,
                    createdAt: pointer.createdAt,
                    updatedAt: pointer.updatedAt,
                },
                ...(pointer.unfinishedRuns ?? []),
            ];

            for (const entry of trackedCandidates) {
                consider(entry.baseDirectory, entry.runId);

                const entryKey = `${resolve(entry.baseDirectory)}::${entry.runId}`;

                // AU-54, AU-26: When the repository-scoped active-run pointer or its multi-owner
                // `unfinishedRuns` registry still names an unfinished run whose state volume is
                // temporarily offline/unmounted/unreadable, fail closed by still reporting that
                // unfinished run so a competing XDG root can NEVER admit a new plan!
                if (!seen.has(entryKey) && !completedKeys.has(entryKey) && !isTerminalRunStatus(entry.status)) {
                    seen.add(entryKey);
                    found.push({
                        store: new RunStore(repository, entry.runId, entry.baseDirectory, { create: false, activateOnFirstSave: false }),
                        state: {
                            runId: entry.runId,
                            repository,
                            createdAt: entry.createdAt || entry.updatedAt || '',
                            status: entry.status,
                            reason: `state directory ${entry.directory} is currently offline or unavailable`,
                            punchLists: [],
                        },
                    });
                }
            }
        }

        for (const base of discoverStateDirectories(repository)) {
            if (!existsSync(base)) continue;

            const current = join(base, 'current');

            if (existsSync(current)) {
                consider(base, readFileSync(current, 'utf8').trim());
            }

            try {
                for (const entry of readdirSync(base, { withFileTypes: true })) {
                    if (!entry.isDirectory() || entry.name === 'bench' || entry.name === 'starts') continue;

                    consider(base, entry.name);
                }
            } catch {
                // Ignore unreadable legacy directories during discovery.
            }
        }

        found.sort((left, right) => {
            if (left.state.createdAt !== right.state.createdAt) {
                return right.state.createdAt.localeCompare(left.state.createdAt);
            }

            return right.state.runId.localeCompare(left.state.runId);
        });

        return found;
    }

    /**
     * Records a terminal abandoned tombstone across the repository active-run pointer tiers for an
     * unfinished tracked run whose state directory is missing or offline, removing it from
     * `unfinishedRuns` and promoting any surviving unfinished run or latest available run.
     */
    static retireMissingTrackedRun(repository: string, runId: string, baseDirectory: string): boolean {
        const resolvedBase = resolve(baseDirectory);
        const now = new Date().toISOString();
        const wrote = writeRepositoryActivePointer(repository, (existing) => {
            if (existing === null) return null;

            const knownSet = new Set<string>(existing.knownBaseDirectories ?? []);

            if (existing.baseDirectory !== '') knownSet.add(existing.baseDirectory);
            knownSet.add(baseDirectory);

            const { unfinished: nextUnfinished, completed: nextCompleted } = mergeTrackedUnfinishedRuns(existing, {
                runId,
                baseDirectory,
                directory: join(baseDirectory, runId),
                status: 'abandoned',
                createdAt: existing.createdAt || now,
                updatedAt: now,
            });

            if (nextUnfinished.length > 0) {
                const surviving = nextUnfinished[0]!;

                return buildPointerSnapshot(
                    {
                        runId: surviving.runId,
                        baseDirectory: surviving.baseDirectory,
                        directory: surviving.directory,
                        status: surviving.status,
                        createdAt: surviving.createdAt,
                        updatedAt: now,
                    },
                    [...knownSet],
                    nextUnfinished,
                    nextCompleted,
                );
            }

            if (existing.runId === runId && resolve(existing.baseDirectory) === resolvedBase) {
                return buildPointerSnapshot(
                    {
                        runId: existing.runId,
                        baseDirectory: existing.baseDirectory,
                        directory: existing.directory,
                        status: 'abandoned',
                        createdAt: existing.createdAt || now,
                        updatedAt: now,
                    },
                    [...knownSet],
                    nextUnfinished,
                    nextCompleted,
                );
            }

            return buildPointerSnapshot(
                { ...existing, updatedAt: now },
                [...knownSet],
                nextUnfinished,
                nextCompleted,
            );
        });

        const currentFile = join(baseDirectory, 'current');

        if (existsSync(currentFile) && !existsSync(join(baseDirectory, runId, 'state.json'))) {
            try {
                withFileLock(join(baseDirectory, 'current.lock'), () => {
                    if (existsSync(currentFile) && readFileSync(currentFile, 'utf8').trim() === runId) {
                        const fallback = RunStore.latest(repository);

                        if (fallback !== null && resolve(fallback.baseDirectory) === resolvedBase && fallback.runId !== runId) {
                            atomicWriteFile(currentFile, `${fallback.runId}\n`);
                        } else {
                            rmSync(currentFile, { force: true });
                        }
                    }
                });
            } catch {
                // Best effort when legacy state root is read-only or offline.
            }
        }

        return wrote;
    }

    /**
     * The store of the repository's latest run across XDG-independent, common, and legacy worktree
     * state roots. Unfinished runs always take precedence over newer finished legacy pointers so an
     * older live run is never masked. Has zero filesystem side effects (AU-26).
     */
    static latest(repository: string): RunStore | null {
        const seen = new Set<string>();
        const candidates: { base: string; id: string; createdAt: string; finished: boolean; index: number }[] = [];
        const addCandidate = (base: string, id: string, index: number): void => {
            if (id === '') return;

            const key = `${resolve(base)}::${id}`;

            if (seen.has(key)) return;

            const dir = join(base, id);
            const stateFile = join(dir, 'state.json');

            if (!existsSync(stateFile)) return;

            let createdAt = '';
            let finished = false;

            try {
                const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as Partial<RunState>;

                if (typeof parsed.runId !== 'string' || typeof parsed.status !== 'string') return;

                createdAt = typeof parsed.createdAt === 'string' ? parsed.createdAt : '';
                finished = isTerminalRunStatus(parsed.status);
            } catch {
                // Incomplete/unreadable state.json (e.g. crashed mid-write) must not be selected.
                return;
            }

            seen.add(key);
            registerRepositoryStateRoot(repository, base);
            candidates.push({ base, id, createdAt, finished, index });
        };

        const pointer = readRepositoryActivePointer(repository);

        if (pointer !== null) {
            addCandidate(pointer.baseDirectory, pointer.runId, -1);
        }

        const directories = discoverStateDirectories(repository);

        for (const [index, base] of directories.entries()) {
            const current = join(base, 'current');

            if (existsSync(current)) {
                addCandidate(base, readFileSync(current, 'utf8').trim(), index);
            }

            if (!existsSync(base)) continue;

            // Scan ALL run directories in every discovered root using the exact same unified
            // inventory as RunStore.unfinished so an older held/unfinished run inside the SAME
            // root is NEVER masked by a newer finished `current` pointer (AU-26, AU-54).
            try {
                for (const entry of readdirSync(base, { withFileTypes: true })) {
                    if (!entry.isDirectory() || entry.name === 'bench' || entry.name === 'starts') continue;

                    const dir = join(base, entry.name);

                    if (existsSync(join(dir, 'state.json'))) {
                        addCandidate(base, entry.name, index);
                    }
                }
            } catch {
                // Ignore unreadable directories during read-only discovery.
            }
        }

        if (candidates.length === 0) return null;

        // Track which candidate each root's `current` / active pointer names so among finished runs,
        // the explicitly activated current run wins over re-saved older finished runs.
        const activePointerId = pointer?.runId ?? null;
        const currentIds = new Set<string>();

        for (const base of directories) {
            const current = join(base, 'current');

            if (existsSync(current)) {
                currentIds.add(`${resolve(base)}::${readFileSync(current, 'utf8').trim()}`);
            }
        }

        const isCurrentPointer = (entry: { base: string; id: string }): boolean => (
            (activePointerId !== null && entry.id === activePointerId)
            || currentIds.has(`${resolve(entry.base)}::${entry.id}`)
        );

        candidates.sort((left, right) => {
            if (left.finished !== right.finished) return left.finished ? 1 : -1;

            if (left.finished && right.finished) {
                const leftCur = isCurrentPointer(left);
                const rightCur = isCurrentPointer(right);

                if (leftCur !== rightCur) return leftCur ? -1 : 1;
            }

            if (left.createdAt !== right.createdAt) return right.createdAt.localeCompare(left.createdAt);
            if (left.index !== right.index) return left.index - right.index;

            return right.id.localeCompare(left.id);
        });

        const winner = candidates[0]!;

        return new RunStore(repository, winner.id, winner.base, { create: false, activateOnFirstSave: false });
    }

    private ensureWritable(): void {
        mkdirSync(join(this.directory, 'transcripts'), { recursive: true });
    }

    /** The saved states of the runs before this one, newest first. Run directories sort by the time they started. */
    earlier(limit: number): RunState[] {
        const directory = join(this.directory, '..');
        const name = basename(this.directory);

        if (!existsSync(directory)) return [];

        return readdirSync(directory, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && entry.name < name && existsSync(join(directory, entry.name, 'state.json')))
            .map((entry) => entry.name)
            .sort()
            .reverse()
            .slice(0, limit)
            .map((entry) => {
                const entryDir = join(directory, entry);
                const parsed = JSON.parse(readFileSync(join(entryDir, 'state.json'), 'utf8')) as RunState;

                this.attachRunProvenance(parsed, entryDir);

                return parsed;
            });
    }

    private attachRunProvenance(state: RunState, storeDirectory = this.directory): void {
        if (!Array.isArray(state.punchLists) || typeof state.repository !== 'string' || typeof state.runId !== 'string') {
            return;
        }

        for (const entry of state.punchLists) {
            if (entry !== null && typeof entry === 'object') {
                PUNCH_LIST_RUN_PROVENANCE.set(entry, {
                    repository: state.repository,
                    openedRepository: this.repository,
                    storeDirectory,
                    runId: state.runId,
                });

                // Hydrate owning runId as a non-enumerable property on legacy archives that
                // omitted per-list runId so downstream prompt/origin consumers enforce run scope
                // identically to buildScorecard without altering JSON serialization or deepEqual.
                if (entry.runId === undefined && state.runId !== '') {
                    Object.defineProperty(entry, 'runId', {
                        value: state.runId,
                        writable: true,
                        configurable: true,
                        enumerable: false,
                    });
                }
            }
        }
    }

    load(): RunState {
        const parsed = JSON.parse(readFileSync(join(this.directory, 'state.json'), 'utf8')) as RunState;

        this.attachRunProvenance(parsed);

        return parsed;
    }

    private updateRepositoryActivePointer(state: RunState | null, forceActivate: boolean): void {
        if (!this.trackRepositoryPointer) return;
        if (repositoryActivePointerPath(this.repository) === null) return;

        writeRepositoryActivePointer(this.repository, (existing) => {
            const knownSet = new Set<string>(existing?.knownBaseDirectories ?? []);

            if (existing !== null && existing.baseDirectory !== '') knownSet.add(existing.baseDirectory);
            knownSet.add(this.baseDirectory);

            const isCurrentOwner = existing === null || existing.runId === this.runId;
            const snapshot = state ?? (existsSync(join(this.directory, 'state.json')) ? this.load() : null);

            if (snapshot === null) return null;

            const now = new Date().toISOString();
            const { unfinished: nextUnfinished, completed: nextCompleted } = mergeTrackedUnfinishedRuns(existing, {
                runId: this.runId,
                baseDirectory: this.baseDirectory,
                directory: this.directory,
                status: snapshot.status,
                createdAt: snapshot.createdAt,
                updatedAt: now,
            });

            // AU-54: NEVER let any save or pending-activation recovery (`activate()`) overwrite an
            // active repository pointer naming a different unfinished/unreadable/offline owner!
            if (shouldPreserveExistingUnfinishedPointer(existing, this.runId)) {
                const missingKnown = [...knownSet].some((dir) => !(existing!.knownBaseDirectories ?? []).includes(dir));
                const unfinishedChanged = !sameTrackedUnfinishedList(existing!.unfinishedRuns ?? [], nextUnfinished);
                const completedChanged = !sameCompletedRunList(existing!.completedRuns ?? [], nextCompleted);

                return missingKnown || unfinishedChanged || completedChanged
                    ? buildPointerSnapshot(
                        { ...existing!, updatedAt: now },
                        [...knownSet],
                        nextUnfinished,
                        nextCompleted,
                    )
                    : null;
            }

            // AU-26: If this run just reached a terminal status (`done` or `abandoned`) while another known unfinished
            // owner (e.g. an offline legacy held volume) remains tracked, promote that remaining
            // unfinished owner as the active pointer instead of marking the repository done!
            if ((forceActivate || isCurrentOwner) && isTerminalRunStatus(snapshot.status) && nextUnfinished.length > 0) {
                const surviving = nextUnfinished[0]!;

                return buildPointerSnapshot(
                    {
                        runId: surviving.runId,
                        baseDirectory: surviving.baseDirectory,
                        directory: surviving.directory,
                        status: surviving.status,
                        createdAt: surviving.createdAt,
                        updatedAt: now,
                    },
                    [...knownSet],
                    nextUnfinished,
                    nextCompleted,
                );
            }

            return forceActivate || isCurrentOwner
                ? buildPointerSnapshot(
                    {
                        runId: this.runId,
                        baseDirectory: this.baseDirectory,
                        directory: this.directory,
                        status: snapshot.status,
                        createdAt: snapshot.createdAt,
                        updatedAt: now,
                    },
                    [...knownSet],
                    nextUnfinished,
                    nextCompleted,
                )
                : buildPointerSnapshot(
                    { ...existing, updatedAt: now },
                    [...knownSet],
                    nextUnfinished,
                    nextCompleted,
                );
        });
    }

    /**
     * Durably activates this run as the repository's `current` run with a monotonic activation sequence.
     * Requires a complete `state.json` on disk first and clears `.activation-pending` only after
     * `current` is durably installed under `current.lock` (AU-54).
     */
    activate(): number {
        const statePath = join(this.directory, 'state.json');

        if (!existsSync(statePath)) {
            throw new Error(`cannot activate run ${this.runId} before its first complete state is saved`);
        }

        // AU-54: Publish the repository-scoped active-run pointer BEFORE updating `<baseDirectory>/current`
        // so that even if `<baseDirectory>` fails with EACCES during first activation and later goes
        // offline before recovery, the repository pointer still blocks competing plans fail-closed!
        this.updateRepositoryActivePointer(null, true);

        const seq = withFileLock(join(this.baseDirectory, 'current.lock'), () => {
            const currentId = existsSync(this.current) ? readFileSync(this.current, 'utf8').trim() : '';
            const previous = existsSync(this.activationFile) ? Number(readFileSync(this.activationFile, 'utf8').trim()) : 0;

            if (currentId === this.runId) {
                if (existsSync(this.activationPendingFile)) {
                    rmSync(this.activationPendingFile, { force: true });
                    fsyncDirectory(this.directory);
                }

                return Number.isFinite(previous) && previous > 0 ? previous : 1;
            }

            // AU-54: Do not regress `<baseDirectory>/current` away from an existing unfinished or
            // unreadable (`EACCES`) run in the same base directory when a stale pending completion recovers.
            const currentStatus = currentId === '' ? null : readPositiveRunStatus(join(this.baseDirectory, currentId), currentId);

            if (currentId !== '' && (currentStatus === null || !isTerminalRunStatus(currentStatus))) {
                if (existsSync(this.activationPendingFile)) {
                    rmSync(this.activationPendingFile, { force: true });
                    fsyncDirectory(this.directory);
                }

                return Number.isFinite(previous) && previous > 0 ? previous : 1;
            }

            const next = Number.isFinite(previous) && previous >= 0 ? previous + 1 : 1;

            atomicWriteFile(this.activationFile, `${next}\n`);
            atomicWriteFile(this.current, `${this.runId}\n`);

            if (existsSync(this.activationPendingFile)) {
                rmSync(this.activationPendingFile, { force: true });
                fsyncDirectory(this.directory);
            }

            return next;
        });

        return seq;
    }

    /**
     * Atomically writes `state.json` via unique temp file, file fsync, rename, and parent dir fsync.
     * Records durable activation intent before first write and recovers unfinished activation on retry
     * under `current.lock`; ordinary saves of already-activated runs never change `current` (AU-54).
     */
    save(state: RunState): void {
        this.ensureWritable();

        const path = join(this.directory, 'state.json');
        const isFirstWrite = !existsSync(path);

        if (isFirstWrite && this.activateOnFirstSave && !existsSync(this.activationPendingFile)) {
            atomicWriteFile(this.activationPendingFile, `${this.runId}\n`);
        }

        atomicWriteFile(path, `${JSON.stringify(state, null, 2)}\n`);
        this.attachRunProvenance(state);

        if ((isFirstWrite && this.activateOnFirstSave) || existsSync(this.activationPendingFile)) {
            this.activate();
        } else {
            this.updateRepositoryActivePointer(state, false);
        }
    }

    /** The run's events, oldest first. Tolerates an incomplete trailing fragment; throws on interior corruption. */
    events(): Record<string, unknown>[] {
        return readJsonlSafe<Record<string, unknown>>(join(this.directory, 'events.jsonl')).items;
    }

    writeScorecard(scorecard: unknown): string {
        this.ensureWritable();

        const path = join(this.directory, 'scorecard.json');

        atomicWriteFile(path, `${JSON.stringify(scorecard, null, 2)}\n`);

        return path;
    }

    /** Every request sent to this run, oldest first. */
    inbox(): InboxItem[] {
        return readJsonlSafe<InboxItem>(join(this.directory, 'inbox.jsonl')).items;
    }

    /** Adds a request for the runner that drives this run under the stream lock. */
    send(request: InboxRequest): void {
        this.ensureWritable();
        lockedAppendJsonl(join(this.directory, 'inbox.jsonl'), { at: new Date().toISOString(), ...request });
    }

    /** Records display metadata for the process that drives the run. Kernel lease supplies mutual exclusion. */
    claim(): void {
        this.ensureWritable();
        atomicWriteFile(join(this.directory, 'runner.pid'), `${process.pid}\n`);
    }

    release(): void {
        rmSync(join(this.directory, 'runner.pid'), { force: true });
    }

    /** Display metadata: the ID of the process that drives the run now, or null when none does. */
    runnerPid(): number | null {
        const path = join(this.directory, 'runner.pid');

        if (!existsSync(path)) {
            return null;
        }

        const pid = Number(readFileSync(path, 'utf8').trim());

        if (!Number.isInteger(pid) || pid <= 0) return null;

        try {
            // Signal 0 tests that the process exists and sends nothing.
            process.kill(pid, 0);
        } catch {
            return null;
        }

        // A runner that was killed leaves its record behind, and the system can give its ID to another program.
        // Where the system shows a process's command line, a process that is not a runner doesn't count.
        const commandLine = `/proc/${pid}/cmdline`;

        return pid === process.pid || !existsSync(commandLine) || readFileSync(commandLine, 'utf8').includes('cli.ts') ? pid : null;
    }

    /**
     * Whether a process currently drives this repository. When `repository` is given, the kernel
     * repository lease is authoritative so stale display PIDs never veto operations.
     */
    isDriven(repository?: string): boolean {
        if (repository !== undefined) {
            return isRepositoryLocked(resolve(repository));
        }

        return this.runnerPid() !== null;
    }

    event(record: Record<string, unknown>): void {
        this.ensureWritable();
        this.eventSeq += 1;
        const explicitId = typeof record['eventId'] === 'string' && record['eventId'] !== '' ? record['eventId'] : null;
        const eventId = explicitId ?? `${this.runId}:${this.eventSeq}:${randomUUID().slice(0, 8)}`;

        lockedAppendJsonl(
            join(this.directory, 'events.jsonl'),
            { at: new Date().toISOString(), eventId, ...record },
            explicitId === null ? {} : { dedupeKey: { field: 'eventId', value: explicitId } },
        );
    }

    transcript(name: string, line: string): void {
        this.ensureWritable();

        const path = join(this.directory, 'transcripts', `${name}.jsonl`);

        mkdirSync(dirname(path), { recursive: true });
        lockedAppendRawJsonlLine(path, line);
    }
}

/**
 * Queues deterministic-`eventId` event intents onto `state.pendingEvents` BEFORE saving state so a
 * crash between `store.save(state)` and `store.event(...)` can never lose an event (AU-47).
 */
export function queuePendingEvents(state: RunState, records: Record<string, unknown>[]): void {
    if (records.length === 0) return;

    const pending = state.pendingEvents ?? [];
    const seen = new Set<string>(
        pending
            .map((entry) => (typeof entry['eventId'] === 'string' ? entry['eventId'] : ''))
            .filter((id) => id !== ''),
    );

    for (const record of records) {
        const id = typeof record['eventId'] === 'string' ? record['eventId'] : '';

        if (id !== '' && seen.has(id)) continue;
        if (id !== '') seen.add(id);
        pending.push(record);
    }

    state.pendingEvents = pending;
}

/**
 * Flushes any durable `state.pendingEvents` intents into `events.jsonl` (deduplicated by `eventId`),
 * then clears `state.pendingEvents` and persists the cleared state (AU-47).
 */
export function flushPendingEvents(store: RunStore, state: RunState): number {
    const pending = state.pendingEvents ?? [];

    if (pending.length === 0) return 0;

    for (const record of pending) {
        store.event(record);
    }

    state.pendingEvents = [];
    store.save(state);

    return pending.length;
}

// ============================================================================
// Wave 1 Three-Entry-Point v1 Compatibility Helpers (PL-1 R-2)
// ============================================================================

export interface ArchivedV1RunSnapshot {
    /** Exact unmodified raw UTF-8 bytes of `state.json`. */
    rawStateBytes: string;
    /** Exact unmodified raw UTF-8 bytes of `events.jsonl` (preserving trailing newline semantics), or null if absent. */
    rawEventsBytes: string | null;
    /** SHA-256 digest of exact `events.jsonl` raw bytes, or null if absent. */
    eventsDigest: string | null;
    /** Exact unmodified raw UTF-8 lines of `events.jsonl`, preserving original order. */
    rawEventLines: readonly string[];
    /** Parsed raw object retaining unknown fields and distinguishing absent vs. null keys. */
    rawState: Record<string, unknown>;
    /** Typed view for read-only consumers (ledger, report, bench, watch). */
    state: RunState;
    /** Legacy result-only notes preserved verbatim across every task. */
    resultOnlyNotes: readonly { occurrence: number; punchListId: string; taskId: string; notes: readonly string[] }[];
}

/**
 * Compatibility Entry Point 1 — Archived v1:
 * Reads a persisted v1 run directory strictly read-only without mutating a single byte on disk,
 * preserving raw state bytes, raw JSONL bytes & digest, unknown fields, absent-vs-null semantics,
 * and legacy result-only notes (PL-1 R-2).
 */
export function readArchivedRunState(runDirectory: string): ArchivedV1RunSnapshot {
    const statePath = join(runDirectory, 'state.json');
    const eventsPath = join(runDirectory, 'events.jsonl');
    const rawStateBytes = readFileSync(statePath, 'utf8');
    const rawState = JSON.parse(rawStateBytes) as Record<string, unknown>;
    const rawEventsBytes = existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8') : null;
    const eventsDigest = rawEventsBytes === null ? null : sha256Hex(rawEventsBytes);
    const rawEventLines = rawEventsBytes === null
        ? []
        : rawEventsBytes.split('\n').filter((line) => line.length > 0);
    const state = rawState as unknown as RunState;
    const resultOnlyNotes: { occurrence: number; punchListId: string; taskId: string; notes: readonly string[] }[] = [];

    (state.punchLists ?? []).forEach((pl, occIdx) => {
        const occurrence = pl.occurrence ?? occIdx;

        for (const task of pl.tasks ?? []) {
            const notes = task.result?.notes ?? [];

            if (notes.length > 0) {
                resultOnlyNotes.push({
                    occurrence,
                    punchListId: pl.id,
                    taskId: task.id,
                    notes: [...notes],
                });
            }
        }
    });

    return {
        rawStateBytes,
        rawEventsBytes,
        eventsDigest,
        rawEventLines,
        rawState,
        state,
        resultOnlyNotes,
    };
}

/**
 * Compatibility Entry Point 2 — New run from a v1 list:
 * Validates the original runnable v1 punch-list text (rejecting v2 lists and any semantic
 * errors such as duplicate task IDs), retains original raw list text/digest/IDs, and compiles
 * a Wave 1 `CompilationTarget` for the specified task without mutating the v1 input (PL-1 R-2).
 */
export function compileV1ListTarget(input: {
    listText: string;
    runId: string;
    occurrence: number;
    taskId: string;
    attempt: number;
    baseOid: string;
    controls: ControlVersion;
    execution: ExecutionProfile;
    playbookDigest: string;
    expectedStepNumbers: readonly number[];
    expectedHandles?: readonly string[];
    reportPath?: string | null;
}): { rawListText: string; punchList: PunchList; listDigest: string; target: CompilationTarget } {
    const report = validatePunchListText(input.listText);

    if (report.punchList === null || !isRunnable(report)) {
        const detail = report.findings.map((f) => `${f.where}: ${f.message}`).join('; ');

        throw new Error(`compileV1ListTarget: invalid v1 punch list (${detail})`);
    }

    if (report.punchList.schemaVersion !== 1) {
        throw new Error(`compileV1ListTarget: expected schemaVersion 1, got ${report.punchList.schemaVersion}`);
    }

    const punchList = report.punchList;
    const task: Task | undefined = punchList.tasks.find((t) => t.id === input.taskId);

    if (task === undefined) {
        throw new Error(`compileV1ListTarget: task "${input.taskId}" not found in "${punchList.id}"`);
    }

    const obligations = compileObligations(punchList, report.digest);
    const contract = phaseContractForTask({
        mode: task.mode,
        allowed: task.allowed,
        playbookDigest: input.playbookDigest,
        expectedStepNumbers: input.expectedStepNumbers,
        hasDomains: (task.domains?.length ?? 0) > 0,
        expectedHandles: input.expectedHandles,
    });

    return {
        rawListText: input.listText,
        punchList,
        listDigest: report.digest,
        target: {
            key: [input.runId, input.occurrence, task.id, Math.max(1, input.attempt)],
            baseOid: input.baseOid,
            controls: input.controls,
            allowed: task.allowed,
            writablePaths: task.allowed === 'read-only' ? [] : [...(task.inScope ?? [])],
            immutablePaths: [...(task.frozen ?? [])],
            reportPath: input.reportPath ?? null,
            obligations,
            contract,
            execution: input.execution,
        },
    };
}

export interface ActiveV1ContinuationOverlay {
    version: 1;
    runId: string;
    occurrence: number;
    taskId: string;
    /** Preserves the started session's negotiated wire contract ('v1' for active legacy sessions). */
    wireContract: 'v1' | 'phase';
    sessionId: string | null;
    profile: string;
    effort: string | undefined;
    turns: number;
    rounds: number;
    attempt?: number;
    runnerQuestion?: boolean;
    result?: TaskResult | null;
    questions: readonly Question[];
    answers: readonly { questions: string[]; answer: string }[];
    approvedPackages: readonly string[];
    pendingApproval: readonly string[];
    reverify: boolean;
    nextMessage?: string | null;
    steers: readonly string[];
    frozenRevertPaths?: readonly string[];
    recordedFindings?: readonly NonNullable<TaskRun['recordedFindings']>[number][];
    parkedQuestions?: readonly NonNullable<TaskRun['parkedQuestions']>[number][];
    proofs?: readonly NonNullable<TaskRun['proofs']>[number][];
    origins?: readonly NonNullable<TaskRun['origins']>[number][];
    blindAudit?: TaskRun['blindAudit'];
    turnWorktree?: TaskRun['turnWorktree'];
    inboxCursor: number;
    skipped: string | undefined;
    startCommit: string | null;
    endCommit: string | null;
    missingConditions: readonly string[];
    overlayDigest: string;
}

/**
 * Compatibility Entry Point 3 — Active v1:
 * Builds a versioned continuation overlay for an active v1 task ONLY after verifying the prior
 * driver has exited, deep-copying nested state so subsequent source mutation cannot alter the
 * overlay, deriving the persisted inbox cursor (`state.inboxDone`), and explicitly surfacing
 * unknown or unverified authority/containment preconditions (PL-1 R-2).
 */
export function createActiveV1ContinuationOverlay(input: {
    state: RunState;
    occurrence: number;
    taskId: string;
    inboxCursor?: number;
    store?: RunStore;
    runDirectory?: string;
    driverActive?: boolean;
    authorityVerified?: boolean;
    containmentVerified?: boolean;
}): ActiveV1ContinuationOverlay {
    if (input.driverActive === true) {
        throw new Error('createActiveV1ContinuationOverlay: cannot create continuation overlay while previous driver is still active');
    }

    if (input.store !== undefined && input.store.runnerPid() !== null) {
        throw new Error('createActiveV1ContinuationOverlay: cannot create continuation overlay while RunStore reports an active driver');
    }

    if (input.runDirectory !== undefined) {
        const pidPath = join(input.runDirectory, 'runner.pid');

        if (existsSync(pidPath)) {
            const rawPid = Number(readFileSync(pidPath, 'utf8').trim());

            if (Number.isInteger(rawPid) && rawPid > 0) {
                let alive = false;

                try {
                    process.kill(rawPid, 0);
                    alive = true;
                } catch {
                    alive = false;
                }

                if (alive) {
                    throw new Error(`createActiveV1ContinuationOverlay: previous driver process ${rawPid} is still running`);
                }
            }
        }
    }

    const pl = input.state.punchLists[input.occurrence];

    if (pl === undefined) {
        throw new Error(`createActiveV1ContinuationOverlay: occurrence ${input.occurrence} not found`);
    }

    const task = pl.tasks.find((t) => t.id === input.taskId);

    if (task === undefined) {
        throw new Error(`createActiveV1ContinuationOverlay: task "${input.taskId}" not found in occurrence ${input.occurrence}`);
    }

    const missingConditions: string[] = [];

    if (input.authorityVerified !== true) {
        missingConditions.push(
            input.authorityVerified === false
                ? 'prior authority bytes could not be reconstructed'
                : 'prior authority verification status is unknown',
        );
    }

    if (input.containmentVerified !== true) {
        missingConditions.push(
            input.containmentVerified === false
                ? 'safe session containment could not be verified'
                : 'safe session containment verification status is unknown',
        );
    }

    const wireContract: 'v1' | 'phase' = task.wireContract ?? (task.sessionId !== null ? 'v1' : 'phase');
    const recordedFindings = (task.recordedFindings ?? []).length > 0
        ? structuredClone(task.recordedFindings!)
        : (task.result?.findings ?? []).map((finding) => ({
            attempt: Math.max(1, task.attempt ?? 1),
            turn: Math.max(1, task.turns),
            finding: structuredClone(finding),
        }));
    const base = {
        version: 1 as const,
        runId: input.state.runId,
        occurrence: input.occurrence,
        taskId: task.id,
        wireContract,
        sessionId: task.sessionId,
        profile: task.profile,
        effort: task.effort,
        turns: task.turns,
        rounds: task.rounds,
        attempt: task.attempt ?? 1,
        runnerQuestion: task.runnerQuestion,
        result: structuredClone(task.result),
        nextMessage: task.nextMessage,
        questions: structuredClone(task.questions),
        answers: structuredClone(task.answers ?? []),
        approvedPackages: structuredClone(task.approvedPackages),
        pendingApproval: structuredClone(task.pendingApproval),
        reverify: task.reverify,
        steers: structuredClone(task.steers ?? []),
        frozenRevertPaths: structuredClone(task.frozenRevertPaths ?? []),
        recordedFindings,
        parkedQuestions: structuredClone(task.parkedQuestions ?? []),
        proofs: structuredClone(task.proofs ?? []),
        origins: structuredClone(task.origins ?? []),
        blindAudit: task.blindAudit === undefined ? undefined : structuredClone(task.blindAudit),
        turnWorktree: task.turnWorktree === undefined ? undefined : structuredClone(task.turnWorktree),
        inboxCursor: input.inboxCursor ?? input.state.inboxDone ?? 0,
        skipped: task.skipped,
        startCommit: task.startCommit,
        endCommit: task.endCommit,
        missingConditions,
    };

    return {
        ...base,
        overlayDigest: sha256Hex(JSON.stringify(base)),
    };
}
