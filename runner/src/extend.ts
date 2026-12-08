import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadRepositoryConfig } from './config.ts';
import type { Git } from './git.ts';
import { verifyAuthoritySnapshot } from './kernel.ts';
import { atomicWriteFile, cleanGitEnv } from './ownership.ts';
import { findProfile, roleEligibilityProblem, settingsProblems } from './profiles.ts';
import type { SettingsLayer } from './profiles.ts';
import { changesNothing, effectiveVendorGraphProblem, validatePunchListText } from './punch-list.ts';
import type { PunchList } from './punch-list.ts';
import { punchListRunProvenance } from './state.ts';
import type { PunchListRun, TaskRun } from './state.ts';

const digestOf = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * Where a run keeps each punch list as it is run, so that a later extension can be compared with it.
 * Every occurrence (including 0) gets its own unambiguous `occ-<n>/` directory so dotted IDs such as
 * `1.pay.v2` at occurrence 0 and `pay.v2` at occurrence 1 can NEVER collide on disk (AU-21).
 */
export function punchListCopy(directory: string, id: string, occurrence = 0): string {
    return join(directory, 'punchlists', `occ-${occurrence}`, `${id}.json`);
}

/** Legacy flat punch-list copy paths checked strictly for read-only backward compatibility (AU-21). */
export function legacyPunchListCopies(directory: string, id: string, occurrence = 0): string[] {
    return [
        ...(occurrence > 0 ? [join(directory, 'punchlists', `${occurrence}.${id}.json`)] : []),
        join(directory, 'punchlists', `${id}.json`),
    ];
}

/**
 * Immutable content-addressed snapshot path for one occurrence's punch list at a specific SHA-256
 * digest, so staging new copies BEFORE `store.save(state)` NEVER overwrites the prior running copy
 * across a crash boundary (AU-34).
 */
export function punchListDigestCopy(directory: string, id: string, digest: string, occurrence = 0): string {
    return join(directory, 'punchlists', `occ-${occurrence}`, `${id}.${digest.slice(0, 12)}.json`);
}

export function savePunchListCopy(directory: string, id: string, text: string, occurrence = 0): string {
    const digestPath = punchListDigestCopy(directory, id, digestOf(text), occurrence);

    atomicWriteFile(digestPath, text);
    atomicWriteFile(punchListCopy(directory, id, occurrence), text);

    return digestPath;
}

/** Stages ONLY the immutable digest-addressed snapshot before `store.save(state)` without touching prior copies (AU-34). */
export function stagePunchListCopy(directory: string, id: string, text: string, occurrence = 0): string {
    const digestPath = punchListDigestCopy(directory, id, digestOf(text), occurrence);

    atomicWriteFile(digestPath, text);

    return digestPath;
}

/**
 * Reads the digest-matched occurrence punch list for historical reporting/watch/ledger views (AU-48).
 * Prefers the occurrence-scoped snapshot matching `run.digest`, then legacy snapshots matching
 * `run.digest`, then `run.file` only if its digest matches (or if `run.digest` is a non-SHA256
 * synthetic test fixture placeholder and no snapshot exists).
 */
export function readDigestMatchedPunchList(run: PunchListRun, directory?: string): PunchList | null {
    const occ = run.occurrence ?? 0;
    const isRealDigest = /^[0-9a-f]{64}$/i.test(run.digest);

    if (directory !== undefined) {
        const candidates = [
            punchListDigestCopy(directory, run.id, run.digest, occ),
            punchListCopy(directory, run.id, occ),
            ...legacyPunchListCopies(directory, run.id, occ),
        ];

        for (const copy of candidates) {
            if (!existsSync(copy)) continue;

            try {
                const text = readFileSync(copy, 'utf8');

                if (digestOf(text) === run.digest) {
                    return JSON.parse(text) as PunchList;
                }
            } catch {
                // Skip unreadable copy and continue checking fallback candidates.
            }
        }
    }

    if (typeof run.file === 'string' && run.file !== '' && existsSync(run.file)) {
        try {
            const text = readFileSync(run.file, 'utf8');

            if (!isRealDigest || digestOf(text) === run.digest) {
                return JSON.parse(text) as PunchList;
            }
        } catch {
            return null;
        }
    }

    return null;
}

/**
 * The text of a run's punch list as the run runs it: the run's occurrence copy, legacy id copy,
 * or, for a run started before runs kept one, the version in git whose SHA-256 the run recorded.
 * null when none is found.
 */
export function runningText(run: PunchListRun, directory: string, git: Git, root: string): string | null {
    const occ = run.occurrence ?? 0;
    const candidates = [
        punchListDigestCopy(directory, run.id, run.digest, occ),
        punchListCopy(directory, run.id, occ),
        ...legacyPunchListCopies(directory, run.id, occ),
    ];

    for (const copy of candidates) {
        if (existsSync(copy)) {
            const text = readFileSync(copy, 'utf8');

            if (digestOf(text) === run.digest) return text;
        }
    }

    const path = relative(root, run.file);

    if (path.startsWith('..')) return null;

    for (const revision of git.revisionsOf(path)) {
        const text = git.fileAt(revision, path);

        if (text !== null && digestOf(text) === run.digest) return text;
    }

    return null;
}

/**
 * Enforces R-4 extension authority: a punch list executing directly on its base branch (such as a
 * pending or running read-only punch list) must never receive writable tasks via extension.
 */
export function extensionAuthorityProblem(run: Pick<PunchListRun, 'id' | 'branch' | 'base'>, running: PunchList, changed: PunchList): string | null {
    const onBase = run.branch === run.base;
    const writable = changed.tasks.find((task) => task.allowed !== 'read-only');

    if (onBase && writable !== undefined) {
        return `cannot add writable task ${writable.id} (${writable.allowed}) to ${changesNothing(running) ? 'read-only ' : ''}punch list ${run.id} running on base branch ${run.base}`;
    }

    return null;
}

/**
 * Whether a task of a run has begun: it is done, or the runner has started a turn of it. A task that a run stopped
 * in before its first turn has not begun, also when an older runner already marked it as running.
 */
export function hasBegun(task: Pick<TaskRun, 'status' | 'sessionId' | 'turns'>): boolean {
    return task.status === 'done' || task.sessionId !== null || task.turns > 0;
}

/**
 * Whether a changed punch list only adds tasks that the run can still take. Every other field is the same. The run's
 * tasks are all there, unchanged, in the same order. Each new task comes after every task that has started, so the
 * run has not passed its place. Returns the new tasks, each with the task it comes before (null for the end), or why
 * the change can't be taken.
 *
 * @param started The IDs of the run's tasks that have started or are done.
 */
export function addedTasks(running: PunchList, changed: PunchList, started: ReadonlySet<string> = new Set(running.tasks.map((task) => task.id))): { tasks: PunchList['tasks']; before: (string | null)[] } | { problem: string } {
    const ids = new Set(running.tasks.map((task) => task.id));
    const kept = changed.tasks.filter((task) => ids.has(task.id));
    const added = changed.tasks.filter((task) => !ids.has(task.id));

    if (!isDeepStrictEqual({ ...running, tasks: [] }, { ...changed, tasks: [] })) {
        return { problem: 'a field outside the tasks changed' };
    }

    const removed = running.tasks.find((task) => !kept.some((entry) => entry.id === task.id));

    if (removed !== undefined) {
        return { problem: `task ${removed.id} was removed` };
    }

    const different = running.tasks.find((task, index) => !isDeepStrictEqual(task, kept[index]));

    if (different !== undefined) {
        return { problem: `task ${different.id} changed` };
    }

    if (added.length === 0) {
        return { problem: 'it adds no task' };
    }

    const before: (string | null)[] = [];

    for (const task of added) {
        const after = changed.tasks.slice(changed.tasks.indexOf(task) + 1).filter((entry) => ids.has(entry.id));
        const passed = after.find((entry) => started.has(entry.id));

        if (passed !== undefined) {
            return { problem: `the new task ${task.id} comes before ${passed.id}, which has started; a run takes a new task only after every task that has started` };
        }

        before.push(after[0]?.id ?? null);
    }

    return { tasks: added, before };
}

/**
 * Gives a run the tasks that its punch list's file now adds, each at its place, with the file's new digest.
 * Validates the complete extension atomically BEFORE mutating `run.tasks`, `run.digest`, or `run.status`.
 * A held punch list runs again on its branch; a pending punch list stays pending until its turn in the queue.
 *
 * @param before For each added task, the ID of the run's task that it comes before, or null for the end.
 */
function punchListRunMatchesStored(
    run: PunchListRun,
    entry: {
        id?: unknown;
        file?: unknown;
        digest?: unknown;
        branch?: unknown;
        base?: unknown;
        occurrence?: unknown;
        tasks?: { id?: unknown; startCommit?: unknown; endCommit?: unknown; sessionId?: unknown; attempt?: unknown }[];
    },
    storedRunId?: unknown,
): boolean {
    if (entry.id !== run.id || entry.file !== run.file || entry.digest !== run.digest) {
        return false;
    }

    if (typeof run.runId === 'string' && run.runId !== '' && typeof storedRunId === 'string' && storedRunId !== run.runId) {
        return false;
    }

    if (typeof run.base === 'string' && run.base !== '' && entry.base !== run.base) {
        return false;
    }

    if ((typeof entry.occurrence === 'number' ? entry.occurrence : 0) !== (run.occurrence ?? 0)) {
        return false;
    }

    if (Array.isArray(run.tasks)) {
        if (!Array.isArray(entry.tasks) || entry.tasks.length !== run.tasks.length) {
            return false;
        }

        for (let i = 0; i < run.tasks.length; i += 1) {
            const expected = run.tasks[i]!;
            const stored = entry.tasks[i]!;

            if (stored.id !== expected.id) return false;
            if ((stored.startCommit ?? null) !== (expected.startCommit ?? null)) return false;
            if ((stored.endCommit ?? null) !== (expected.endCommit ?? null)) return false;
            if ((stored.sessionId ?? null) !== (expected.sessionId ?? null)) return false;
            if ((typeof stored.attempt === 'number' ? stored.attempt : 0) !== (expected.attempt ?? 0)) return false;
        }
    }

    return true;
}

function runConcreteTaskCommits(run: PunchListRun): string[] {
    const commits = new Set<string>();

    for (const task of run.tasks ?? []) {
        for (const oid of [task.startCommit, task.endCommit]) {
            if (typeof oid === 'string' && /^[0-9a-f]{7,64}$/i.test(oid)) {
                commits.add(oid);
            }
        }
    }

    return [...commits];
}

function isGloballyUniqueRunId(runId: unknown): runId is string {
    return typeof runId === 'string'
        && /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(runId);
}

function repositoryContainsAllCommits(repoRoot: string, commits: readonly string[]): boolean {
    for (const oid of commits) {
        const res = spawnSync('git', ['-C', repoRoot, 'cat-file', '-e', `${oid}^{commit}`], {
            env: cleanGitEnv(),
            stdio: 'ignore',
        });

        if (res.status !== 0) return false;
    }

    return true;
}

/**
 * Queries `git worktree list --porcelain` from any live checkout in the shared Git repository
 * to locate the exact existing worktree that currently owns `run.branch` (e.g. after
 * `git worktree move`). Never substitutes a checkout on another branch such as `develop` (AU-34).
 */
function resolveOwningWorktreeForRun(probeCheckout: string, run: PunchListRun): string | undefined {
    if (typeof run.branch !== 'string' || run.branch === '') return undefined;

    const res = spawnSync('git', ['-C', probeCheckout, 'worktree', 'list', '--porcelain'], {
        env: cleanGitEnv(),
        encoding: 'utf8',
    });

    if (res.status !== 0) return undefined;

    const targetRef = `refs/heads/${run.branch}`;
    const matches: string[] = [];
    let currentPath: string | null = null;
    let currentBranch: string | null = null;

    const flush = (): void => {
        if (currentPath !== null && currentBranch === targetRef && existsSync(currentPath)) {
            matches.push(currentPath);
        }

        currentPath = null;
        currentBranch = null;
    };

    for (const rawLine of res.stdout.split(/\r?\n/)) {
        if (rawLine === '') {
            flush();
            continue;
        }

        if (rawLine.startsWith('worktree ')) {
            flush();
            currentPath = rawLine.slice('worktree '.length);
        } else if (rawLine.startsWith('branch ')) {
            currentBranch = rawLine.slice('branch '.length);
        }
    }

    flush();

    return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Resolves the repository root for a `PunchListRun` during direct `extendRun` validation so
 * repository-aware checks (`readFirst`, `authority`, `dependsOn`, `defaultProfile`) match
 * `lad validate --repo` identically even when `extendRun` is invoked without explicit options,
 * matching full run+task identity and failing closed when ownership cannot be uniquely proved (AU-34).
 */
function resolveRepositoryRootForRun(
    run: PunchListRun,
    options: { storeDirectory?: string; repositoryRoot?: string },
): { root: string | undefined; ambiguousCandidates: string[]; unverifiableExternalMatch: boolean } {
    if (options.repositoryRoot !== undefined && options.repositoryRoot !== '') {
        return { root: options.repositoryRoot, ambiguousCandidates: [], unverifiableExternalMatch: false };
    }

    let recordedStoreRepository: string | undefined;

    if (options.storeDirectory !== undefined) {
        const statePath = join(options.storeDirectory, 'state.json');

        if (existsSync(statePath)) {
            try {
                const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as { repository?: unknown };

                if (typeof parsed.repository === 'string' && parsed.repository !== '') {
                    recordedStoreRepository = parsed.repository;
                    if (existsSync(parsed.repository)) {
                        return { root: parsed.repository, ambiguousCandidates: [], unverifiableExternalMatch: false };
                    }
                }
            } catch {
                // Fall through to provenance and state-home lookup.
            }
        }
    }

    const concreteCommits = runConcreteTaskCommits(run);
    const provenance = punchListRunProvenance(run);

    // AU-34: When `run` carries concrete task commits and was loaded directly from its own
    // `RunStore.load()` archive, trust its original `repository` when it still exists. If the
    // owning worktree moved (e.g. `git worktree move`), query `git worktree list --porcelain`
    // via `openedRepository` to locate the exact moved checkout owning `run.branch`; NEVER
    // borrow a sibling/primary checkout sitting on another branch!
    if (provenance !== undefined && concreteCommits.length > 0) {
        if (typeof provenance.repository === 'string'
            && provenance.repository !== ''
            && existsSync(provenance.repository)
            && repositoryContainsAllCommits(provenance.repository, concreteCommits)) {
            return { root: provenance.repository, ambiguousCandidates: [], unverifiableExternalMatch: false };
        }

        if (typeof provenance.openedRepository === 'string'
            && provenance.openedRepository !== ''
            && existsSync(provenance.openedRepository)
            && repositoryContainsAllCommits(provenance.openedRepository, concreteCommits)) {
            const owner = resolveOwningWorktreeForRun(provenance.openedRepository, run);

            if (owner !== undefined) {
                return { root: owner, ambiguousCandidates: [], unverifiableExternalMatch: false };
            }

            return { root: undefined, ambiguousCandidates: [], unverifiableExternalMatch: true };
        }
    }

    if (options.storeDirectory !== undefined && concreteCommits.length > 0) {
        const repoStateDir = join(options.storeDirectory, '..');

        if (existsSync(repoStateDir)) {
            try {
                let sawSharedRepo = false;

                for (const sibling of readdirSync(repoStateDir, { withFileTypes: true })) {
                    if (!sibling.isDirectory() || sibling.name === 'bench' || sibling.name === 'starts') continue;

                    const siblingState = join(repoStateDir, sibling.name, 'state.json');

                    if (!existsSync(siblingState)) continue;

                    try {
                        const parsed = JSON.parse(readFileSync(siblingState, 'utf8')) as { repository?: unknown };

                        if (typeof parsed.repository === 'string'
                            && parsed.repository !== ''
                            && existsSync(parsed.repository)
                            && repositoryContainsAllCommits(parsed.repository, concreteCommits)) {
                            sawSharedRepo = true;
                            const owner = resolveOwningWorktreeForRun(parsed.repository, run);

                            if (owner !== undefined) {
                                return { root: owner, ambiguousCandidates: [], unverifiableExternalMatch: false };
                            }
                        }
                    } catch {
                        // Skip unreadable sibling state.
                    }
                }

                if (sawSharedRepo || recordedStoreRepository !== undefined) {
                    return { root: undefined, ambiguousCandidates: [], unverifiableExternalMatch: true };
                }
            } catch {
                // Fall through to state-home scan.
            }
        }
    }

    const isDirEntry = (parent: string, entry: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }): boolean => {
        if (entry.isDirectory()) return true;
        if (!entry.isSymbolicLink()) return false;

        try {
            return statSync(join(parent, entry.name)).isDirectory();
        } catch {
            return false;
        }
    };
    const envXdg = process.env['XDG_STATE_HOME'];
    const stateHomes = [...new Set([
        ...(envXdg !== undefined ? [envXdg] : []),
        join(homedir(), '.local', 'state'),
    ])];
    const matchedRepos = new Map<string, string>();

    for (const stateHome of stateHomes) {
        const ladDir = join(stateHome, 'ladstack');

        if (!existsSync(ladDir)) continue;

        let repoDirs;

        try {
            repoDirs = readdirSync(ladDir, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const repoEntry of repoDirs) {
            if (!isDirEntry(ladDir, repoEntry)) continue;

            const repoStateDir = join(ladDir, repoEntry.name);
            let runDirs;

            try {
                runDirs = readdirSync(repoStateDir, { withFileTypes: true });
            } catch {
                continue;
            }

            for (const runEntry of runDirs) {
                if (!isDirEntry(repoStateDir, runEntry) || runEntry.name === 'bench' || runEntry.name === 'starts') continue;

                const statePath = join(repoStateDir, runEntry.name, 'state.json');

                if (!existsSync(statePath)) continue;

                try {
                    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as {
                        runId?: unknown;
                        repository?: unknown;
                        punchLists?: {
                            id?: unknown;
                            file?: unknown;
                            digest?: unknown;
                            branch?: unknown;
                            base?: unknown;
                            occurrence?: unknown;
                            tasks?: { id?: unknown; startCommit?: unknown; endCommit?: unknown; sessionId?: unknown; attempt?: unknown }[];
                        }[];
                    };

                    if (typeof parsed.repository !== 'string' || parsed.repository === '' || !existsSync(parsed.repository)) {
                        continue;
                    }

                    const matchesRun = Array.isArray(parsed.punchLists) && parsed.punchLists.some(
                        (entry) => punchListRunMatchesStored(run, entry, parsed.runId),
                    );

                    if (matchesRun && (concreteCommits.length === 0 || repositoryContainsAllCommits(parsed.repository, concreteCommits))) {
                        let canonicalRepo: string;

                        try {
                            canonicalRepo = realpathSync(parsed.repository);
                        } catch {
                            canonicalRepo = resolve(parsed.repository);
                        }

                        if (!matchedRepos.has(canonicalRepo)) {
                            matchedRepos.set(canonicalRepo, canonicalRepo);
                        }
                    }
                } catch {
                    // Skip unreadable state files.
                }
            }
        }
    }

    if (matchedRepos.size > 1) {
        return { root: undefined, ambiguousCandidates: [...matchedRepos.values()].sort(), unverifiableExternalMatch: false };
    }

    if (matchedRepos.size === 1) {
        const onlyRepo = [...matchedRepos.values()][0]!;

        // AU-34: A run carrying zero task commits matched only via an XDG state scan can NEVER
        // prove repository ownership when another repository runs the same list (even a list
        // stored physically under `onlyRepo`) in an alternate XDG_STATE_HOME or custom store!
        if (concreteCommits.length === 0) {
            return { root: undefined, ambiguousCandidates: [], unverifiableExternalMatch: true };
        }

        // AU-34: Even when task commits exist, sibling clones share identical Git commit SHAs and
        // pre-Wave `develop` generated colliding second-granularity `runId`s (e.g. `20261127-120000`
        // with no UUID). An unprovenanced copy (e.g. `structuredClone`) lacking a globally unique
        // UUID-backed `runId` CANNOT prove ownership against whichever sibling is in `XDG_STATE_HOME`
        // and MUST fail closed rather than dropping repository/ladstack.json validation!
        if (provenance === undefined && !isGloballyUniqueRunId(run.runId)) {
            return { root: undefined, ambiguousCandidates: [], unverifiableExternalMatch: true };
        }

        return { root: onlyRepo, ambiguousCandidates: [], unverifiableExternalMatch: false };
    }

    // AU-34: NEVER walk up from `run.file` to infer a repository root: a punch-list file physically
    // residing under sibling A can be executed against sibling B under an alternate XDG state home
    // or custom store directory, so inferring A from `run.file` would borrow A's files for B!
    return { root: undefined, ambiguousCandidates: [], unverifiableExternalMatch: false };
}

function readRepositorySettingsForRoot(
    repositoryRoot: string | undefined,
): { defaultProfile?: string; repository?: SettingsLayer } {
    if (repositoryRoot === undefined) return {};

    const configPath = join(repositoryRoot, 'ladstack.json');

    if (!existsSync(configPath)) return {};

    // AU-34: Delegate directly to `loadRepositoryConfig` so `extendRun` enforces 100% of CLI
    // `lad validate --repo` repository-configuration validation (missing `defaultProfile`,
    // empty/invalid `gate`, malformed `subagents`, etc.) with zero validation drift.
    const config = loadRepositoryConfig(repositoryRoot);

    return {
        defaultProfile: config.defaultProfile,
        ...(Object.keys(config.settings).length === 0 ? {} : { repository: config.settings }),
    };
}

export function extendRun(
    run: PunchListRun,
    text: string,
    added: TaskRun[],
    before: (string | null)[] = [],
    options: { running?: PunchList; runningText?: string; changed?: PunchList; storeDirectory?: string; repositoryRoot?: string } = {},
): void {
    if (added.length === 0) {
        throw new Error(`cannot extend ${run.id}: no tasks were added`);
    }

    // AU-34: Every added task MUST start in a completely clean, unrun pending state (never pre-done,
    // pre-running, pre-skipped, pre-approved, pre-failed, or carrying execution/repair artifacts).
    for (const task of added) {
        const invalidStatus = task.status !== undefined && task.status !== 'pending';
        const invalidExecution = (task.sessionId ?? null) !== null
            || (task.startCommit ?? null) !== null
            || (task.endCommit ?? null) !== null
            || (task.turns ?? 0) !== 0
            || (task.rounds ?? 0) !== 0
            || (task.result ?? null) !== null
            || (task.attempt ?? 0) !== 0
            || (task.nextMessage ?? null) !== null
            || task.skipped !== undefined
            || task.runnerQuestion === true
            || task.reverify === true
            || (task.questions?.length ?? 0) > 0
            || (task.failures?.length ?? 0) > 0
            || (task.approvedPackages?.length ?? 0) > 0
            || (task.pendingApproval?.length ?? 0) > 0
            || (task.steers?.length ?? 0) > 0
            || (task.recordedFindings?.length ?? 0) > 0
            || (task.proofs?.length ?? 0) > 0
            || (task.origins?.length ?? 0) > 0
            || (task.parkedQuestions?.length ?? 0) > 0
            || (task.turnWorktree ?? null) !== null
            || task.repairJobId !== undefined
            || task.repairVerifyOf !== undefined
            || (task.repairSubjects?.length ?? 0) > 0;

        if (invalidStatus || invalidExecution) {
            throw new Error(`cannot extend ${run.id}: added task ${task.id} must be pending and unrun with clean initial state`);
        }

        if (task.profile !== undefined && findProfile(task.profile) === undefined) {
            throw new Error(`cannot extend ${run.id}: added task ${task.id} has unknown profile "${task.profile}"`);
        }
    }

    const onBase = typeof run.branch === 'string' && run.branch !== '' && run.branch === run.base;
    const isRealDigest = /^[0-9a-f]{64}$/i.test(run.digest);
    const resolvedRepo = resolveRepositoryRootForRun(run, options);

    if (resolvedRepo.ambiguousCandidates.length > 1) {
        throw new Error(`cannot extend ${run.id}: run matches multiple repositories (${resolvedRepo.ambiguousCandidates.join(', ')}); pass options.repositoryRoot or options.storeDirectory`);
    }

    const repositoryRoot = resolvedRepo.root;
    const repoSettings = readRepositorySettingsForRoot(repositoryRoot);
    const ownerAnswersPath = repositoryRoot !== undefined && existsSync(join(repositoryRoot, 'ladstack.json'))
        ? loadRepositoryConfig(repositoryRoot).ownerAnswers
        : 'docs/owner-answers.md';
    const validationOptions = {
        ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
        ...(repoSettings.defaultProfile === undefined ? {} : { defaultProfile: repoSettings.defaultProfile }),
        ...(repoSettings.repository === undefined ? {} : { repository: repoSettings.repository }),
    };
    let parsedText: PunchList | undefined;
    let validationReport: ReturnType<typeof validatePunchListText> | undefined;

    try {
        const parsed = JSON.parse(text) as Partial<PunchList>;

        if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.tasks)) {
            parsedText = parsed as PunchList;
        }
    } catch {
        // Handled below: unparseable bytes can never match options.changed, prove base-branch authority, or satisfy a real digest.
    }

    // AU-34: Always validate the EXACT serialized `text` bytes; reject any mismatch between
    // `options.changed` and `text` so a read-only definition can never smuggle writable bytes!
    if (options.changed !== undefined) {
        if (parsedText === undefined || !isDeepStrictEqual(parsedText, options.changed)) {
            throw new Error(`cannot extend ${run.id}: serialized punch list text does not match supplied changed definition`);
        }
    }

    if (parsedText === undefined) {
        if (onBase) {
            throw new Error(`cannot extend base-branch punch list ${run.id} (${run.base}) without validated read-only task definitions`);
        }

        if (isRealDigest) {
            throw new Error(`cannot extend ${run.id}: serialized punch list revision is not valid JSON with a tasks array`);
        }
    } else {
        // AU-34: Run the production validator (`validatePunchListText`) on the exact serialized bytes
        // with repository context so direct `extendRun` enforces JSON Schema validity (here) AND full
        // semantic/review/repository-path parity (`isRunnable`, enforced right after authority checks)!
        validationReport = validatePunchListText(text, validationOptions);

        if (validationReport.punchList === null) {
            const detail = validationReport.findings.map((finding) => `${finding.where}: ${finding.message}`).join('; ');

            throw new Error(`cannot extend ${run.id}: serialized punch list failed schema validation (${detail})`);
        }
    }

    const changedDoc: PunchList | undefined = parsedText ?? options.changed;
    let verifiedRunning = readDigestMatchedPunchList(run, options.storeDirectory);

    if (verifiedRunning === null && options.runningText !== undefined) {
        if (isRealDigest && digestOf(options.runningText) !== run.digest) {
            throw new Error(`cannot extend ${run.id}: supplied running text does not match pinned digest ${run.digest.slice(0, 12)}`);
        }

        try {
            const parsedRunning = JSON.parse(options.runningText) as Partial<PunchList>;

            if (parsedRunning !== null && typeof parsedRunning === 'object' && Array.isArray(parsedRunning.tasks)) {
                verifiedRunning = parsedRunning as PunchList;
            }
        } catch {
            throw new Error(`cannot extend ${run.id}: supplied running text is malformed JSON`);
        }
    }

    const existingDeclared = run.tasks.filter((task) => task.repairJobId === undefined && task.repairVerifyOf === undefined);

    // AU-34: Always verify that no existing declared task in `run.tasks` disappears in `changedDoc`,
    // and never allow an unverified or forged caller-supplied `options.running` to bypass pinned
    // digest verification or omit an existing task.
    if (run.authoritySnapshot !== undefined) {
        if (repositoryRoot === undefined) {
            throw new Error(`cannot extend ${run.id}: repository root is required to verify pinned authority snapshot`);
        }

        if (changedDoc !== undefined) {
            const driftCheck = verifyAuthoritySnapshot(repositoryRoot, changedDoc, { ownerAnswers: ownerAnswersPath }, run.authoritySnapshot);

            if (!driftCheck.ok) {
                const paths = driftCheck.drifted.map((entry) => entry.logicalPath).join(', ');

                throw new Error(`cannot extend ${run.id}: pinned authority drifted (${paths}); re-admit the updated authority before extending`);
            }
        }
    }

    if (changedDoc !== undefined) {
        const changedIds = new Set(changedDoc.tasks.map((task) => task.id));
        const missingExisting = existingDeclared.find((task) => !changedIds.has(task.id));

        if (missingExisting !== undefined) {
            throw new Error(`cannot extend ${run.id}: task ${missingExisting.id} was removed`);
        }
    }

    if (options.running !== undefined) {
        if (verifiedRunning !== null) {
            if (!isDeepStrictEqual(options.running, verifiedRunning)) {
                throw new Error(`cannot extend ${run.id}: supplied running definition does not match pinned digest ${run.digest.slice(0, 12)}`);
            }
        } else if (isRealDigest) {
            const compact = JSON.stringify(options.running);
            const pretty = JSON.stringify(options.running, null, 2);
            const matchesPinnedDigest = digestOf(compact) === run.digest
                || digestOf(`${compact}\n`) === run.digest
                || digestOf(pretty) === run.digest
                || digestOf(`${pretty}\n`) === run.digest;

            if (!matchesPinnedDigest) {
                throw new Error(`cannot extend ${run.id}: supplied running definition cannot be verified against pinned digest ${run.digest.slice(0, 12)}`);
            }
        }

        const suppliedRunningIds = new Set(options.running.tasks.map((task) => task.id));
        const missingFromRunning = existingDeclared.find((task) => !suppliedRunningIds.has(task.id));

        if (missingFromRunning !== undefined) {
            throw new Error(`cannot extend ${run.id}: supplied running definition omits existing task ${missingFromRunning.id}`);
        }
    }

    const runningDoc: PunchList | undefined = verifiedRunning ?? options.running;
    let effectiveBefore: (string | null)[] = before;

    // AU-34: Enforce the complete revision delta inside direct `extendRun`, rejecting ANY removed
    // or altered existing task, changed top-level field, unverifiable drift against a real digest,
    // or mismatched/divergent insertion order!
    if (changedDoc !== undefined) {
        const startedIds = new Set(run.tasks.filter((task) => hasBegun(task)).map((task) => task.id));

        if (runningDoc !== undefined) {
            const delta = addedTasks(runningDoc, changedDoc, startedIds);

            if ('problem' in delta) {
                throw new Error(`cannot extend ${run.id}: ${delta.problem}`);
            }

            const expectedAddedIds = delta.tasks.map((task) => task.id);
            const suppliedAddedIds = added.map((task) => task.id);

            if (!isDeepStrictEqual(expectedAddedIds, suppliedAddedIds)) {
                throw new Error(`cannot extend ${run.id}: supplied added tasks (${suppliedAddedIds.join(', ')}) do not match revision delta (${expectedAddedIds.join(', ')})`);
            }

            if (before.length > 0 && !isDeepStrictEqual(delta.before, added.map((_, idx) => before[idx] ?? null))) {
                throw new Error(`cannot extend ${run.id}: supplied insertion positions do not match revision delta`);
            }

            effectiveBefore = before.length > 0 ? before : delta.before;
        } else {
            if (/^[0-9a-f]{64}$/i.test(run.digest)) {
                throw new Error(`cannot extend ${run.id}: cannot verify unchanged tasks and fields without the digest-matched prior punch list (${run.digest.slice(0, 12)})`);
            }

            const allowedIds = new Set([...existingDeclared.map((task) => task.id), ...added.map((task) => task.id)]);
            const unexpectedAdded = changedDoc.tasks.find((task) => !allowedIds.has(task.id));

            if (unexpectedAdded !== undefined) {
                throw new Error(`cannot extend ${run.id}: revision adds unannounced task ${unexpectedAdded.id}`);
            }

            const existingSet = new Set(existingDeclared.map((task) => task.id));
            const derivedBefore: (string | null)[] = [];

            for (const addedTask of added) {
                const pos = changedDoc.tasks.findIndex((task) => task.id === addedTask.id);

                if (pos === -1) {
                    throw new Error(`cannot extend ${run.id}: added task ${addedTask.id} is absent from serialized punch list`);
                }

                const passed = changedDoc.tasks.slice(pos + 1).find((entry) => existingSet.has(entry.id) && startedIds.has(entry.id));

                if (passed !== undefined) {
                    throw new Error(`cannot extend ${run.id}: the new task ${addedTask.id} comes before ${passed.id}, which has started`);
                }

                const nextExisting = changedDoc.tasks.slice(pos + 1).find((entry) => existingSet.has(entry.id));

                derivedBefore.push(nextExisting?.id ?? null);
            }

            if (before.length > 0 && !isDeepStrictEqual(derivedBefore, added.map((_, idx) => before[idx] ?? null))) {
                throw new Error(`cannot extend ${run.id}: supplied insertion positions do not match serialized task order`);
            }

            effectiveBefore = before.length > 0 ? before : derivedBefore;
        }
    }

    // AU-34: Enforce base-branch authority unconditionally on every call against exact parsed bytes.
    if (onBase) {
        if (parsedText === undefined || changedDoc === undefined) {
            throw new Error(`cannot extend base-branch punch list ${run.id} (${run.base}) without validated read-only task definitions`);
        }

        const authorityError = extensionAuthorityProblem(run, runningDoc ?? changedDoc, changedDoc);

        if (authorityError !== null) {
            throw new Error(authorityError);
        }

        const defsById = new Map(changedDoc.tasks.map((task) => [task.id, task]));

        for (const task of added) {
            const def = defsById.get(task.id);

            if (def === undefined || def.allowed !== 'read-only') {
                throw new Error(`cannot add writable or unverified task ${task.id} to punch list ${run.id} running on base branch ${run.base}`);
            }
        }
    } else if (runningDoc !== undefined && changedDoc !== undefined) {
        const authorityError = extensionAuthorityProblem(run, runningDoc, changedDoc);

        if (authorityError !== null) {
            throw new Error(authorityError);
        }
    }

    // AU-34: Enforce full production validator semantic/review/repository-path parity (`validatePunchListText`)
    // so direct `extendRun` rejects unknown/self dependencies, undeclared requirements, missing proof
    // coverage, missing relative/absolute `readFirst` files, duplicate IDs, missing goals/checks, or
    // newly introduced review-tail violations identically to `lad validate`!
    if (validationReport !== undefined) {
        const baselineReviewMessages = new Set(
            runningDoc === undefined
                ? []
                : validatePunchListText(JSON.stringify(runningDoc), validationOptions)
                    .findings
                    .filter((finding) => finding.severity !== 'warning' && finding.message.includes('the punch list changes code, so it ends with its reviews'))
                    .map((finding) => finding.message),
        );
        const validationProblems = validationReport.findings.filter(
            (finding) => finding.severity !== 'warning' && !baselineReviewMessages.has(finding.message),
        );

        if (validationProblems.length > 0) {
            const detail = validationProblems.map((finding) => `${finding.where}: ${finding.message}`).join('; ');

            throw new Error(`cannot extend ${run.id}: serialized punch list failed validation (${detail})`);
        }

        if (resolvedRepo.unverifiableExternalMatch) {
            throw new Error(`cannot extend ${run.id}: cannot uniquely identify owning repository across state homes for unprovenanced or commitless run; pass options.repositoryRoot or options.storeDirectory`);
        }

        // AU-34: When no repository root can be verified, fail closed on EVERY repository-dependent
        // validation check that `validatePunchListText(..., { repositoryRoot, defaultProfile })`
        // performs across the ENTIRE punch list: all 5 path-bearing positions AND any task setting
        // `effort` without an explicit `profile` (which relies on `ladstack.json` `defaultProfile`)!
        if (repositoryRoot === undefined && changedDoc !== undefined) {
            const pathChecks: { where: string; path: string }[] = [
                ...changedDoc.authority
                    .map((source, idx) => ({ where: `authority[${idx}].path`, path: source.path }))
                    .filter((entry) => entry.path !== 'ladstack.json'),
                ...(changedDoc.dependsOn ?? []).map((dep, idx) => ({ where: `dependsOn[${idx}].punchList`, path: dep.punchList })),
                ...(changedDoc.readFirst ?? []).map((source, idx) => ({ where: `readFirst[${idx}].path`, path: source.path })),
                ...changedDoc.tasks.flatMap((taskDef) => (taskDef.readFirst ?? []).map((source) => ({ where: `${taskDef.id}.readFirst`, path: source.path }))),
            ];

            for (const { where, path } of pathChecks) {
                if (!isAbsolute(path)) {
                    throw new Error(`cannot extend ${run.id}: ${where} path "${path}" requires a resolved repository root; pass options.repositoryRoot or options.storeDirectory`);
                }

                if (!existsSync(path)) {
                    throw new Error(`cannot extend ${run.id}: ${where} path "${path}" does not exist`);
                }
            }

            const listDefaultProfile = changedDoc.defaults?.profile !== undefined && changedDoc.defaults.profile !== ''
                ? changedDoc.defaults.profile
                : undefined;
            const hasConcreteRepoIdentity = runConcreteTaskCommits(run).length > 0
                || (typeof run.runId === 'string' && run.runId !== '');

            for (const taskDef of changedDoc.tasks) {
                const effectiveProfile = (taskDef.profile !== undefined && taskDef.profile !== '')
                    ? taskDef.profile
                    : listDefaultProfile;
                const effectiveEffort = taskDef.effort ?? changedDoc.defaults?.effort;
                const effectiveSubagentProfile = taskDef.subagents?.profile ?? changedDoc.defaults?.subagents?.profile;
                const effectiveSubagentEffort = taskDef.subagents?.effort ?? changedDoc.defaults?.subagents?.effort;

                if (effectiveProfile === undefined) {
                    if (effectiveEffort !== undefined) {
                        throw new Error(`cannot extend ${run.id}: ${taskDef.id} inherits effort ("${effectiveEffort}") without an explicit profile and requires a resolved repository root to validate against ladstack.json; pass options.repositoryRoot or options.storeDirectory`);
                    }

                    if (effectiveSubagentProfile !== undefined || effectiveSubagentEffort !== undefined) {
                        throw new Error(`cannot extend ${run.id}: ${taskDef.id} inherits subagent settings without an explicit profile and requires a resolved repository root to validate against ladstack.json; pass options.repositoryRoot or options.storeDirectory`);
                    }
                }

                // AU-34: Even when a task (or defaults) names an explicit profile, any omitted
                // `effort`, `subagents.profile`, or `subagents.effort` inherits from `ladstack.json`
                // (`defaultEffort` / `subagents`). Without a verified repository root, `extendRun`
                // cannot prove repository-inherited settings are valid for that profile and must fail closed.
                const inheritsFromRepoSettings = effectiveEffort === undefined
                    || effectiveSubagentProfile === undefined
                    || effectiveSubagentEffort === undefined;

                if (inheritsFromRepoSettings && (effectiveProfile !== undefined || hasConcreteRepoIdentity)) {
                    throw new Error(`cannot extend ${run.id}: ${taskDef.id} inherits repository settings from ladstack.json and requires a resolved repository root to validate; pass options.repositoryRoot or options.storeDirectory`);
                }
            }
        }
    }

    // AU-34: Validate each added task's profile eligibility, declared profile consistency, runtime settings, and effective vendor graph.
    if (changedDoc !== undefined) {
        const defsById = new Map(changedDoc.tasks.map((task) => [task.id, task]));

        for (const task of added) {
            const def = defsById.get(task.id);

            if (def === undefined) continue;

            if (task.profile !== undefined) {
                const profile = findProfile(task.profile);

                if (profile === undefined) {
                    throw new Error(`cannot extend ${run.id}: added task ${task.id} has unknown profile "${task.profile}"`);
                }

                const roleErr = roleEligibilityProblem(profile, def.allowed);

                if (roleErr !== null) {
                    throw new Error(`cannot extend ${run.id}: ${task.id}: ${roleErr}`);
                }

                if (def.profile !== undefined && def.profile !== task.profile) {
                    throw new Error(`cannot extend ${run.id}: added task ${task.id} profile "${task.profile}" does not match declared profile "${def.profile}"`);
                }

                const runtimeSettingsProblems = settingsProblems({
                    profile: task.profile,
                    effort: task.effort ?? def.effort ?? changedDoc.defaults?.effort ?? repoSettings.repository?.effort ?? profile.effort,
                    subagentProfile: task.subagentProfile ?? def.subagents?.profile ?? changedDoc.defaults?.subagents?.profile ?? repoSettings.repository?.subagentProfile ?? null,
                    subagentEffort: task.subagentEffort ?? def.subagents?.effort ?? changedDoc.defaults?.subagents?.effort ?? repoSettings.repository?.subagentEffort ?? null,
                });

                if (runtimeSettingsProblems.length > 0) {
                    throw new Error(`cannot extend ${run.id}: ${task.id}: ${runtimeSettingsProblems.join('; ')}`);
                }
            }
        }

        const vendorErr = effectiveVendorGraphProblem(changedDoc, [...run.tasks, ...added], repoSettings);

        if (vendorErr !== null) {
            throw new Error(`cannot extend ${run.id}: ${vendorErr}`);
        }
    }

    const existingIds = new Set(run.tasks.map((entry) => entry.id));

    for (const task of added) {
        if (existingIds.has(task.id)) {
            throw new Error(`cannot extend ${run.id}: task ${task.id} already exists`);
        }

        existingIds.add(task.id);
    }

    const nextTasks = run.tasks.map((entry) => (
        entry.status === 'running' && !hasBegun(entry)
            ? { ...entry, status: 'pending' as const, startCommit: null }
            : entry
    ));

    added.forEach((task, index) => {
        const next = effectiveBefore[index] ?? null;

        if (next !== null) {
            const at = nextTasks.findIndex((entry) => entry.id === next);

            if (at === -1) {
                throw new Error(`cannot extend ${run.id}: anchor task ${next} does not exist`);
            }

            nextTasks.splice(at, 0, task);
        } else {
            nextTasks.push(task);
        }
    });

    if (changedDoc !== undefined) {
        const nextDeclaredIds = nextTasks
            .filter((entry) => entry.repairJobId === undefined && entry.repairVerifyOf === undefined)
            .map((entry) => entry.id);
        const serializedIds = changedDoc.tasks.map((entry) => entry.id);

        if (!isDeepStrictEqual(nextDeclaredIds, serializedIds)) {
            throw new Error(`cannot extend ${run.id}: resulting task order (${nextDeclaredIds.join(', ')}) does not match serialized punch list (${serializedIds.join(', ')})`);
        }
    }

    // Apply validated mutations atomically only after every precondition has passed.
    run.tasks = nextTasks;
    run.digest = digestOf(text);

    if (run.status !== 'pending') {
        run.status = 'running';
    }
}
