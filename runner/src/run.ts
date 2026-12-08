import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { hydrateWorktreeRuntime } from './candidate.ts';
import { ProofRestoreError, verifyTask } from './checks.ts';
import { createJevQuestionClassifierFromEnv } from './classifier.ts';
import type { QuestionClassifier } from './classifier.ts';
import type { RepositoryConfig } from './config.ts';
import { agyDriver } from './drivers/agy.ts';
import { claudeDriver } from './drivers/claude.ts';
import { codexDriver } from './drivers/codex.ts';
import type { Driver, FeedEvent, TurnOutcome } from './drivers/driver.ts';
import { endpointDriver } from './drivers/endpoint.ts';
import type { EndpointScope } from './drivers/endpoint.ts';
import { bwrapReadOnlyWorks, programPath, runShell, tail } from './exec.ts';
import type { BwrapBindPair, ShellOutcome } from './exec.ts';
import { readDigestMatchedPunchList } from './extend.ts';
import { Git } from './git.ts';
import { guidanceDirectory } from './guidance.ts';
import { notesToCheck, recordReviews } from './ledger.ts';
import { copyNotesToEvents, notesFile, readNotes } from './notes.ts';
import { findProfile, resolveEndpointProfile, resolveSettings, roleEligibilityProblem, runtimeCommand, settingsProblems } from './profiles.ts';
import type { AgentSettings, EndpointBinding, Profile, QualificationRecord, Runtime } from './profiles.ts';
import { blindDisclosurePrompt, maxRepairRounds, repairMessage, reportsFixedFindings, restartedSessionPrompt, resumeMessage, steerMessage, stoppedTurnMessage, taskPrompt } from './prompt.ts';
import { auditManifest, BlindAuditSession, briefFor, briefSubjects, requirementsToJudge, sealAuditBrief } from './audit.ts';
import type { ColdCandidate, ColdCandidateDisposition } from './audit.ts';
import { formalFindingToReviewFinding, mergeSameAttemptFinding, missingCriticalProofReason, taskRunFindings, unresolvedCriticalSubjects } from './findings.ts';
import { captureAuthoritySnapshot, compileObligations, digestOfJson, sha256Hex, verifyAuthoritySnapshot } from './kernel.ts';
import type { GroupReply, PhaseContract } from './kernel.ts';
import { findingOrigins, materializeGitFourCell, reviewedRange, runFourCellIntervention } from './origins.ts';
import type { CausalNomination, FourCellReplayResult } from './origins.ts';
import { atomicWriteFile, canonicalGitCommonDir, cleanGitEnv, lockedAppendRawJsonlLine, requireRepositoryLease } from './ownership.ts';
import type { SettledExecutionPacket } from './rules.ts';
import type { RepositoryLease } from './ownership.ts';
import { canonicalReplyDigest, prepareGateRuntimeMounts, publish, receiptRefFor, reconcile, validateGroupReplyShape } from './publisher.ts';
import type { PublicationHooks, PublicationResult } from './publisher.ts';
import { autoFix, defaultRiskBar } from './risk.ts';
import type { RiskBar } from './risk.ts';
import { buildTasks, changesNothing, effectiveVendorGraphProblem, firstAuditId, reviewSteps, sameVendorReview, tailIds } from './punch-list.ts';
import type { Allowed, PunchList, Task } from './punch-list.ts';
import { repeatedFailureKinds } from './report.ts';
import { decodePhase, findingIdsIn, phaseContractForTask, phaseWire, taskResultProblems } from './result.ts';
import type { TaskResult } from './result.ts';
import { runtimeResultSchema } from './schemas.ts';
import { flushPendingEvents, queuePendingEvents } from './state.ts';
import type { InboxItem, PunchListRun, Question, RunState, RunStatus, RunStore, TaskRun } from './state.ts';

export interface RunContext {
    root: string;
    config: RepositoryConfig;
    store: RunStore;
    git: Git;
    print: (line: string) => void;
    /** Set when the user presses Ctrl-C; the run stops after the current turn. */
    interrupted: boolean;
    /** Set by a stop request; the run stops before it starts another turn. */
    stopRequested?: boolean;
    /** How often the runner reads the run's inbox while a turn runs. Tests shorten it. */
    inboxIntervalMs?: number;
    /** Replaces the real drivers, so tests can script an agent. */
    drivers?: Partial<Record<Runtime, Driver>>;
    /** Exclusive OS repository lease already acquired by the caller. */
    lease?: RepositoryLease;
    /** Optional deterministic fault-injection hooks for publication tests. */
    publicationHooks?: PublicationHooks;
    /** Optional Layer-2 semantic classifier for unstructured/legacy free-form rare-Critical questions (AU-10). */
    questionClassifier?: QuestionClassifier;
    /** Signed endpoint qualification records keyed by deploymentDigest (PL-2 R-1). */
    endpointQualifications?: Readonly<Record<string, QualificationRecord>>;
    /** Controller factory constructing a bound `EndpointScope` for qualified endpoint turns (PL-2 R-1). */
    endpointScopeFactory?: (input: {
        profile: Profile;
        binding: EndpointBinding;
        qualification: QualificationRecord;
        run: PunchListRun;
        task: Task;
        taskRun: TaskRun;
        occurrence: number;
        cwd?: string;
    }) => EndpointScope;
    /** Optional Wave 3 settled finite-rule execution packets delivered to execution tiers (PL-3 R-1). */
    settledPackets?: readonly SettledExecutionPacket[];
    /** Optional Wave 3 four-cell causal intervention hook invoked when tracing audit findings (PL-3 R-4). */
    causalReplay?: (nomination: CausalNomination) => Promise<FourCellReplayResult>;
}

const drivers: Partial<Record<Runtime, Driver>> = { claude: claudeDriver, codex: codexDriver, agy: agyDriver, endpoint: endpointDriver };

/** Reads a punch list and stops the run if the file changed since the run began. */
export function loadPunchList(run: PunchListRun): PunchList {
    const text = readFileSync(run.file, 'utf8');

    if (createHash('sha256').update(text).digest('hex') !== run.digest) {
        throw new Error(`${run.file} changed since the run started; the runner never runs a punch list that moved under it`);
    }

    return JSON.parse(text) as PunchList;
}

function halt(state: RunState, context: RunContext, status: RunStatus, reason: string): false {
    state.status = status;
    state.reason = reason;
    context.store.save(state);
    context.store.event({ type: 'run.halted', status, reason });
    context.print(`\n■ ${status}: ${reason}`);

    return false;
}

/** A row of the console. A subagent's rows start with a dotted bar, so they stand apart from the main agent's. */
function feedLine(event: FeedEvent): string {
    const line = mainFeedLine(event);

    return event.agent === undefined ? line : line.replace(/^ {2}/, '  ┊ ');
}

const SUBAGENT_WORDS = { started: 'started', completed: 'finished', failed: 'failed', stopped: 'was stopped' };

function mainFeedLine(event: FeedEvent): string {
    switch (event.kind) {
        case 'subagent':
            return `  ${event.state === 'started' ? '⇢' : '⇠'} subagent ${SUBAGENT_WORDS[event.state]}: ${event.label}${event.agentType === '' ? '' : ` (${event.agentType})`}`;
        case 'session':
            return `  · session ${event.sessionId}`;
        case 'message':
            return `  » ${event.text}`;
        case 'command':
            return `  $ ${event.command.replace(/\s+/g, ' ').slice(0, 160)}${event.exitCode === null ? '' : ` → ${event.exitCode}`}`;
        case 'file':
            return `  ✎ ${event.path} (${event.change})`;
        case 'read':
            return `  ⚙ Read ${event.path}`;
        case 'tool':
            return `  ⚙ ${event.name} ${event.detail}`;
        case 'usage':
            return `  · ${event.detail}`;
        case 'error':
            return `  ! ${event.text}`;
    }
}

function synthesizeRepairTask(taskRun: TaskRun): Task | undefined {
    if (taskRun.repairJobId !== undefined && taskRun.repairSubjects !== undefined) {
        const ids = taskRun.repairSubjects.map((subject) => subject.findingId).join(', ');

        return {
            id: taskRun.id,
            title: `Bounded repair for ${ids}`,
            mode: 'REMEDIATION',
            profile: taskRun.profile,
            goal: `Fix operator-selected Critical findings (${ids}) with discriminating proof tests.`,
            allowed: 'code',
            steps: [`Fix each selected Critical finding (${ids}) and verify with its proof test.`],
            outcomes: [`Each selected Critical finding (${ids}) has a committed fix and verified proof.`],
            checks: ['true'],
        };
    }

    if (taskRun.repairVerifyOf !== undefined) {
        return {
            id: taskRun.id,
            title: `Independent verification of ${taskRun.repairVerifyOf}`,
            mode: 'CLOSING_AUDIT',
            profile: taskRun.profile,
            goal: `Independently audit the commits made by bounded repair job ${taskRun.repairVerifyOf}.`,
            allowed: 'read-only',
            steps: [`Inspect the commits made by ${taskRun.repairVerifyOf} and report any remaining or introduced defects.`],
            outcomes: ['Repair commits are independently audited.'],
        };
    }

    return undefined;
}

function lockTreeReadOnly(path: string): void {
    const st = lstatSync(path);

    if (st.isSymbolicLink()) return;

    if (st.isDirectory()) {
        for (const entry of readdirSync(path)) {
            lockTreeReadOnly(join(path, entry));
        }

        chmodSync(path, st.mode & ~0o222);
    } else if (st.isFile()) {
        chmodSync(path, st.mode & ~0o222);
    }
}

function unlockTreeWritable(path: string): void {
    if (!existsSync(path)) return;

    try {
        const st = lstatSync(path);

        if (st.isSymbolicLink()) return;

        if (st.isDirectory()) {
            chmodSync(path, st.mode | 0o700);

            for (const entry of readdirSync(path)) {
                unlockTreeWritable(join(path, entry));
            }
        } else if (st.isFile()) {
            chmodSync(path, st.mode | 0o600);
        }
    } catch {
        // Best-effort permission restoration before cleanup.
    }
}

/**
 * Materializes a controller-owned immutable read-only snapshot of `targetRef` (defaulting to HEAD,
 * or the punch list's topic branch when `root` is checked out elsewhere — AU-61), a private writable
 * scratch directory (`TMPDIR`), AND an isolated per-task private note box (`noteBoxFile`) so a
 * read-only turn NEVER receives write access to the shared occurrence notes directory or any sibling
 * task's notes, and has no remote or path into canonical `.git` (AU-1).
 */
function prepareReadOnlyWorkspace(
    git: Git,
    root: string,
    storeDirectory: string,
    label: string,
    canonicalNotesPath: string,
    targetRef = 'HEAD',
): { sourceDir: string; scratchDir: string; noteBoxDir: string; noteBoxFile: string; receiptFile: string; targetOid: string; roBindPairs: BwrapBindPair[]; rwBindPairs: BwrapBindPair[]; syncNotes: (strict?: boolean) => void; cleanup: () => void } {
    // Use a deterministic per-task path (cleaned fresh before every turn) so runtimes like Claude Code
    // that key `--resume` session lookup by encoded `cwd` find prior turns reliably across answers/resumes.
    const safeLabel = label.replace(/[^A-Za-z0-9._-]/g, '-');
    const base = join(storeDirectory, 'readonly', safeLabel);
    const sourceDir = join(base, 'source');
    const scratchDir = join(base, 'scratch');
    const noteBoxDir = join(base, 'note-box');
    const noteBoxFile = join(noteBoxDir, basename(canonicalNotesPath));
    const receiptFile = join(noteBoxDir, 'durable-receipts.jsonl');
    const env = cleanGitEnv();
    const objectFormat = git.objectFormat();
    const isRawOid = /^[0-9a-f]{40,64}$/i.test(targetRef);
    const targetOid = targetRef === 'HEAD' ? git.head() : (isRawOid ? targetRef : git.resolve(targetRef));
    const fetchSpec = targetRef === 'HEAD' ? 'HEAD' : (isRawOid ? targetRef : `refs/heads/${targetRef}`);

    if (existsSync(base)) {
        unlockTreeWritable(base);
        rmSync(base, { recursive: true, force: true });
    }

    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    mkdirSync(noteBoxDir, { recursive: true, mode: 0o700 });

    let syncedLines = 0;

    if (existsSync(canonicalNotesPath)) {
        copyFileSync(canonicalNotesPath, noteBoxFile);
        syncedLines = readFileSync(noteBoxFile, 'utf8').split('\n').filter((line) => line.trim() !== '').length;
    } else {
        writeFileSync(noteBoxFile, '');
    }

    writeFileSync(receiptFile, '');

    const syncNotes = (strict = false): void => {
        if (!existsSync(noteBoxFile)) return;

        try {
            const lines = readFileSync(noteBoxFile, 'utf8').split('\n').filter((line) => line.trim() !== '');

            if (lines.length <= syncedLines) return;

            mkdirSync(dirname(canonicalNotesPath), { recursive: true });

            for (const line of lines.slice(syncedLines)) {
                lockedAppendRawJsonlLine(canonicalNotesPath, line);
                syncedLines += 1;

                try {
                    const parsed = JSON.parse(line) as { recordId?: unknown };

                    if (typeof parsed.recordId === 'string' && parsed.recordId !== '') {
                        appendFileSync(receiptFile, `${parsed.recordId}\n`);
                    }
                } catch {
                    // Non-JSON or legacy note without recordId.
                }
            }
        } catch (error) {
            if (strict) {
                throw new Error(`durable note delivery failed before note-box cleanup: ${(error as Error).message}`);
            }
            // Do not crash note polling on transient partial write; final strict sync runs before cleanup.
        }
    };

    const runGit = (args: string[]): void => {
        const res = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: sourceDir, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

        if (res.status !== 0) {
            throw new Error(`failed to materialize read-only workspace (git ${args.join(' ')}): ${res.stderr.trim()}`);
        }
    };

    let runtimeMounts: ReturnType<typeof prepareGateRuntimeMounts> | null = null;

    try {
        runGit(['init', '--quiet', `--object-format=${objectFormat}`]);
        runGit(['fetch', '--no-tags', '--quiet', root, fetchSpec]);
        runGit(['checkout', '--quiet', '--detach', targetOid]);
        hydrateWorktreeRuntime(root, sourceDir);
        runtimeMounts = prepareGateRuntimeMounts(root, sourceDir, realpathSync(sourceDir), realpathSync(scratchDir));
        lockTreeReadOnly(sourceDir);
    } catch (error) {
        runtimeMounts?.cleanup();
        unlockTreeWritable(base);
        rmSync(base, { recursive: true, force: true });
        throw error;
    }

    return {
        sourceDir,
        scratchDir,
        noteBoxDir,
        noteBoxFile,
        receiptFile,
        targetOid,
        roBindPairs: runtimeMounts.roBindPairs,
        rwBindPairs: runtimeMounts.rwBindPairs,
        syncNotes,
        cleanup: () => {
            syncNotes(true);
            unlockTreeWritable(base);
            runtimeMounts?.cleanup();
            rmSync(base, { recursive: true, force: true });
        },
    };
}

function conflictsWithParkedList(candidate: PunchListRun, parkedLists: readonly PunchListRun[]): boolean {
    return parkedLists.some((parked) => parked.branch === candidate.branch || parked.branch === candidate.base || parked.base === candidate.base);
}

interface WritableTurnWorkspace {
    readonly worktreeDir: string;
    readonly git: Git;
    readonly preTurnHead: string;
    readonly branch: string;
    readonly candidateRef: string;
    checkpoint(): string;
    publish(): void;
    release(): void;
}

function attachWritableTurnWorkspace(
    git: Git,
    sourceRoot: string,
    worktreeDir: string,
    branch: string,
    preTurnHead: string,
    candidateRef = `refs/lad/candidates/${basename(worktreeDir).replace(/[^A-Za-z0-9._-]/g, '-')}`,
    hydrate = true,
): WritableTurnWorkspace {
    const wtGit = new Git(worktreeDir);

    // PL-1 R-3: If a legacy/pre-remediation worktree is still attached directly to `refs/heads/${branch}`,
    // detach it at its current HEAD BEFORE any turn or fallback commit can advance the public branch!
    if (wtGit.currentBranch() === branch) {
        const wtHead = wtGit.head();

        wtGit.detachAt(wtHead);
        git.setInternalRef(candidateRef, wtHead);
    }

    if (git.atCommitWithPaths !== Git.prototype.atCommitWithPaths) {
        wtGit.atCommitWithPaths = git.atCommitWithPaths.bind(git);
    }

    if (hydrate) {
        hydrateWorktreeRuntime(sourceRoot, worktreeDir);
    }

    let released = false;

    return {
        worktreeDir,
        git: wtGit,
        preTurnHead,
        branch,
        candidateRef,
        checkpoint: () => {
            const head = wtGit.head();

            git.setInternalRef(candidateRef, head);

            return head;
        },
        publish: () => {
            const head = wtGit.head();
            const currentRef = git.branchExists(branch) ? git.resolve(branch) : preTurnHead;

            if (head === preTurnHead) {
                // PL-1 R-3: Even when the candidate made no new commit, refuse to complete if an
                // intervening concurrent commit moved refs/heads/${branch} away from preTurnHead!
                if (currentRef !== preTurnHead) {
                    throw new Error(`concurrent commit moved ${branch} from ${preTurnHead} to ${currentRef} during no-change turn`);
                }
            } else if (currentRef !== head) {
                // PL-1 R-3: Compare-and-swap strictly against `preTurnHead` (captured when the candidate was created),
                // NEVER against the live tip — so an intervening concurrent commit on `refs/heads/${branch}` is NEVER overwritten!
                // Only skip CAS when `refs/heads/${branch}` is already at the exact target `head` (idempotent legacy recovery).
                git.compareAndSwapBranch(branch, head, preTurnHead);
            }

            git.deleteInternalRef(candidateRef);
        },
        release: () => {
            if (released) return;

            released = true;
            git.removeLockedWorktree(worktreeDir);
            rmSync(worktreeDir, { recursive: true, force: true });

            // Reattach `root` onto `branch` ONLY when `root` remained cleanly detached at `preTurnHead`.
            try {
                if (git.currentBranch() === '' && git.head() === preTurnHead && git.dirtyPaths().length === 0) {
                    git.switchTo(branch);
                }
            } catch {
                // Never force over an intervening operator branch switch or uncommitted edit in `root`.
            }
        },
    };
}

/**
 * Verifies that `candidatePath` is genuinely a live, locked, registered controller turn worktree
 * belonging to `root`'s repository, strictly contained inside `<storeDirectory>/turns/`, and
 * currently checked out on `branch` (AU-20).
 */
function isVerifiedControllerWorktree(
    git: Git,
    root: string,
    storeDirectory: string,
    branch: string,
    candidatePath: string,
): boolean {
    if (candidatePath === '' || !existsSync(candidatePath)) return false;

    const turnsDir = join(storeDirectory, 'turns');

    if (!existsSync(turnsDir)) return false;

    let candReal: string;
    let turnsReal: string;
    let rootCommon: string;
    let candCommon: string;

    try {
        candReal = realpathSync(candidatePath);
        turnsReal = realpathSync(turnsDir);
        rootCommon = canonicalGitCommonDir(root);
        candCommon = canonicalGitCommonDir(candReal);
    } catch {
        return false;
    }

    const rel = relative(turnsReal, candReal);

    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        return false;
    }

    if (candCommon !== rootCommon) {
        return false;
    }

    const fullRef = `refs/heads/${branch}`;
    const registered = git.worktrees().find((wt) => {
        try {
            return realpathSync(wt.path) === candReal;
        } catch {
            return wt.path === candidatePath;
        }
    });

    if (registered === undefined || registered.locked !== true) {
        return false;
    }

    if (registered.branch !== null && registered.branch !== '' && registered.branch !== fullRef) {
        return false;
    }

    try {
        const current = new Git(candReal).currentBranch();

        return current === '' || current === branch;
    } catch {
        return false;
    }
}

/**
 * Finds an existing live, verified, locked controller-owned turn worktree holding `branch`
 * or a private detached checkpoint for `branch`.
 * When `recordedPath` is provided, strictly validates THAT exact path without silently falling
 * back to another worktree or unowned checkout (AU-20, AU-61).
 */
function findLiveControllerWorktree(
    git: Git,
    root: string,
    storeDirectory: string,
    branch: string,
    recordedPath?: string | null,
): string | null {
    if (recordedPath !== undefined && recordedPath !== null && recordedPath !== '') {
        return isVerifiedControllerWorktree(git, root, storeDirectory, branch, recordedPath) ? recordedPath : null;
    }

    const fullRef = `refs/heads/${branch}`;

    for (const wt of git.worktrees()) {
        if (wt.locked !== true) continue;
        if (wt.branch !== null && wt.branch !== '' && wt.branch !== fullRef) continue;

        if (isVerifiedControllerWorktree(git, root, storeDirectory, branch, wt.path)) {
            return wt.path;
        }
    }

    return null;
}

/**
 * Materializes an exclusive controller-owned locked private-checkpoint Git worktree detached at
 * `branch`'s tip before detaching `root`, so worker writes and fallback commits NEVER advance
 * `refs/heads/${branch}` before verification succeeds (PL-1 R-3, AU-20, AU-61).
 */
function prepareWritableTurnWorkspace(
    git: Git,
    sourceRoot: string,
    storeDirectory: string,
    branch: string,
    label: string,
): WritableTurnWorkspace {
    const preTurnHead = git.branchExists(branch) ? git.resolve(branch) : git.head();
    const worktreeDir = join(storeDirectory, 'turns', `${label}-${randomUUID().slice(0, 8)}`);
    const candidateRef = `refs/lad/candidates/${basename(worktreeDir).replace(/[^A-Za-z0-9._-]/g, '-')}`;

    mkdirSync(dirname(worktreeDir), { recursive: true });

    const added = git.addLockedDetachedWorktree(worktreeDir, preTurnHead, `lad-turn-${label}`);

    if (!added.ok) {
        throw new Error(`failed to acquire exclusive turn worktree on ${branch}: ${added.stderr}`);
    }

    git.setInternalRef(candidateRef, preTurnHead);

    try {
        hydrateWorktreeRuntime(sourceRoot, worktreeDir);

        if (git.currentBranch() === branch) {
            git.detachAt(preTurnHead);
        }
    } catch (error) {
        git.deleteInternalRef(candidateRef);
        git.removeLockedWorktree(worktreeDir);
        rmSync(worktreeDir, { recursive: true, force: true });
        throw error;
    }

    return attachWritableTurnWorkspace(git, sourceRoot, worktreeDir, branch, preTurnHead, candidateRef, false);
}
export function settingsOf(taskRun: TaskRun): AgentSettings {
    return {
        profile: taskRun.profile,
        effort: taskRun.effort ?? findProfile(taskRun.profile)?.effort ?? '',
        subagentProfile: taskRun.subagentProfile ?? null,
        subagentEffort: taskRun.subagentEffort ?? null,
    };
}

/**
 * Applies a settings request to the tasks it names. A task that has finished keeps its settings, and a
 * task whose session has started keeps its model, because a session belongs to one runtime and model.
 * Nothing changes when one of the tasks would get settings that can't run; the reason is recorded.
 */
function applySettings(state: RunState, request: Extract<InboxItem, { kind: 'set' }>, context: Pick<RunContext, 'store' | 'print'>): void {
    const reject = (reason: string): void => {
        context.store.event({ type: 'settings.rejected', task: request.task, settings: request.settings, reason });
        context.print(`  ✗ settings not changed: ${reason}`);
    };
    const changes: { run: PunchListRun; occurrence: number; task: TaskRun; next: AgentSettings }[] = [];
    const kept: string[] = [];
    const selector = request.task;
    const explicitOccMatch = selector !== null ? /^(\d+):(.+)$/.exec(selector) : null;
    const targetOcc = explicitOccMatch === null ? null : Number(explicitOccMatch[1]);
    const targetTaskId = explicitOccMatch === null ? selector : explicitOccMatch[2]!;

    // Reject ambiguous bare task selectors when multiple unfinished occurrences share the same task ID.
    if (targetTaskId !== null && targetOcc === null) {
        const unfinishedMatches = state.punchLists.flatMap((run, idx) =>
            run.tasks
                .filter((task) => task.status !== 'done' && task.id === targetTaskId)
                .map(() => run.occurrence ?? idx),
        );

        if (unfinishedMatches.length > 1) {
            return reject(`task "${targetTaskId}" matches multiple unfinished occurrences (${unfinishedMatches.join(', ')}); specify "<occurrence>:${targetTaskId}"`);
        }
    }

    state.punchLists.forEach((run, index) => {
        const occurrence = run.occurrence ?? index;

        if (targetOcc !== null && occurrence !== targetOcc) {
            return;
        }

        // A new model for every task that has not started is a new model for the tasks that build. The tasks of the
        // review tail keep their own, because each must come from another vendor than the work it checks; with them,
        // the runner would refuse the whole change.
        const reviews = selector === null && request.settings.profile !== undefined
            ? tailIds(loadPunchList(run))
            : [];

        for (const task of run.tasks) {
            // A task has started when the runner has begun its first turn, even before the runtime reports a session.
            const started = task.status !== 'pending' || task.sessionId !== null;

            if (task.status === 'done' || (targetTaskId === null ? started : task.id !== targetTaskId)) {
                continue;
            }

            if (reviews.includes(task.id) || (selector === null && request.settings.profile !== undefined && task.repairVerifyOf !== undefined)) {
                kept.push(task.id);
                continue;
            }

            if (request.settings.profile !== undefined && request.settings.profile !== task.profile && started) {
                changes.length = 0;
                reject(`${task.id} has started, so its session keeps its model; its effort can still change`);

                return;
            }

            const next = resolveSettings([request.settings, settingsOf(task)]);
            const problems = settingsProblems(next);

            if (problems.length > 0) {
                changes.length = 0;
                reject(`${task.id}: ${problems.join('; ')}`);

                return;
            }

            changes.push({ run, occurrence, task, next });
        }
    });

    if (changes.length === 0) {
        // Avoid double-rejecting when the loop above already emitted settings.rejected.
        const lastEvent = context.store.events().at(-1);

        if (lastEvent?.['type'] === 'settings.rejected' && lastEvent['task'] === request.task) {
            return;
        }

        if (kept.length > 0) {
            return reject(`only the reviews, ${kept.join(', ')}, have not started, and a change to every task leaves their models as they are; name one with --task to change it`);
        }

        return reject(request.task === null ? 'every task has started or finished' : `no unfinished task is named "${request.task}"`);
    }

    // AU-53: Validate the COMPLETE effective vendor graph — including generated repair-verifier edges —
    // against the proposed profiles before applying any settings change.
    for (const run of new Set(changes.map((change) => change.run))) {
        const proposedTasks = run.tasks.map((task) => ({
            ...task,
            profile: changes.find((change) => change.task === task)?.next.profile ?? task.profile,
        }));
        const problem = effectiveVendorGraphProblem(loadPunchList(run), proposedTasks);

        if (problem !== null) {
            return reject(problem);
        }
    }

    for (const { run, occurrence, task, next } of changes) {
        task.profile = next.profile;
        task.effort = next.effort;
        task.subagentProfile = next.subagentProfile;
        task.subagentEffort = next.subagentEffort;
        context.store.event({ type: 'settings.changed', occurrence, punchList: run.id, task: task.id, settings: next });
        context.print(`  ⚙ ${task.id} now runs on ${next.profile} at ${next.effort}`);
    }

    for (const id of kept) {
        context.print(`  · ${id} keeps its settings: it is a review, and another vendor reviews the work`);
    }
}

/**
 * Handles the requests that reached the run's inbox since the last call, each one once. It applies the
 * settings requests and the stop requests, and returns the messages for the running agent, because only
 * the caller knows how to deliver one.
 */
export function handleInbox(state: RunState, context: RunContext): Extract<InboxItem, { kind: 'steer' }>[] {
    const items = context.store.inbox();
    const fresh = items.slice(state.inboxDone ?? 0);

    if (fresh.length === 0) {
        return [];
    }

    const currentRunIndex = state.punchLists.findIndex((run) => run.status === 'pending' || run.status === 'running');
    const currentRun = currentRunIndex === -1 ? undefined : state.punchLists[currentRunIndex];
    const currentOccurrence = currentRun === undefined ? undefined : (currentRun.occurrence ?? currentRunIndex);
    const current = currentRun?.tasks.find((task) => task.status !== 'done');

    for (const item of fresh) {
        if (item.kind === 'set') {
            applySettings(state, item, context);
        } else if (item.kind === 'steer' && current !== undefined && currentRun !== undefined) {
            // The message waits in the task until a turn sends it, so it survives a stop of the run.
            (current.steers ??= []).push(steerMessage(item.text));
            context.store.event({ type: 'steer', occurrence: currentOccurrence, punchList: currentRun.id, task: current.id, text: item.text, now: item.now });
            context.print(`  ✉ message for ${current.id}: ${item.text.replace(/\s+/g, ' ').slice(0, 160)}`);
        } else if (item.kind === 'steer') {
            context.store.event({ type: 'steer.rejected', text: item.text, reason: 'no task is unfinished' });
            context.print('  ✗ message not sent: no task is unfinished');
        } else if (item.kind === 'stop') {
            context.stopRequested = true;
            context.store.event({ type: 'stop.requested' });
            context.print('  ■ stop requested; the run stops before its next turn');
        }
    }

    state.inboxDone = items.length;
    context.store.save(state);

    return current === undefined ? [] : fresh.filter((item) => item.kind === 'steer');
}

/**
 * Drives the queue from wherever its state says until every punch list is
 * finished or something needs the user. State is saved after every step, so
 * lad resume can pick up after a crash or Ctrl-C. While it runs, this process
 * owns the run's state; other processes reach the run through its inbox.
 */
export async function drive(state: RunState, context: RunContext): Promise<RunState> {
    const ownedLease = context.lease !== undefined && context.lease.active ? null : requireRepositoryLease(context.root);
    const activeContext: RunContext = ownedLease === null ? context : { ...context, lease: ownedLease };

    activeContext.store.claim();

    try {
        return await driveQueue(state, activeContext);
    } finally {
        activeContext.store.release();
        ownedLease?.release();
    }
}

async function driveQueue(state: RunState, context: RunContext): Promise<RunState> {
    const { git, store } = context;
    const lease = context.lease!;

    // Always run receipt-first publication recovery before interpreting done/held/ancestry shortcuts.
    const recovery = await reconcile(lease, context, state, context.publicationHooks);

    if (recovery.recoveryHold !== null) {
        return state;
    }

    if (state.status === 'paused' && state.punchLists.some((entry) => entry.status === 'merged' && entry.after === 'pause' && entry.pausePending !== false)) {
        return state;
    }

    state.status = 'running';
    state.reason = null;
    state.continuationPending = false;
    store.save(state);

    const parkedDecisionLists: PunchListRun[] = [];
    let parkedDecisionReason: string | null = null;

    for (let occurrence = 0; occurrence < state.punchLists.length; occurrence += 1) {
        const run = state.punchLists[occurrence]!;

        run.occurrence ??= occurrence;

        if (run.status === 'merged' || run.status === 'done' || run.status === 'abandoned') {
            continue;
        }

        if (run.status === 'held' && run.recoveryHold != null) {
            const hold = run.recoveryHold;
            const interruptedTask = run.tasks.find((entry) => entry.id === hold.task);
            const targetCheckout = hold.checkoutPath ?? interruptedTask?.turnWorktree?.path ?? context.root;
            const sameRepo = existsSync(targetCheckout)
                && (() => {
                    try {
                        return canonicalGitCommonDir(targetCheckout) === canonicalGitCommonDir(context.root);
                    } catch {
                        return false;
                    }
                })();
            const checkGit = sameRepo ? (targetCheckout === context.root ? git : new Git(targetCheckout)) : null;
            const liveOp = checkGit === null ? 'missing-checkout' : checkGit.inProgressOperation();
            const liveDirty = checkGit === null ? ['missing-checkout'] : checkGit.dirtyPaths();
            const liveBranch = checkGit === null ? '' : (() => { try { return checkGit.currentBranch(); } catch { return ''; } })();
            const liveHead = checkGit === null ? '' : (() => { try { return checkGit.head(); } catch { return ''; } })();
            const restored = checkGit !== null
                && liveOp === null
                && liveDirty.length === 0
                && liveBranch === hold.expectedBranch
                && (hold.expectedHead === null || liveHead === hold.expectedHead);

            if (!restored) {
                halt(state, context, 'held', hold.reason);

                return state;
            }

            // AU-28: Operator cleanly restored the exact pre-proof branch and commit in the held checkout
            // (root or controller worktree); clear recoveryHold and retry verification directly.
            run.recoveryHold = null;
            run.status = 'running';

            if (interruptedTask !== undefined && interruptedTask.status !== 'done') {
                interruptedTask.status = 'running';
                interruptedTask.reverify = interruptedTask.result !== null;
                interruptedTask.failures = [];
            }

            store.save(state);
            store.event({
                type: 'verification.recovered',
                occurrence,
                punchList: run.id,
                task: hold.task,
                branch: liveBranch,
                head: liveHead,
            });
            context.print(`  ↻ recovered checkout on ${liveBranch}@${liveHead.slice(0, 8)}; retrying verification for ${hold.task}`);
        }

        if (run.status === 'held') {
            // Check the immutable last admitted commit H (never a live rewound topic ref) when inferring external integration (AU-16).
            const admittedH = run.tasks.findLast((task) => task.status === 'done' && task.endCommit !== null)?.endCommit ?? null;

            if (admittedH !== null && git.isAncestor(admittedH, run.base)) {
                // AU-58: Never mark a held occurrence merged via contained-tip shortcut while ANY task remains unfinished!
                const unfinishedTasks = run.tasks.filter((task) => task.status !== 'done');

                if (unfinishedTasks.length > 0) {
                    halt(
                        state,
                        context,
                        'held',
                        `${run.id} cannot be marked merged while tasks remain unfinished (${unfinishedTasks.map((task) => `${task.id}: ${task.status}`).join(', ')}); complete all required tasks first.`,
                    );

                    return state;
                }

                // AU-9: Load a digest-verified punch-list copy or fail closed while preserving the hold
                // and any pending Critical decision group — NEVER swallow a drifted/unreadable file!
                let heldList: PunchList | null = readDigestMatchedPunchList(run, store.directory);

                if (heldList === null) {
                    try {
                        heldList = loadPunchList(run);
                    } catch (error) {
                        halt(state, context, 'held', `${run.file} could not be verified against digest ${run.digest.slice(0, 12)} while resuming held ${run.branch}: ${(error as Error).message}`);

                        return state;
                    }
                }

                const proofHold = missingCriticalProofReason(heldList, run);

                if (proofHold !== null) {
                    halt(state, context, 'held', proofHold);

                    return state;
                }

                const openCrit = unresolvedCriticalSubjects(state, occurrence, heldList, run);

                if (openCrit.length > 0) {
                    parkedDecisionLists.push(run);
                    parkedDecisionReason ??= run.publication?.reason ?? state.reason ?? `${run.branch} is held for your Critical decision.`;
                    continue;
                }

                const baseTip = git.resolve(run.base);
                const isNoChange = run.tasks.every((task) => task.startCommit === null || task.endCommit === null || task.startCommit === task.endCommit);

                run.status = 'merged';
                run.pendingCritical = null;

                if (isNoChange) {
                    run.noChangeCompleted = true;
                    run.externalIntegration = null;
                } else {
                    run.externalIntegration = { commit: baseTip, detectedAt: new Date().toISOString() };
                }

                queuePendingEvents(state, [{
                    eventId: `pub:${state.runId}:${occurrence}:contained:${admittedH}`,
                    type: 'punchList.merged',
                    occurrence,
                    punchList: run.id,
                    into: run.base,
                    commit: baseTip,
                    by: isNoChange ? 'runner' : 'external',
                    noChange: isNoChange,
                }]);
                store.save(state);
                flushPendingEvents(store, state);
                continue;
            }

            // A parked Critical decision does not block subsequent independent punch lists (AU-24).
            if (run.pendingCritical != null) {
                parkedDecisionLists.push(run);
                parkedDecisionReason ??= run.publication?.reason ?? `${run.branch} is held for your Critical decision.`;
                continue;
            }

            halt(state, context, 'held', git.branchExists(run.branch) || admittedH === null
                ? `${run.branch} is held for your review. Merge it into ${run.base} with the page's Merge button or lad resume --merge, or merge it yourself, then run lad resume.`
                : `${run.branch} no longer exists, and ${run.base} doesn't contain its last commit, ${admittedH.slice(0, 8)}. Merge that commit into ${run.base} (a squash or a rebase gives new commits, which the runner can't match), then run lad resume.`);

            return state;
        }

        if (parkedDecisionLists.length > 0 && conflictsWithParkedList(run, parkedDecisionLists)) {
            continue;
        }

        const punchList = loadPunchList(run);
        const dirty = git.dirtyPaths();
        // A punch list whose every task is read-only has nothing to merge, so lad run gave it its base as its branch.
        const onBase = run.branch === run.base && changesNothing(punchList);

        let isolatedWorktreeMode = run.isolatedWorktreeMode === true;

        if (run.status === 'pending' && onBase) {
            if (dirty.length > 0) {
                halt(state, context, 'stopped', `the working tree isn't clean, so ${run.id} can't start on ${run.base}: ${dirty.slice(0, 8).join('; ')}`);

                return state;
            }

            if (git.currentBranch() !== run.base) git.switchTo(run.base);

            run.status = 'running';
            store.save(state);
            store.event({ type: 'punchList.started', occurrence, punchList: run.id, branch: run.base, base: run.base });
            context.print(`\n● ${run.id} on ${run.base}; its tasks are read-only, so it has no branch of its own`);
        } else if (run.status === 'pending') {
            if (dirty.length > 0) {
                halt(state, context, 'stopped', `the working tree isn't clean, so ${run.branch} can't start: ${dirty.slice(0, 8).join('; ')}`);

                return state;
            }

            git.createBranch(run.branch, run.base);
            run.status = 'running';
            store.save(state);
            store.event({ type: 'punchList.started', occurrence, punchList: run.id, branch: run.branch, base: run.base });
            context.print(`\n● ${run.id} on ${run.branch}, from ${run.base}`);
        } else if (!onBase && !git.branchExists(run.branch) && !isDetachedBenchTarget(git, run)) {
            // AU-61: Never fall back to `root`'s HEAD (e.g. `develop` at old base bytes) when a
            // topic-branch punch list's branch has been deleted; fail closed before any task launch!
            halt(state, context, 'failed', `topic branch ${run.branch} does not exist; refusing to continue ${run.id} against ${git.currentBranch() || 'HEAD'}`);

            return state;
        } else if (git.currentBranch() !== run.branch) {
            // AU-20 / AU-61: When an unfinished task already owns (or recorded) a controller turn
            // worktree on `run.branch`, OR when an earlier task in this run already ran/completed
            // (including pre-upgrade A4 runs lacking `isolatedWorktreeMode`) while `root` stays on
            // the operator's branch, do NOT switch `root` onto `run.branch`; `runTask` opens an
            // exclusive locked turn worktree or topic-branch RO snapshot while keeping `root` untouched.
            const unfinishedTasks = run.tasks.filter((entry) => entry.status !== 'done');
            const hasRecordedTurnWt = unfinishedTasks.some((entry) => entry.turnWorktree != null);
            const hasCompletedTask = run.tasks.some((entry) => entry.status === 'done');
            const existingTaskWt = unfinishedTasks
                .map((entry) => findLiveControllerWorktree(git, context.root, store.directory, run.branch, entry.turnWorktree?.path))
                .find((path) => path !== null) ?? null;

            if (existingTaskWt !== null || (!hasRecordedTurnWt && hasCompletedTask)) {
                isolatedWorktreeMode = true;

                if (run.isolatedWorktreeMode !== true) {
                    run.isolatedWorktreeMode = true;
                    store.save(state);
                }
            } else if (!isolatedWorktreeMode && !hasRecordedTurnWt) {
                if (dirty.length > 0) {
                    halt(state, context, 'stopped', `the working tree isn't clean, so the runner can't switch to ${run.branch}`);

                    return state;
                }

                git.switchTo(run.branch);
            }
        } else if (run.isolatedWorktreeMode === true) {
            run.isolatedWorktreeMode = false;
            isolatedWorktreeMode = false;
            store.save(state);
        }

        for (const taskRun of run.tasks) {
            if (taskRun.status === 'done') {
                continue;
            }

            const task = punchList.tasks.find((entry) => entry.id === taskRun.id) ?? synthesizeRepairTask(taskRun);

            if (taskRun.repairVerifyOf !== undefined && taskRun.sessionId === null) {
                const repaired = run.tasks.find((entry) => entry.repairJobId === taskRun.repairVerifyOf);

                if (repaired !== undefined && repaired.status === 'done' && repaired.startCommit === repaired.endCommit) {
                    const reason = `repair job ${repaired.id} made no commit, so there is no fix to audit`;

                    taskRun.status = 'done';
                    taskRun.attempt = 0;
                    taskRun.startCommit = repaired.endCommit ?? git.head();
                    taskRun.endCommit = taskRun.startCommit;
                    taskRun.skipped = reason;
                    store.save(state);
                    store.event({ type: 'task.skipped', occurrence, punchList: run.id, task: taskRun.id, reason });
                    continue;
                }
            }

            if (task !== undefined && taskRun.repairJobId === undefined && taskRun.repairVerifyOf === undefined && skipsTailStep(state, run, punchList, task, taskRun, context)) {
                continue;
            }

            if (task === undefined || !(await runTask(state, run, punchList, task, taskRun, context, { isolatedWorktreeMode }))) {
                return state;
            }
        }

        // Complete an active bounded repair job once both its repair task and independent verification audit finish (AU-6).
        if (run.publication?.repairJob?.status === 'pending') {
            const job = run.publication.repairJob;
            const repairDone = run.tasks.find((entry) => entry.id === job.taskId)?.status === 'done';
            const verifyDone = run.tasks.find((entry) => entry.id === job.verifyTaskId)?.status === 'done';

            if (repairDone && verifyDone) {
                job.status = 'completed';
                store.save(state);
            }
        }

        if (!(await finishPunchList(state, run, punchList, context))) {
            // If this punch list parked on a Critical decision, continue eligible independent subsequent lists (AU-24).
            if ((run.status as string) === 'held' && run.pendingCritical != null) {
                parkedDecisionLists.push(run);
                parkedDecisionReason ??= state.reason ?? `${run.branch} is held for your Critical decision.`;
                continue;
            }

            return state;
        }
    }

    if (parkedDecisionLists.length > 0) {
        halt(state, context, 'held', parkedDecisionReason ?? 'one or more punch lists are held for a grouped Critical decision');

        return state;
    }

    state.status = 'done';
    store.save(state);
    store.event({ eventId: `run:${state.runId}:done`, type: 'run.done' });
    context.print('\n✓ the queue is done. lad report shows its scorecard.');

    return state;
}

/**
 * Why a task of the review tail has nothing to do, or null when it has work:
 * - a post-review, when the closing review made no commit, so there is no fix to review;
 * - a later audit, when the remediation before it made no commit;
 * - a remediation, when its audit listed no finding.
 */
/** Collects all finding IDs from BOTH legacy `findings`, formal `formalFindings`, and durable `recordedFindings` that route to autoFix (AU-7, PL-3 R-2). When multiple attempts report the same local ID, returns attempt-qualified IDs (`<task>#<attempt>:<id>`) so remediation reviews and proofs stay unambiguous (AU-8). */
function autoFixFindingIdsFromTaskRun(taskRun: TaskRun | null | undefined, bar: RiskBar): { listed: string[]; multiAttemptIds: string[] } {
    if (taskRun === null || taskRun === undefined) return { listed: [], multiAttemptIds: [] };

    const reported = taskRunFindings(taskRun);
    const attemptsById = new Map<string, Set<number>>();

    for (const { finding, attempt } of reported) {
        const fid = (finding.id ?? '').trim();

        if (fid === '') continue;

        const set = attemptsById.get(fid) ?? new Set<number>();

        set.add(Math.max(1, attempt));
        attemptsById.set(fid, set);
    }

    const multiAttemptIds = [...attemptsById.entries()]
        .filter(([, attempts]) => attempts.size > 1)
        .map(([fid]) => fid);
    const multiSet = new Set(multiAttemptIds);
    const listed = [...new Set(
        reported.flatMap(({ finding, attempt }) => {
            const fid = (finding.id ?? '').trim();

            if (fid === '' || !autoFix(finding, bar)) return [];

            return [multiSet.has(fid) ? `${taskRun.id}#${Math.max(1, attempt)}:${fid}` : fid];
        }),
    )];

    return { listed, multiAttemptIds };
}

export function tailSkipReason(punchList: PunchList, run: PunchListRun, taskId: string, bar: RiskBar = defaultRiskBar): string | null {
    const step = reviewSteps(punchList).find((entry) => entry.id === taskId);
    const of = step?.of == null ? undefined : run.tasks.find((entry) => entry.id === step.of);

    if (step === undefined || of?.status !== 'done') {
        return null;
    }

    if (step.role === 'remediation') {
        const allReported = taskRunFindings(of).map(({ finding }) => finding);

        if (allReported.length === 0) return `the audit, ${of.id}, listed no finding, so there is nothing to fix`;

        // Rare Critical findings and findings routed to person/record do not trigger automatic remediation.
        const hasAutoFix = allReported.some((finding) => autoFix(finding, bar));

        return hasAutoFix
            ? null
            : `no finding of the audit, ${of.id}, meets the risk bar for a fix; its ${allReported.length === 1 ? 'finding goes' : `${allReported.length} findings go`} to you to judge or to the known limits`;
    }

    if (of.startCommit !== of.endCommit) {
        return null;
    }

    const checked = { review: 'the closing review', 'post-review': 'the post-review', remediation: 'the remediation', audit: 'the audit' }[reviewSteps(punchList).find((entry) => entry.id === of.id)?.role ?? 'audit'];

    return `${checked}, ${of.id}, made no commit, so there is no fix to ${step.role === 'post-review' ? 'review' : 'audit'}`;
}

/** True only for detached-HEAD `lad bench` audit runs (`branch: "HEAD at <oid>"` matching detached HEAD). */
function isDetachedBenchTarget(git: Git, run: PunchListRun): boolean {
    if (!/^HEAD at [0-9a-f]{7,40}$/i.test(run.branch)) return false;
    if (git.currentBranch() !== '') return false;

    return git.head().toLowerCase().startsWith(run.branch.slice('HEAD at '.length).toLowerCase());
}

/** Marks a task of the review tail done without a session when it has nothing to do. Returns whether it did. */
function skipsTailStep(state: RunState, run: PunchListRun, punchList: PunchList, task: Task, taskRun: TaskRun, context: RunContext): boolean {
    const pinnedBar = state.riskBar ?? context.config.risk;
    const reason = taskRun.sessionId === null ? tailSkipReason(punchList, run, task.id, pinnedBar) : null;

    if (reason === null) {
        return false;
    }

    const before = run.tasks[run.tasks.findIndex((entry) => entry.id === task.id) - 1];

    taskRun.status = 'done';
    taskRun.attempt = 0;
    taskRun.startCommit = before?.endCommit ?? context.git.head();
    taskRun.endCommit = taskRun.startCommit;
    taskRun.skipped = reason;
    const skipOccurrence = run.occurrence ?? Math.max(0, state.punchLists.indexOf(run));
    context.store.save(state);
    context.store.event({ type: 'task.skipped', occurrence: skipOccurrence, punchList: run.id, task: task.id, reason });
    context.print(`  · ${task.id} skipped: ${reason}`);

    return true;
}

/**
 * Checks whether authority-snapshot drift entries are strictly accounted for by verified,
 * completed task in-scope commits on `run.branch` (e.g. a task updating `CONTEXT_MAP.md`,
 * a reference source file, or checkpoint docs declared in its `inScope`), AND that each live
 * file on disk matches the exact Git blob committed at `run.branch` with zero external edits.
 */
function verifiedRunAuthorityDriftEntries(
    git: Git,
    root: string,
    run: PunchListRun,
    drifted: readonly { logicalPath: string; actualPresent: boolean; actualHash: string | null }[],
): boolean {
    if (drifted.length === 0 || !git.branchExists(run.branch)) return false;

    const committedByRun = new Set<string>();

    for (const doneTask of run.tasks) {
        if (doneTask.status !== 'done' || doneTask.startCommit === null || doneTask.endCommit === null || doneTask.startCommit === doneTask.endCommit) {
            continue;
        }

        for (const changed of git.changedPathsBetween(doneTask.startCommit, doneTask.endCommit)) {
            committedByRun.add(changed.trim().replaceAll('\\', '/').replace(/^\.\//, ''));
        }
    }

    if (committedByRun.size === 0) return false;

    const blobHashCache = new Map<string, { present: boolean; hash: string | null }>();

    for (const entry of drifted) {
        if (isAbsolute(entry.logicalPath)) return false;

        const rel = entry.logicalPath.trim().replaceAll('\\', '/').replace(/^\.\//, '');

        if (rel === '' || rel.startsWith('..') || !committedByRun.has(rel)) {
            return false;
        }

        let committed = blobHashCache.get(rel);

        if (committed === undefined) {
            const shown = spawnSync('git', ['show', `${run.branch}:${rel}`], {
                cwd: root,
                env: cleanGitEnv(),
                maxBuffer: 32 * 1024 * 1024,
            });

            committed = shown.status === 0
                ? { present: true, hash: createHash('sha256').update(shown.stdout).digest('hex') }
                : { present: false, hash: null };
            blobHashCache.set(rel, committed);
        }

        if (entry.actualPresent !== committed.present || entry.actualHash !== committed.hash) {
            return false;
        }
    }

    return true;
}

/**
 * Detects runtime errors where a saved session/conversation/thread ID cannot be resumed on disk
 * (e.g., pruned session history or a pre-fix read-only turn that could not write its session file).
 */
export function isMissingSessionError(error: string | null): boolean {
    if (error === null || error.trim() === '') return false;

    return /no conversation found with session id|conversation\b[^\n]*\bnot found|session\b[^\n]*\bnot found|thread\b[^\n]*\bnot found/i.test(error);
}

/**
 * Runs one task to done, or until it halts the run. lad bench runs a single audit with it, outside the queue.
 *
 * @return Whether the task is done.
 */
export async function runTask(
    state: RunState,
    run: PunchListRun,
    punchList: PunchList,
    task: Task,
    taskRun: TaskRun,
    context: RunContext,
    options: { isolatedWorktreeMode?: boolean } = {},
): Promise<boolean> {
    const { git, store, root, config } = context;
    const occurrence = run.occurrence ?? Math.max(0, state.punchLists.indexOf(run));
    const eventScope = { occurrence, punchList: run.id, task: task.id };
    /**
     * Reads the run's inbox. A new message for the agent waits in taskRun.steers; this passes it to the
     * running turn when the runtime can take it, and reports whether a message asks to stop the turn.
     */
    const takeMessages = (deliver: (text: string) => boolean): boolean => {
        let stopTurn = false;

        for (const steer of handleInbox(state, context)) {
            const text = steerMessage(steer.text);

            if (steer.now) {
                stopTurn = true;
            } else if (deliver(text)) {
                taskRun.steers?.splice(taskRun.steers.lastIndexOf(text), 1);
            }
        }

        store.save(state);

        return stopTurn;
    };

    takeMessages(() => false);

    // A stop that comes between two tasks leaves the next task as it was. It has not begun, so it gets its start
    // commit when it runs, and a run that stopped here can still take new tasks or end early.
    if (context.stopRequested === true && taskRun.sessionId === null && taskRun.turns === 0) {
        return halt(state, context, 'stopped', `stopped at your request before a turn of ${task.id}; lad resume continues`);
    }

    // AU-61: Never allocate startCommit or launch any task (read-only OR writable) against `root`'s HEAD
    // when a topic-branch punch list's branch has been deleted!
    if (run.branch !== run.base && !git.branchExists(run.branch) && !isDetachedBenchTarget(git, run)) {
        return halt(state, context, 'failed', `${task.id}: topic branch ${run.branch} does not exist; refusing to launch against ${git.currentBranch() || 'HEAD'}`);
    }

    taskRun.status = 'running';
    // AU-38: Allocate a durable positive attempt before the first submission; continuations/answers reuse it,
    // while repair rounds allocate the next attempt in scheduleRepair.
    if (taskRun.attempt === undefined || taskRun.attempt <= 0) {
        taskRun.attempt = 1;
    }
    taskRun.startCommit ??= git.branchExists(run.branch) ? git.resolve(run.branch) : git.head();
    store.save(state);

    let activeWritable: WritableTurnWorkspace | null = null;
    let sessionResetRetried = false;

    try {
    while (true) {
        let result: TaskResult;
        let roWorkspace: ReturnType<typeof prepareReadOnlyWorkspace> | null = null;

        try {
        if (context.stopRequested === true) {
            return halt(state, context, 'stopped', `stopped at your request before a turn of ${task.id}; lad resume continues`);
        }

        // The settings are read for each turn, so a change to a task that waits for a repair round applies to that round.
        const settings = settingsOf(taskRun);
        const rawProfile = findProfile(settings.profile);

        if (rawProfile === undefined) {
            return halt(state, context, 'failed', `${task.id}: profile "${taskRun.profile}" has no driver`);
        }

        let profile = rawProfile;
        let resolvedEndpointBinding: EndpointBinding | null = null;
        let resolvedEndpointQual: QualificationRecord | null = null;

        if (rawProfile.runtime === 'endpoint') {
            const bound = resolveEndpointProfile(rawProfile, config.openWeights, context.endpointQualifications);

            if (!bound.ok) {
                return halt(state, context, 'failed', `${task.id}: ${bound.reason}`);
            }

            profile = bound.profile;
            resolvedEndpointBinding = bound.binding;
            resolvedEndpointQual = bound.qualification;
        }

        const driver = (context.drivers ?? drivers)[profile.runtime];

        if (driver === undefined) {
            return halt(state, context, 'failed', `${task.id}: profile "${taskRun.profile}" has no driver`);
        }

        const roleProblem = roleEligibilityProblem(profile, task.allowed);

        if (roleProblem !== null) {
            return halt(state, context, 'failed', `${task.id}: ${roleProblem}`);
        }

        // AU-1: Controller-side read-only qualification. Native built-in drivers require kernel
        // `bwrap --ro-bind` enforcement outside the runtime (never relying on self-declaration alone);
        // injected drivers must explicitly qualify.
        if (task.allowed === 'read-only') {
            const isBuiltinNative = driver === claudeDriver || driver === codexDriver || driver === agyDriver;

            if (isBuiltinNative && !bwrapReadOnlyWorks()) {
                return halt(state, context, 'failed', `${task.id}: kernel read-only mount (bwrap) is unavailable; refusing read-only launch for ${profile.runtime}`);
            }

            if (driver.canEnforceReadOnly !== true) {
                return halt(state, context, 'failed', `${task.id}: driver for ${profile.runtime} cannot enforce read-only confinement`);
            }
        }

        const settingErrors = settingsProblems(settings, {
            openWeights: config.openWeights,
            qualifications: context.endpointQualifications,
        });

        if (settingErrors.length > 0) {
            return halt(state, context, 'failed', `${task.id}: ${settingErrors.join('; ')}`);
        }

        // AU-33: Validate the full effective vendor graph (including generated repair/verifier edges)
        // and 3-pair cap immediately before EVERY task dispatch.
        const effectiveGraphError = effectiveVendorGraphProblem(punchList, run.tasks, { defaultProfile: config.defaultProfile, repository: config.settings });

        if (effectiveGraphError !== null) {
            return halt(state, context, 'failed', `${task.id}: ${effectiveGraphError}`);
        }

        // PL-1 R-1: Capture immutable authority byte snapshot on first dispatch (strictly requiring
        // declared authorities) and verify zero drift before every subsequent dispatch.
        const authoritySnapshotDir = join(store.directory, 'authority-snapshots');

        if (run.authoritySnapshot === undefined) {
            try {
                run.authoritySnapshot = captureAuthoritySnapshot(root, punchList, config, {
                    listDigest: run.digest,
                    snapshotDir: authoritySnapshotDir,
                    strictMissing: true,
                });
            } catch (error) {
                return halt(state, context, 'failed', `${task.id}: authority capture failed: ${(error as Error).message}`);
            }

            store.save(state);
        } else {
            const check = verifyAuthoritySnapshot(root, punchList, config, run.authoritySnapshot);

            if (!check.ok) {
                // Only exempt paths that (1) the controller explicitly recorded in typed `frozenRevertPaths`
                // on the prior failed round of this exact task AND (2) are actually changed on the task's
                // in-progress branch relative to `startCommit`. Never parse paths from persisted prose.
                const pendingFrozenReverts = new Set<string>();

                if (taskRun.rounds > 0 && (taskRun.frozenRevertPaths?.length ?? 0) > 0 && taskRun.startCommit !== null) {
                    const branchChanged = new Set(
                        git.changedPaths(taskRun.startCommit).map((p) => p.trim().replaceAll('\\', '/').replace(/^\.\//, '')),
                    );

                    for (const rawPath of taskRun.frozenRevertPaths ?? []) {
                        const normalized = rawPath.trim().replaceAll('\\', '/').replace(/^\.\//, '');

                        if (normalized !== '' && branchChanged.has(normalized)) {
                            pendingFrozenReverts.add(normalized);
                        }
                    }
                }

                const unexpectedDrift = check.drifted.filter((entry) => {
                    const normalized = entry.logicalPath.trim().replaceAll('\\', '/').replace(/^\.\//, '');

                    return !pendingFrozenReverts.has(normalized);
                });

                if (unexpectedDrift.length > 0) {
                    if (verifiedRunAuthorityDriftEntries(git, root, run, unexpectedDrift)) {
                        run.authoritySnapshot = captureAuthoritySnapshot(root, punchList, config, {
                            listDigest: run.digest,
                            snapshotDir: authoritySnapshotDir,
                            strictMissing: false,
                        });
                        store.save(state);
                    } else {
                        const paths = [...new Set(unexpectedDrift.map((entry) => entry.logicalPath))].join(', ');

                        return halt(
                            state,
                            context,
                            'failed',
                            `${task.id}: pinned authority drifted before dispatch (${paths}); re-admit the updated authority to create a new revision`,
                        );
                    }
                }
            }
        }

        // AU-20 / AU-61: Reacquire any persisted live controller turn worktree BEFORE checking the active
        // workspace branch (so an operator switching `root` to `develop` while the locked turn worktree
        // holds `run.branch` never falsely triggers branch drift!), and verify writable tasks NEVER run on base.
        if (task.allowed !== 'read-only') {
            if (run.branch === run.base) {
                return halt(state, context, 'failed', `${task.id}: writable task (${task.allowed}) cannot execute directly on base branch ${run.base}`);
            }

            if (activeWritable === null) {
                const recordedPath = taskRun.turnWorktree?.path;
                const reusablePath = findLiveControllerWorktree(git, root, store.directory, run.branch, recordedPath);

                if (recordedPath !== undefined && recordedPath !== '' && reusablePath === null) {
                    taskRun.status = 'failed';
                    taskRun.failures = [`recorded controller turn worktree ${recordedPath} failed ownership/lock verification`];

                    return halt(
                        state,
                        context,
                        'failed',
                        `${task.id}: recorded controller turn worktree ${recordedPath} is missing, unlocked, unregistered, or belongs to another repository; refusing writable dispatch`,
                    );
                }

                if (reusablePath !== null) {
                    const preTurnHead = taskRun.turnWorktree?.preTurnHead ?? (git.branchExists(run.branch) ? git.resolve(run.branch) : git.head());

                    activeWritable = attachWritableTurnWorkspace(git, root, reusablePath, run.branch, preTurnHead);

                    if (taskRun.turnWorktree?.path !== reusablePath) {
                        taskRun.turnWorktree = {
                            path: reusablePath,
                            branch: run.branch,
                            preTurnHead,
                            createdAt: taskRun.turnWorktree?.createdAt ?? new Date().toISOString(),
                        };
                        store.save(state);
                    }
                } else if (options.isolatedWorktreeMode === true && git.branchExists(run.branch)) {
                    // AU-61: Subsequent writable tasks after a controller-worktree resume acquire
                    // their own exclusive locked turn worktree on `run.branch` while `root` remains
                    // cleanly on the operator's branch (stopping if `root` becomes dirty).
                    const dirtyInRoot = git.dirtyPaths();

                    if (dirtyInRoot.length > 0) {
                        return halt(
                            state,
                            context,
                            'stopped',
                            `the working tree isn't clean (${dirtyInRoot.slice(0, 8).join('; ')}), so ${task.id} cannot acquire an exclusive turn worktree on ${run.branch}`,
                        );
                    }

                    try {
                        activeWritable = prepareWritableTurnWorkspace(git, root, store.directory, run.branch, `${occurrence}-${task.id}-${taskRun.turns + 1}`);
                        taskRun.turnWorktree = {
                            path: activeWritable.worktreeDir,
                            branch: run.branch,
                            preTurnHead: activeWritable.preTurnHead,
                            createdAt: new Date().toISOString(),
                        };
                        store.save(state);
                    } catch (error) {
                        taskRun.status = 'failed';
                        taskRun.failures = [`exclusive writable turn worktree preparation failed: ${(error as Error).message}`];

                        return halt(state, context, 'failed', `${task.id}: ${(error as Error).message}`);
                    }
                }
            }

            const checkGit = activeWritable?.git ?? git;
            const liveBranch = checkGit.currentBranch();

            if (activeWritable === null ? liveBranch !== run.branch : (liveBranch !== '' && liveBranch !== run.branch)) {
                return halt(state, context, 'failed', `${task.id}: workspace branch drifted to "${liveBranch || 'HEAD'}" (expected "${run.branch}"); refusing to launch writable turn`);
            }
        }

        if (taskRun.reverify && taskRun.result !== null) {
            taskRun.reverify = false;
            result = taskRun.result;
        } else {
            const waiting = taskRun.steers ?? [];
            const pinnedBar = state.riskBar ?? config.risk;
            const effectiveConfig: RepositoryConfig = { ...config, risk: pinnedBar };
            const notes = notesFile(store.directory, run.id, task.id, occurrence);
            const liveBrief = task.mode === 'CLOSING_AUDIT' && firstAuditId(punchList) === task.id
                ? briefFor(punchList, run, task.id)
                : null;
            const isBlindColdTurn = liveBrief !== null
                && (taskRun.blindAudit === undefined || taskRun.blindAudit === null || taskRun.blindAudit.phase === 'cold_pending' || taskRun.blindAudit.phase === 'invalidated');

            // PL-3 R-3: If a prior Turn 2 disclosure dispatch crashed/threw mid-flight (dispatchInFlight === true),
            // invalidate the ambiguous attempt BEFORE launching the driver so the same disclosure is NEVER resent!
            if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed' && taskRun.blindAudit.dispatchInFlight === true) {
                const currentOid = git.branchExists(run.branch) ? git.resolve(run.branch) : git.head();
                let invalidationReason = 'ambiguous Turn 2 disclosure delivery interrupted in-flight; invalidating attempt';

                if (liveBrief !== null && existsSync(taskRun.blindAudit.statePath)) {
                    const sealedBrief = sealAuditBrief(taskRun.blindAudit.treeOid, liveBrief.entries, liveBrief.story);
                    const attemptKey: [string, number, string, number] = [state.runId, occurrence, task.id, taskRun.blindAudit.attempt ?? Math.max(1, taskRun.attempt ?? 1)];
                    const blindSession = new BlindAuditSession({
                        sessionId: taskRun.sessionId ?? '',
                        attempt: attemptKey,
                        treeOid: taskRun.blindAudit.treeOid,
                        sealedBrief,
                        requiredObligations: requirementsToJudge(punchList, task.id, { listDigest: run.digest }),
                        firewall: { promptText: '', accessiblePaths: [], excludedMarkers: [] },
                        preregisteredBudgetMicroUsd: 100_000_000,
                        statePath: taskRun.blindAudit.statePath,
                    });
                    const handled = blindSession.handleTurn2Interruption({
                        idempotentDeliveryProven: false,
                        deliveryToken: null,
                        sessionAlive: taskRun.sessionId !== null,
                        currentTreeOid: currentOid,
                        leakageDetected: false,
                        incurredCostMicroUsd: 0,
                    });

                    invalidationReason = handled.reason;
                }

                taskRun.blindAudit = { ...taskRun.blindAudit, phase: 'invalidated', dispatchInFlight: false };
                taskRun.nextMessage = null;
                taskRun.sessionId = null;
                taskRun.attempt = (taskRun.attempt ?? 1) + 1;
                store.event({ type: 'audit.blind_invalidated', ...eventScope, reason: invalidationReason });
                store.save(state);
                continue;
            }
            const mappedSources = remapExternalAuthoritySources(punchList, task, root, run.authoritySnapshot);
            const base = taskRun.nextMessage
                ?? (taskRun.sessionId === null
                    ? taskPrompt(
                        mappedSources.punchList,
                        mappedSources.task,
                        run,
                        effectiveConfig,
                        root,
                        isBlindColdTurn ? undefined : notes,
                        isBlindColdTurn ? [] : notesToCheck(root, state.runId, punchList, task, occurrence),
                        auditManifest(git, punchList, run, task.id),
                        state.runId,
                        { blindColdTurn: isBlindColdTurn },
                    )
                    : waiting.length > 0 ? null : resumeMessage(null));
            const seenNoteIds = new Set(
                store.events()
                    .filter((event) => event['type'] === 'note' && event['task'] === task.id && (event['occurrence'] === undefined || event['occurrence'] === occurrence) && typeof event['recordId'] === 'string')
                    .map((event) => String(event['recordId'])),
            );
            /** How many lines of the task's notes file the run's events hold; the rest are copied during the turn. */
            let copiedNotes = store.events().filter((event) => event['type'] === 'note' && event['task'] === task.id && (event['occurrence'] === undefined || event['occurrence'] === occurrence)).length;
            const copyNotes = (): void => {
                copiedNotes = copyNotesToEvents(notes, copiedNotes, (record) => store.event(record), {
                    seen: seenNoteIds,
                    occurrence,
                    punchList: run.id,
                    task: task.id,
                });
            };

            mkdirSync(dirname(notes), { recursive: true });
            const message = [...(base === null ? [] : [base]), ...waiting].join('\n');
            /** Messages sent to the agent during this turn that the runtime has not yet shown as received. */
            const unreceived: string[] = [];
            const stopTurn = new AbortController();
            let sendLive: ((text: string) => void) | null = null;
            const deliverLive = (text: string): boolean => {
                if (sendLive === null) return false;

                unreceived.push(text);
                sendLive(text);

                return true;
            };

            const isReadOnly = task.allowed === 'read-only';

            // AU-56 / AU-1 / AU-61: Prepare isolated read-only snapshot of `run.branch` (never
            // accidentally reading `root`'s HEAD when `root` is checked out on `develop`) + private
            // per-task note box BEFORE incrementing turns, saving turn.started, or starting the inbox timer.
            if (isReadOnly) {
                if (run.branch !== run.base && !git.branchExists(run.branch) && !isDetachedBenchTarget(git, run)) {
                    taskRun.status = 'failed';
                    taskRun.failures = [`topic branch ${run.branch} does not exist; refusing read-only launch against ${git.currentBranch() || 'HEAD'}`];

                    return halt(state, context, 'failed', `${task.id}: topic branch ${run.branch} does not exist`);
                }

                try {
                    const liveTipOid = git.branchExists(run.branch) ? git.resolve(run.branch) : git.head();

                    // PL-3 R-3: On Turn 2 of a blind-first audit, pin the exact Turn 1 subject commit/tree
                    // and require the real resumable Turn 1 session ID — fail closed if branch moved or session was lost!
                    if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
                        if (taskRun.sessionId === null || taskRun.sessionId.trim() === '') {
                            taskRun.status = 'failed';
                            taskRun.failures = ['blind audit Turn 2 lost its resumable Turn 1 sessionId; invalidating attempt'];

                            return halt(state, context, 'failed', `${task.id}: blind audit Turn 2 has no resumable sessionId`);
                        }
                        if (liveTipOid !== taskRun.blindAudit.treeOid) {
                            taskRun.status = 'failed';
                            taskRun.failures = [`blind audit subject moved from ${taskRun.blindAudit.treeOid.slice(0, 12)} to ${liveTipOid.slice(0, 12)} between Turn 1 and Turn 2`];

                            return halt(state, context, 'failed', `${task.id}: blind audit subject moved between Turn 1 and Turn 2`);
                        }
                    }

                    const roTargetRef = taskRun.blindAudit?.phase === 'disclosed'
                        ? taskRun.blindAudit.treeOid
                        : (git.branchExists(run.branch) ? run.branch : 'HEAD');

                    roWorkspace = prepareReadOnlyWorkspace(git, root, store.directory, `${occurrence}-${task.id}`, notes, roTargetRef);
                    // Kept from the first turn on, so a later round cannot take a commit or a file of an earlier round as given.
                    taskRun.readOnlyBaseline ??= { head: git.head(), dirty: git.dirtyPaths() };
                } catch (error) {
                    taskRun.status = 'failed';
                    taskRun.failures = [`read-only workspace preparation failed: ${(error as Error).message}`];

                    return halt(state, context, 'failed', `${task.id}: ${(error as Error).message}`);
                }
            } else if (activeWritable === null) {
                // AU-20 / AU-61: Reacquire any persisted live controller turn worktree for this task FIRST
                // (preserving drafts across blocked/needs_input/crashes even if `root` is on another branch);
                // otherwise acquire a fresh exclusive locked worktree and persist its identity BEFORE launch!
                const reusablePath = findLiveControllerWorktree(git, root, store.directory, run.branch, taskRun.turnWorktree?.path);

                if (reusablePath !== null) {
                    const preTurnHead = taskRun.turnWorktree?.preTurnHead ?? (git.branchExists(run.branch) ? git.resolve(run.branch) : git.head());

                    activeWritable = attachWritableTurnWorkspace(git, root, reusablePath, run.branch, preTurnHead);

                    if (taskRun.turnWorktree?.path !== reusablePath) {
                        taskRun.turnWorktree = {
                            path: reusablePath,
                            branch: run.branch,
                            preTurnHead,
                            createdAt: taskRun.turnWorktree?.createdAt ?? new Date().toISOString(),
                        };
                        store.save(state);
                    }
                } else {
                    const dirtyInRoot = git.dirtyPaths();

                    if (dirtyInRoot.length > 0) {
                        return halt(
                            state,
                            context,
                            'stopped',
                            `the working tree isn't clean (${dirtyInRoot.slice(0, 8).join('; ')}), so ${task.id} cannot acquire an exclusive turn worktree on ${run.branch}`,
                        );
                    }

                    try {
                        activeWritable = prepareWritableTurnWorkspace(git, root, store.directory, run.branch, `${occurrence}-${task.id}-${taskRun.turns + 1}`);
                        taskRun.turnWorktree = {
                            path: activeWritable.worktreeDir,
                            branch: run.branch,
                            preTurnHead: activeWritable.preTurnHead,
                            createdAt: new Date().toISOString(),
                        };
                        store.save(state);
                    } catch (error) {
                        taskRun.status = 'failed';
                        taskRun.failures = [`exclusive writable turn worktree preparation failed: ${(error as Error).message}`];

                        return halt(state, context, 'failed', `${task.id}: ${(error as Error).message}`);
                    }
                }
            }

            const turnNotesPath = roWorkspace?.noteBoxFile ?? notes;
            const turnMessage = roWorkspace === null ? message : message.replaceAll(notes, turnNotesPath);
            const turnCwd = isReadOnly ? roWorkspace!.sourceDir : activeWritable!.worktreeDir;

            taskRun.steers = [];
            taskRun.turns += 1;
            store.save(state);
            store.event({ type: 'turn.started', ...eventScope, attempt: taskRun.attempt ?? 1, turn: taskRun.turns, profile: profile.id, effort: settings.effort, subagentProfile: settings.subagentProfile, subagentEffort: settings.subagentEffort });
            context.print(`\n▶ ${run.id} / ${task.id} on ${profile.id} at ${settings.effort}, turn ${taskRun.turns}`);

            let watch: NodeJS.Timeout | null = null;
            let noteSyncTimer: NodeJS.Timeout | null = null;
            let outcome: TurnOutcome;
            let negotiatedPhaseContract: PhaseContract | null = null;

            try {
                watch = setInterval(() => {
                    roWorkspace?.syncNotes();
                    copyNotes();
                    if (takeMessages(deliverLive)) stopTurn.abort();
                }, context.inboxIntervalMs ?? 1500);

                if (roWorkspace !== null) {
                    noteSyncTimer = setInterval(() => {
                        roWorkspace?.syncNotes();
                    }, 25);
                }

                const canonicalRootReal = (() => { try { return realpathSync(root); } catch { return root; } })();

                if (punchList.schemaVersion === 2 && (taskRun.sessionId === null || taskRun.wireContract === 'phase')) {
                    taskRun.wireContract = 'phase';
                    const preNotesToCheck = notesToCheck(root, state.runId, punchList, task, occurrence).map((n) => n.handle);
                    const preAudit = reviewSteps(punchList).find((step) => step.id === task.id && step.role === 'remediation')?.of;
                    const prePinnedBar = state.riskBar ?? config.risk;
                    const preFindingIds = taskRun.repairJobId !== undefined && taskRun.repairSubjects !== undefined
                        ? taskRun.repairSubjects.map((subject) => subject.subjectKey)
                        : autoFixFindingIdsFromTaskRun(run.tasks.find((entry) => entry.id === preAudit), prePinnedBar).listed;
                    const preRange = reviewedRange(punchList, run, task.id);
                    const prePaths = preRange === null ? [] : (activeWritable?.git ?? git).changedPathsBetween(preRange.from, preRange.to);

                    negotiatedPhaseContract = phaseContractForTask({
                        mode: task.mode,
                        allowed: task.allowed,
                        playbookDigest: sha256Hex(task.mode),
                        expectedStepNumbers: [],
                        hasDomains: (task.domains?.length ?? 0) > 0,
                        expectedHandles: preNotesToCheck,
                        expectedFindingIds: preFindingIds,
                        expectedPaths: prePaths,
                        isFirstAudit: firstAuditId(punchList) === task.id,
                        linkQuestions: preFindingIds.length > 0,
                    });
                }

                const turnSchema: Record<string, unknown> = negotiatedPhaseContract === null
                    ? runtimeResultSchema
                    : (phaseWire(negotiatedPhaseContract).runtimeSchema as unknown as Record<string, unknown>);

                const turnEndpointScope = profile.runtime === 'endpoint'
                    && resolvedEndpointBinding !== null
                    && resolvedEndpointQual !== null
                    && context.endpointScopeFactory !== undefined
                    ? context.endpointScopeFactory({
                        profile,
                        binding: resolvedEndpointBinding,
                        qualification: resolvedEndpointQual,
                        run,
                        task,
                        taskRun,
                        occurrence,
                        cwd: turnCwd,
                    })
                    : undefined;

                // PL-3 R-3: Persist durable dispatchInFlight BEFORE calling driver.turn on Turn 2 disclosure
                // so a crash or thrown exception during Turn 2 invalidates instead of resending the disclosure!
                if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
                    taskRun.blindAudit.dispatchInFlight = true;
                    store.save(state);
                }

                const roRuntimeStateDir = isReadOnly
                    ? join(store.directory, 'readonly-state', `${occurrence}-${task.id}`)
                    : undefined;

                if (roRuntimeStateDir !== undefined) {
                    mkdirSync(roRuntimeStateDir, { recursive: true, mode: 0o700 });
                }

                try {
                    outcome = await driver.turn({
                        program: profile.runtime === 'endpoint' ? undefined : (programPath(runtimeCommand[profile.runtime], state.programs ?? {}) ?? undefined),
                        cwd: turnCwd,
                        message: turnMessage,
                        sessionId: taskRun.sessionId,
                        profile,
                        effort: settings.effort,
                        subagentModel: settings.subagentProfile === null ? null : (findProfile(settings.subagentProfile)?.model ?? null),
                        subagentEffort: settings.subagentEffort,
                        schema: turnSchema,
                        allowed: task.allowed,
                        readOnly: isReadOnly,
                        ...(turnEndpointScope === undefined ? {} : { endpointScope: turnEndpointScope }),
                        ...(roWorkspace === null ? {} : {
                            scratchDirectory: roWorkspace.scratchDir,
                            runtimeStateDirectory: roRuntimeStateDir,
                            roBindPairs: roWorkspace.roBindPairs,
                            rwBindPairs: roWorkspace.rwBindPairs,
                            maskedPaths: [canonicalRootReal],
                        }),
                        environment: isReadOnly
                            ? (isBlindColdTurn
                                ? { LAD_ROLE: 'read-only', TMPDIR: roWorkspace!.scratchDir }
                                : { LAD_NOTES: turnNotesPath, LAD_NOTES_RECEIPT_FILE: roWorkspace!.receiptFile, LAD_ROLE: 'read-only', TMPDIR: roWorkspace!.scratchDir })
                            : { LAD_NOTES: notes },
                        readDirectories: [guidanceDirectory, ...outsideSources(punchList, task, root, run.authoritySnapshot)],
                        writableDirectories: isReadOnly
                            ? (isBlindColdTurn ? [roWorkspace!.scratchDir] : [roWorkspace!.noteBoxDir, roWorkspace!.scratchDir])
                            : [...config.writableRoots, dirname(notes)],
                        caps: config.caps,
                        feed: (event) => {
                            store.event({ type: 'feed', ...eventScope, ...event });
                            context.print(feedLine(event));

                            // Saved at once, so that a run whose process dies during the turn (a crash, a restart of
                            // the machine) resumes this session instead of starting the task again.
                            if (event.kind === 'session' && event.agent === undefined && event.sessionId !== taskRun.sessionId) {
                                taskRun.sessionId = event.sessionId;
                                store.save(state);
                            }
                        },
                        transcript: (line) => store.transcript(join(`occ-${occurrence}`, `${run.id}.${task.id}`), line),
                        signal: stopTurn.signal,
                        onLive: (send) => {
                            sendLive = send;
                        },
                        delivered: (text) => {
                            const index = unreceived.indexOf(text);

                            if (index !== -1) unreceived.splice(index, 1);
                            store.event({ type: 'steer.delivered', ...eventScope });
                            context.print('  ✉ the agent received the message');
                        },
                    });
                } catch (driverError) {
                    if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
                        const currentOid = git.branchExists(run.branch) ? git.resolve(run.branch) : git.head();
                        let reason = `driver threw during Turn 2 disclosure: ${(driverError as Error).message}`;

                        if (liveBrief !== null && existsSync(taskRun.blindAudit.statePath)) {
                            const sealedBrief = sealAuditBrief(taskRun.blindAudit.treeOid, liveBrief.entries, liveBrief.story);
                            const attemptKey: [string, number, string, number] = [state.runId, occurrence, task.id, taskRun.blindAudit.attempt ?? Math.max(1, taskRun.attempt ?? 1)];
                            const blindSession = new BlindAuditSession({
                                sessionId: taskRun.sessionId ?? '',
                                attempt: attemptKey,
                                treeOid: taskRun.blindAudit.treeOid,
                                sealedBrief,
                                requiredObligations: requirementsToJudge(punchList, task.id, { listDigest: run.digest }),
                                firewall: { promptText: '', accessiblePaths: [], excludedMarkers: [] },
                                preregisteredBudgetMicroUsd: 100_000_000,
                                statePath: taskRun.blindAudit.statePath,
                            });
                            const handled = blindSession.handleTurn2Interruption({
                                idempotentDeliveryProven: false,
                                deliveryToken: null,
                                sessionAlive: taskRun.sessionId !== null,
                                currentTreeOid: currentOid,
                                leakageDetected: false,
                                incurredCostMicroUsd: 0,
                            });

                            reason = handled.reason;
                        }

                        taskRun.blindAudit = { ...taskRun.blindAudit, phase: 'invalidated', dispatchInFlight: false };
                        taskRun.nextMessage = null;
                        taskRun.sessionId = null;
                        taskRun.attempt = (taskRun.attempt ?? 1) + 1;
                        store.event({ type: 'audit.blind_invalidated', ...eventScope, reason });
                        store.save(state);

                        return halt(state, context, 'failed', `${task.id}: ${reason}`);
                    }

                    throw driverError;
                }
            } finally {
                if (noteSyncTimer !== null) clearInterval(noteSyncTimer);
                if (watch !== null) clearInterval(watch);
                roWorkspace?.syncNotes();
                copyNotes();
            }

            // PL-3 R-3: Clear `nextMessage` BEFORE `takeMessages` saves state, AND keep `blindAudit.dispatchInFlight`
            // set across intermediate saves until Turn 2 cleanly transitions to repair/completion/invalidation — so NO
            // post-driver crash window can ever persist `dispatchInFlight=false` alongside a queued Turn 2 disclosure!
            sendLive = null;
            taskRun.sessionId = outcome.sessionId ?? taskRun.sessionId;
            taskRun.nextMessage = null;
            taskRun.steers = [...unreceived, ...(taskRun.steers ?? [])];
            takeMessages(() => false);
            store.save(state);

            const invalidateBlindTurn2 = (
                status: 'stopped' | 'failed',
                fallbackReason: string,
            ): false => {
                const blind = taskRun.blindAudit!;
                const currentOid = git.branchExists(run.branch) ? git.resolve(run.branch) : git.head();
                let reason = fallbackReason;

                if (liveBrief !== null && existsSync(blind.statePath)) {
                    const sealedBrief = sealAuditBrief(blind.treeOid, liveBrief.entries, liveBrief.story);
                    const attemptKey: [string, number, string, number] = [state.runId, occurrence, task.id, blind.attempt ?? Math.max(1, taskRun.attempt ?? 1)];
                    const blindSession = new BlindAuditSession({
                        sessionId: taskRun.sessionId ?? '',
                        attempt: attemptKey,
                        treeOid: blind.treeOid,
                        sealedBrief,
                        requiredObligations: requirementsToJudge(punchList, task.id, { listDigest: run.digest }),
                        firewall: { promptText: '', accessiblePaths: [], excludedMarkers: [] },
                        preregisteredBudgetMicroUsd: 100_000_000,
                        statePath: blind.statePath,
                    });
                    const handled = blindSession.handleTurn2Interruption({
                        idempotentDeliveryProven: false,
                        deliveryToken: null,
                        sessionAlive: taskRun.sessionId !== null,
                        currentTreeOid: currentOid,
                        leakageDetected: false,
                        incurredCostMicroUsd: 0,
                    });

                    reason = handled.reason;
                } else {
                    reason = `${fallbackReason} (durable blind-audit session file missing at ${blind.statePath})`;
                }

                taskRun.blindAudit = { ...blind, phase: 'invalidated', dispatchInFlight: false };
                taskRun.nextMessage = null;
                taskRun.sessionId = null;
                taskRun.attempt = (taskRun.attempt ?? 1) + 1;
                store.event({ type: 'audit.blind_invalidated', ...eventScope, reason });
                store.save(state);

                return halt(state, context, status, `${task.id}: ${reason}`);
            };

            if (stopTurn.signal.aborted && !context.interrupted) {
                if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
                    return invalidateBlindTurn2('stopped', 'Turn 2 disclosure interrupted by steer stop; invalidating attempt');
                }
                // The runner stopped this turn to deliver a message. An agent that never started gets its first message again.
                taskRun.nextMessage = taskRun.sessionId === null ? message : stoppedTurnMessage();
                store.event({ type: 'turn.stopped', ...eventScope, turn: taskRun.turns });
                store.save(state);
                continue;
            }

            if (context.interrupted || outcome.output === null) {
                // PL-3 R-3: NEVER requeue raw Turn 2 disclosure on interruption or null transport reply —
                // even when the durable blind-audit file is missing, ALWAYS fail closed and invalidate!
                if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
                    return invalidateBlindTurn2(
                        context.interrupted ? 'stopped' : 'failed',
                        context.interrupted
                            ? 'Turn 2 disclosure interrupted; invalidating attempt'
                            : `Turn 2 disclosure returned no output (${outcome.error ?? 'null reply'}); invalidating attempt`,
                    );
                }

                if (context.interrupted) {
                    taskRun.nextMessage = message;

                    return halt(state, context, 'stopped', `stopped during ${task.id}; lad resume continues its session`);
                }

                // If a non-blind resumed turn failed because the saved session ID no longer exists on disk,
                // seamlessly start a fresh session carrying the full task prompt + prior summary/answers/failures once.
                if (taskRun.sessionId !== null && !sessionResetRetried && isMissingSessionError(outcome.error)) {
                    const previousSessionId = taskRun.sessionId;
                    const freshBasePrompt = taskPrompt(
                        mappedSources.punchList,
                        mappedSources.task,
                        run,
                        effectiveConfig,
                        root,
                        isBlindColdTurn ? undefined : notes,
                        isBlindColdTurn ? [] : notesToCheck(root, state.runId, punchList, task, occurrence),
                        auditManifest(git, punchList, run, task.id),
                        state.runId,
                        { blindColdTurn: isBlindColdTurn },
                    );

                    taskRun.sessionId = null;
                    taskRun.nextMessage = restartedSessionPrompt(freshBasePrompt, {
                        previousSessionId,
                        priorSummary: taskRun.result?.summary ?? null,
                        answers: taskRun.answers ?? [],
                        failures: taskRun.failures,
                        pendingMessage: message,
                    });
                    sessionResetRetried = true;
                    store.event({ type: 'session.restarted', ...eventScope, previousSessionId, reason: outcome.error });
                    store.save(state);
                    context.print(`  ↻ ${task.id}: prior session ${previousSessionId} was unavailable; continuing in a fresh session with prior context`);
                    continue;
                }

                taskRun.nextMessage = message;

                return halt(state, context, 'failed', `${task.id}: ${outcome.error ?? 'the runtime returned no result'}; lad resume retries the turn`);
            }

            if ((taskRun.steers ?? []).length > 0) {
                if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
                    taskRun.blindAudit.dispatchInFlight = false;
                    store.save(state);
                }
                // A message arrived as the turn ended. The agent gets it before the runner checks anything, since it can change the result.
                context.print(`  · ${task.id} has a message it has not received; the runner sends it before it checks the result`);
                continue;
            }

            if (negotiatedPhaseContract !== null) {
                const decoded = decodePhase(negotiatedPhaseContract, outcome.output);

                if (!decoded.ok) {
                    if (!scheduleRepair(state, taskRun, decoded.problems, context, occurrence, run.id)) {
                        return false;
                    }

                    continue;
                }

                if (decoded.kind === 'progress') {
                    if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
                        taskRun.blindAudit.dispatchInFlight = false;
                    }
                    taskRun.nextMessage = `Phase progress recorded for ${decoded.phase}; proceed to emit your terminal reply.`;
                    store.save(state);
                    continue;
                }

                if (decoded.kind === 'proposal') {
                    result = decoded.result;
                } else if (decoded.kind === 'needs_input') {
                    result = {
                        status: 'needs_input',
                        summary: decoded.summary,
                        questions: decoded.questions,
                        guidanceUsed: [],
                        steps: [],
                        findings: [],
                        dependenciesAdded: [],
                        commitMessage: null,
                        noChange: null,
                        notes: [],
                    };
                } else {
                    result = {
                        status: 'blocked',
                        summary: decoded.summary,
                        questions: [],
                        guidanceUsed: [],
                        steps: [],
                        findings: [],
                        dependenciesAdded: [],
                        commitMessage: null,
                        noChange: null,
                        notes: [],
                    };
                }
            } else {
                const problems = taskResultProblems(outcome.output);

                if (problems.length > 0) {
                    if (!scheduleRepair(state, taskRun, problems, context, occurrence, run.id)) {
                        return false;
                    }

                    continue;
                }

                result = outcome.output as TaskResult;
            }

            taskRun.result = result;

            // Durably record ALL reported findings (both legacy `findings` AND formal `formalFindings`) per attempt
            // so repair or continuation turns NEVER erase or downgrade an earlier reported Critical (AU-7, PL-3 R-2).
            const allTurnFindings = [
                ...result.findings,
                ...(result.formalFindings ?? []).map(formalFindingToReviewFinding),
            ];

            if (allTurnFindings.length > 0) {
                const attempt = Math.max(1, taskRun.attempt ?? 1);
                const recorded = [...(taskRun.recordedFindings ?? [])];

                for (const finding of allTurnFindings) {
                    const fKey = (finding.id ?? '').trim() !== '' ? finding.id!.trim() : `${finding.title}|${finding.location}`;
                    const matchIdx = recorded.findIndex((entry) => entry.attempt === attempt
                        && (((entry.finding.id ?? '').trim() !== '' ? entry.finding.id!.trim() : `${entry.finding.title}|${entry.finding.location}`) === fKey));

                    if (matchIdx >= 0) {
                        recorded[matchIdx] = {
                            attempt,
                            turn: taskRun.turns,
                            finding: mergeSameAttemptFinding(recorded[matchIdx]!.finding, finding),
                        };
                    } else {
                        recorded.push({ attempt, turn: taskRun.turns, finding });
                    }
                }

                taskRun.recordedFindings = recorded;
            }

            store.save(state);
            store.event({
                type: 'result', ...eventScope, mode: task.mode, status: result.status, summary: result.summary, steps: result.steps,
                guidanceUsed: result.guidanceUsed, findings: result.findings, noChange: result.noChange, dependenciesAdded: result.dependenciesAdded,
                notes: result.notes, handoff: result.handoff ?? null, decisions: result.decisions ?? [], domainChecks: result.domainChecks ?? [],
            });

            if (result.status === 'needs_input') {
                const { parked, blocking } = await partitionRareCriticalQuestionsWithClassifier(
                    result.questions,
                    run,
                    result,
                    task.id,
                    {
                        runId: state.runId,
                        occurrence,
                        attempt: Math.max(1, taskRun.attempt ?? 1),
                    },
                    context.questionClassifier ?? createJevQuestionClassifierFromEnv(),
                );

                if (parked.length > 0) {
                    const parkedRecord = {
                        at: new Date().toISOString(),
                        task: task.id,
                        occurrence,
                        questions: parked,
                        findingRefs: [...new Set(parked.flatMap((q) => q.findingRefs ?? []))],
                    };

                    taskRun.parkedQuestions = [...(taskRun.parkedQuestions ?? []), parkedRecord];
                    store.event({ type: 'questions.parked', ...eventScope, questions: parked, findingRefs: parkedRecord.findingRefs });
                    context.print(`  · parked ${parked.length} rare-Critical ${parked.length === 1 ? 'question' : 'questions'} for the merge decision screen without pausing active work`);
                }

                if (blocking.length > 0) {
                    if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
                        taskRun.blindAudit.dispatchInFlight = false;
                    }
                    taskRun.status = 'needs_input';
                    taskRun.questions = blocking;
                    taskRun.runnerQuestion = false;
                    store.event({ type: 'questions', ...eventScope, fromRunner: false, questions: blocking });

                    return halt(state, context, 'needs_input', `${task.id} has ${blocking.length === 1 ? 'a question' : 'questions'}; see lad status, then lad answer`);
                }

                // All questions concerned solely rare Criticals: keep active work moving without stalling.
                if (task.allowed !== 'read-only') {
                    taskRun.nextMessage = 'The runner parked your rare-Critical questions for the operator merge decision screen. Do not auto-remediate rare Critical findings; continue and return status "done" for the remaining in-scope work.';
                    store.save(state);
                    continue;
                }
            }

            if (result.status === 'blocked') {
                if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
                    taskRun.blindAudit.dispatchInFlight = false;
                }
                taskRun.status = 'blocked';

                return halt(state, context, 'blocked', `${task.id} is blocked: ${result.summary}`);
            }

            // PL-3 R-3: Blind-first two-turn closing audit!
            // Turn 1 ran cold (without Neon's brief/story/notes/prior questions). Require a REAL non-null
            // resumable sessionId, drive Turn 1 -> Turn 2 through the durable BlindAuditSession, and persist
            // the Turn 2 disclosure outbox intent BEFORE revealing the brief in the SAME session!
            if (isBlindColdTurn && liveBrief !== null) {
                if (taskRun.sessionId === null || taskRun.sessionId.trim() === '') {
                    taskRun.status = 'failed';
                    taskRun.failures = ['blind audit Turn 1 returned no resumable sessionId; cannot disclose brief in the same session'];

                    return halt(state, context, 'failed', `${task.id}: blind audit Turn 1 returned no resumable sessionId`);
                }

                const treeOid = roWorkspace?.targetOid ?? taskRun.startCommit ?? (git.branchExists(run.branch) ? git.resolve(run.branch) : git.head());
                const sealedBrief = sealAuditBrief(treeOid, liveBrief.entries, liveBrief.story);
                const attemptNum = Math.max(1, taskRun.attempt ?? 1);
                const blindStatePath = join(store.directory, `blind-audit.${occurrence}.${run.id}.${task.id}.a${attemptNum}.json`);
                const auditRange = reviewedRange(punchList, run, task.id);
                const auditedPaths = auditRange === null ? [] : git.changedPathsBetween(auditRange.from, auditRange.to);
                const blindSession = new BlindAuditSession({
                    sessionId: taskRun.sessionId,
                    attempt: [state.runId, occurrence, task.id, attemptNum],
                    treeOid,
                    sealedBrief,
                    requiredObligations: requirementsToJudge(punchList, task.id, { listDigest: run.digest }),
                    auditedPaths,
                    firewall: {
                        promptText: message,
                        accessiblePaths: [guidanceDirectory, ...outsideSources(punchList, task, root, run.authoritySnapshot)],
                        excludedMarkers: liveBrief.story.filter((s) => s.trim() !== ''),
                    },
                    preregisteredBudgetMicroUsd: 100_000_000,
                    statePath: blindStatePath,
                });

                const coldCandidates: ColdCandidate[] = [
                    ...result.findings.map((f, idx) => ({
                        candidateId: (f.id ?? '').trim() !== '' ? f.id!.trim() : `cold-${idx + 1}`,
                        suspectedRule: f.title.trim() || 'cold finding',
                        publicInputs: (f.title || f.location).trim() || 'observed in cold audit',
                        evidenceRefs: [f.location.trim() || 'codebase'],
                    })),
                    ...(result.formalFindings ?? []).map((f) => ({
                        candidateId: f.findingId,
                        suspectedRule: f.payload.rule,
                        publicInputs: JSON.stringify(f.payload.inputs),
                        evidenceRefs: f.payload.evidenceRefs.map((e) => e.ref),
                    })),
                ];
                const rawStorySteps = (result.walk ?? []).map((w) => w.step).filter((s) => s.trim() !== '');
                const fallbackStorySteps = result.steps.map((s) => s.evidence).filter((s) => s.trim() !== '');
                const auditorStory = rawStorySteps.length >= 2
                    ? rawStorySteps
                    : fallbackStorySteps.length >= 2
                        ? fallbackStorySteps
                        : [result.summary.trim() || 'Completed cold discovery inspection.', 'Verified subject scope prior to brief disclosure.'];

                const coldRec = blindSession.recordColdDiscovery(
                    {
                        sessionId: taskRun.sessionId,
                        treeOid,
                        checkedScope: auditedPaths.length > 0 ? auditedPaths : ['.'],
                        auditorStory,
                        coldCandidates,
                    },
                    0,
                );

                if (!coldRec.ok || coldRec.firstTurnDigest === null) {
                    taskRun.status = 'failed';
                    taskRun.failures = [...coldRec.errors];

                    return halt(state, context, 'failed', `${task.id}: blind audit Turn 1 cold capture rejected (${coldRec.errors.join('; ')})`);
                }

                const outboxRes = blindSession.prepareDisclosureOutbox(2);

                if (!outboxRes.ok || outboxRes.intent === null) {
                    taskRun.status = 'failed';
                    taskRun.failures = [outboxRes.reason];

                    return halt(state, context, 'failed', `${task.id}: blind audit disclosure outbox failed (${outboxRes.reason})`);
                }

                taskRun.blindAudit = {
                    phase: 'disclosed',
                    attempt: attemptNum,
                    briefDigest: sealedBrief.briefDigest,
                    storyDigest: sealedBrief.storyDigest,
                    treeOid,
                    firstTurnDigest: coldRec.firstTurnDigest,
                    outboxSeq: outboxRes.intent.seq,
                    statePath: blindStatePath,
                };
                taskRun.nextMessage = blindDisclosurePrompt(liveBrief, sealedBrief, coldRec.firstTurnDigest);
                store.event({
                    type: 'audit.blind_disclosed',
                    ...eventScope,
                    briefDigest: sealedBrief.briefDigest,
                    firstTurnDigest: coldRec.firstTurnDigest,
                    seq: outboxRes.intent.seq,
                });
                store.save(state);
                continue;
            }

            const commitCtx: RunContext = activeWritable === null
                ? context
                : { ...context, git: activeWritable.git, root: activeWritable.worktreeDir };

            commitForAgent(profile.runtime, task.allowed, run, taskRun, result, commitCtx);

            if (activeWritable !== null) {
                const wtBranch = activeWritable.git.currentBranch();

                if (wtBranch !== '' && wtBranch !== run.branch) {
                    return halt(state, context, 'failed', `${task.id}: agent switched exclusive turn worktree away from ${run.branch} to "${wtBranch}"`);
                }

                // Record private checkpoint on refs/lad/candidates/* without advancing refs/heads/${run.branch} before verification (PL-1 R-3).
                activeWritable.checkpoint();
            }
        }

        if (activeWritable === null && task.allowed !== 'read-only') {
            const liveWt = findLiveControllerWorktree(git, root, store.directory, run.branch, taskRun.turnWorktree?.path);

            if (liveWt !== null) {
                activeWritable = attachWritableTurnWorkspace(git, root, liveWt, run.branch, taskRun.turnWorktree?.preTurnHead ?? (git.branchExists(run.branch) ? git.resolve(run.branch) : git.head()));
            }
        }

        // A read-only task works in its snapshot, so its checks of HEAD (commits, a dirty tree, changed paths) read
        // the snapshot. The canonical checkout can be on another branch, with the operator's own commits and edits.
        const historyGit = activeWritable?.git ?? git;
        const verifyGit = activeWritable?.git ?? (roWorkspace === null ? git : new Git(roWorkspace.sourceDir));
        const verifyRoot = activeWritable?.worktreeDir ?? roWorkspace?.sourceDir ?? root;

        context.print(`  ⧗ checking ${task.id}`);
        store.event({ type: 'checks.started', ...eventScope, round: taskRun.rounds });
        // Each line is also an event, so a viewer can show which check is running and for how long.
        const log = (line: string): void => {
            store.event({ type: 'check', ...eventScope, line });
            context.print(`  · ${line}`);
        };
        const openNotes = readNotes(notesFile(store.directory, run.id, task.id, occurrence)).filter((note) => note.status === 'open');
        const checking = notesToCheck(root, state.runId, punchList, task, occurrence);
        const pinnedBar = state.riskBar ?? config.risk;
        const audit = reviewSteps(punchList).find((step) => step.id === task.id && step.role === 'remediation')?.of;
        // A remediation answers for findings routed to autoFix under the pinned risk bar (legacy OR formal, including durably recorded), OR its controller-issued canonical repairSubjects (AU-6, AU-8, AU-27, PL-3 R-2).
        const repairMultiAttemptIds = taskRun.repairJobId !== undefined && taskRun.repairSubjects !== undefined
            ? (() => {
                const countByBase = new Map<string, number>();
                const multi = new Set<string>();

                for (const subject of taskRun.repairSubjects) {
                    const baseId = subject.findingId.trim();

                    countByBase.set(baseId, (countByBase.get(baseId) ?? 0) + 1);

                    const originRun = run.tasks.find((entry) => entry.id === subject.task);
                    const distinctAttempts = new Set(
                        (originRun === undefined ? [] : taskRunFindings(originRun))
                            .filter(({ finding }) => (finding.id ?? '').trim() === baseId)
                            .map(({ attempt }) => Math.max(1, attempt)),
                    );

                    if (distinctAttempts.size > 1) multi.add(baseId);
                }

                for (const [baseId, count] of countByBase) {
                    if (count > 1) multi.add(baseId);
                }

                return [...multi];
            })()
            : [];
        const autoFixReview = autoFixFindingIdsFromTaskRun(run.tasks.find((entry) => entry.id === audit), pinnedBar);
        const findingsToReview = taskRun.repairJobId !== undefined && taskRun.repairSubjects !== undefined
            ? taskRun.repairSubjects.map((subject) => subject.subjectKey)
            : autoFixReview.listed;
        const requireQualifiedFindingIds = taskRun.repairJobId !== undefined && taskRun.repairSubjects !== undefined
            ? repairMultiAttemptIds
            : autoFixReview.multiAttemptIds;
        const repairVerifyRange = taskRun.repairVerifyOf === undefined
            ? null
            : (() => {
                const repaired = run.tasks.find((entry) => entry.repairJobId === taskRun.repairVerifyOf);

                return repaired?.startCommit != null && repaired.endCommit != null ? { from: repaired.startCommit, to: repaired.endCommit } : null;
            })();
        const range = repairVerifyRange ?? reviewedRange(punchList, run, task.id);
        const reviewedPaths = range === null ? undefined : historyGit.changedPathsBetween(range.from, range.to);
        // A first audit answers for each requirement and walks the story of its brief; a brief answers for each subject.
        const firstAudit = firstAuditId(punchList) === task.id;
        const effectiveConfig: RepositoryConfig = { ...config, risk: pinnedBar };
        const preProofHead = (() => { try { return verifyGit.head(); } catch { return taskRun.endCommit ?? taskRun.startCommit ?? null; } })();
        let verdict;

        try {
            const compiledObls = firstAudit && punchList.schemaVersion === 2
                ? compileObligations(punchList, run.digest)
                : [];
            // PL-1 R-1: For read-only audits, bind obligation discharge to the audited topic snapshot OID
            // (NEVER the canonical checkout's HEAD when the operator is checked out on `develop`)!
            const subjectOidForObls = task.allowed === 'read-only'
                ? (roWorkspace?.targetOid ?? taskRun.blindAudit?.treeOid ?? (git.branchExists(run.branch) ? git.resolve(run.branch) : verifyGit.head()))
                : (preProofHead ?? (git.branchExists(run.branch) ? git.resolve(run.branch) : verifyGit.head()));

            verdict = await verifyTask({
                git: verifyGit, root: verifyRoot, config: effectiveConfig, punchList, task, run: taskRun, result, log, openNotes, notesToCheck: checking.map((note) => note.handle), findingsToReview,
                ...(requireQualifiedFindingIds.length > 0 ? { requireQualifiedFindingIds } : {}),
                reviewedPaths,
                ...(roWorkspace !== null && taskRun.readOnlyBaseline != null
                    ? { readOnlyCanonical: { git, baseline: taskRun.readOnlyBaseline, branch: git.branchExists(run.branch) ? run.branch : null } }
                    : {}),
                ...(task.mode === 'AUDIT_BRIEF' ? { briefSubjects: briefSubjects(punchList, buildTasks(punchList), { listDigest: run.digest }).map((subject) => subject.id) } : {}),
                ...(firstAudit ? {
                    requirementsToJudge: requirementsToJudge(punchList, task.id, { listDigest: run.digest }),
                    story: briefFor(punchList, run, task.id)?.story ?? null,
                    requireWalkStepIds: taskRun.blindAudit != null,
                    ...(compiledObls.length > 0 ? {
                        obligationDischarge: {
                            obligations: compiledObls,
                            observations: [...run.tasks.flatMap((entry) => entry.observations ?? []), ...(taskRun.observations ?? [])],
                            subjectOid: subjectOidForObls,
                            registeredCheckIds: [...new Set(compiledObls.flatMap((o) => o.checkIds))],
                        },
                    } : {}),
                } : {}),
            });
        } catch (error) {
            // AU-28: Persist a dedicated recovery hold recording the pre-proof tip (`preProofHead`,
            // NOT `startCommit`) vs. observed checkout identity before releasing ownership.
            if (error instanceof ProofRestoreError) {
                const observedBranch = (() => { try { return verifyGit.currentBranch(); } catch { return ''; } })();
                const observedHead = (() => { try { return verifyGit.head(); } catch { return 'unknown'; } })();
                const observedDirty = (() => { try { return verifyGit.dirtyPaths(); } catch { return []; } })();
                const reason = `verification checkout restoration failed (expected branch ${run.branch}, expected head ${preProofHead?.slice(0, 12) ?? 'unknown'}, observed branch "${observedBranch || 'HEAD'}" at ${observedHead.slice(0, 12)}, dirty: ${observedDirty.length}): ${error.message}`;

                taskRun.failures = [reason];
                run.status = 'held';
                run.recoveryHold = {
                    kind: 'proof-restore',
                    task: task.id,
                    checkoutPath: verifyRoot,
                    expectedBranch: run.branch,
                    expectedHead: preProofHead,
                    observedBranch: observedBranch || null,
                    observedHead,
                    observedDirtyCount: observedDirty.length,
                    reason,
                    at: new Date().toISOString(),
                };
                store.event({
                    type: 'verification.recovery',
                    ...eventScope,
                    expectedBranch: run.branch,
                    expectedHead: preProofHead,
                    observedBranch: observedBranch || null,
                    observedHead,
                    observedDirtyCount: observedDirty.length,
                    reason,
                });

                return halt(state, context, 'held', reason);
            }

            throw error;
        }

        // AU-29, AU-30: Infrastructure/audit unavailability or unconfirmed cleanup holds for verifier retry without spending repair rounds.
        if (verdict.unavailableHold !== undefined) {
            taskRun.reverify = true;
            store.event({ type: 'verification.held', ...eventScope, reason: verdict.unavailableHold });

            return halt(state, context, 'held', verdict.unavailableHold);
        }

        if (verdict.questions.length > 0) {
            taskRun.status = 'needs_input';
            taskRun.questions = verdict.questions;
            taskRun.runnerQuestion = true;
            taskRun.pendingApproval = verdict.approvals;
            store.event({ type: 'questions', ...eventScope, fromRunner: true, questions: verdict.questions });

            return halt(state, context, 'needs_input', `${task.id} needs your approval; see lad status, then lad answer`);
        }

        if (verdict.proofs !== undefined) {
            taskRun.proofs = verdict.proofs;
            store.event({ type: 'proofs', ...eventScope, proofs: verdict.proofs });
        }

        if (verdict.failures.length === 0) {
            // PL-1 R-1: Re-verify pinned authority before marking ANY task (including the final task) done.
            if (run.authoritySnapshot !== undefined) {
                const doneCheck = verifyAuthoritySnapshot(root, punchList, config, run.authoritySnapshot);

                if (!doneCheck.ok) {
                    const revertedSet = new Set((taskRun.frozenRevertPaths ?? []).map((p) => p.trim().replaceAll('\\', '/').replace(/^\.\//, '')));
                    const onlyRestoredFrozenInode = revertedSet.size > 0
                        && doneCheck.current !== null
                        && doneCheck.drifted.every((entry) => (
                            revertedSet.has(entry.logicalPath.trim().replaceAll('\\', '/').replace(/^\.\//, ''))
                            && entry.expectedPresent === entry.actualPresent
                            && entry.expectedHash === entry.actualHash
                        ));

                    if (onlyRestoredFrozenInode && doneCheck.current !== null) {
                        run.authoritySnapshot = doneCheck.current;
                    } else {
                        const paths = doneCheck.drifted.map((entry) => entry.logicalPath).join(', ');

                        taskRun.status = 'failed';
                        taskRun.failures = [`pinned authority drifted before completion (${paths})`];

                        return halt(
                            state,
                            context,
                            'failed',
                            `${task.id}: pinned authority drifted before completion (${paths}); re-admit the updated authority to create a new revision`,
                        );
                    }
                }
            }

            // PL-3 R-3: Reconcile Turn 2 through the durable BlindAuditSession (cold-candidate disposition & origin accounting)!
            // Fail closed if the durable session file is missing so undisposed cold candidates can NEVER silently disappear!
            if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
                if (!existsSync(taskRun.blindAudit.statePath)) {
                    const reason = `blind audit durable session file missing (${taskRun.blindAudit.statePath}); cannot reconcile cold candidates`;

                    taskRun.status = 'failed';
                    taskRun.failures = [reason];

                    return halt(state, context, 'failed', `${task.id}: ${reason}`);
                }

                const liveBriefDone = briefFor(punchList, run, task.id);

                if (liveBriefDone !== null && taskRun.sessionId !== null && taskRun.blindAudit.firstTurnDigest !== null) {
                    const sealedBriefDone = sealAuditBrief(taskRun.blindAudit.treeOid, liveBriefDone.entries, liveBriefDone.story);
                    const attemptKey: [string, number, string, number] = [state.runId, occurrence, task.id, taskRun.blindAudit.attempt ?? Math.max(1, taskRun.attempt ?? 1)];
                    const blindSession = new BlindAuditSession({
                        sessionId: taskRun.sessionId,
                        attempt: attemptKey,
                        treeOid: taskRun.blindAudit.treeOid,
                        sealedBrief: sealedBriefDone,
                        requiredObligations: requirementsToJudge(punchList, task.id, { listDigest: run.digest }),
                        auditedPaths: reviewedPaths ?? [],
                        firewall: { promptText: '', accessiblePaths: [], excludedMarkers: [] },
                        preregisteredBudgetMicroUsd: 100_000_000,
                        statePath: taskRun.blindAudit.statePath,
                    });
                    const coldCandidates = blindSession.state.coldReport?.coldCandidates ?? [];
                    const finalFindingIds = [
                        ...result.findings.map((f, idx) => ((f.id ?? '').trim() !== '' ? f.id!.trim() : `finding-${idx + 1}`)),
                        ...(result.formalFindings ?? []).map((f) => f.findingId),
                    ];
                    const finalIdSet = new Set(finalFindingIds);
                    const coldMatchedFindingIds = new Set<string>();
                    const coldDispositions: ColdCandidateDisposition[] = coldCandidates.map((cand) => {
                        if (finalIdSet.has(cand.candidateId)) {
                            coldMatchedFindingIds.add(cand.candidateId);

                            return {
                                candidateId: cand.candidateId,
                                disposition: 'confirmed' as const,
                                findingId: cand.candidateId,
                                reason: 'Confirmed in Turn 2 post-disclosure audit.',
                            };
                        }

                        const retractionNote = result.notes.find((n) => n.toLowerCase().includes(cand.candidateId.toLowerCase()) && /retract|false positive|not a defect|does not hold/i.test(n));

                        return {
                            candidateId: cand.candidateId,
                            disposition: 'retracted' as const,
                            findingId: null,
                            reason: retractionNote ?? '',
                        };
                    });
                    const postDisclosureDiscoveries = finalFindingIds
                        .filter((fid) => !coldMatchedFindingIds.has(fid))
                        .map((findingId) => {
                            const legacy = result.findings.find((f) => f.id === findingId);
                            const formal = (result.formalFindings ?? []).find((f) => f.findingId === findingId);

                            return {
                                findingId,
                                origin: 'post_disclosure' as const,
                                title: legacy?.title ?? formal?.payload.rule ?? findingId,
                                evidence: legacy?.location ?? formal?.payload.evidenceRefs[0]?.ref ?? 'post-disclosure audit',
                            };
                        });
                    const reconciled = blindSession.recordPostDisclosureResult(
                        {
                            sessionId: taskRun.sessionId,
                            treeOid: taskRun.blindAudit.treeOid,
                            briefDigest: taskRun.blindAudit.briefDigest,
                            firstTurnDigest: taskRun.blindAudit.firstTurnDigest,
                            requirementReview: result.requirementReview ?? [],
                            coverage: result.coverage ?? [],
                            walk: result.walk ?? [],
                            findings: finalFindingIds.map((id) => ({ id })),
                            coldDispositions,
                            newDiscoveries: postDisclosureDiscoveries,
                        },
                        0,
                        { requireStepIds: true },
                    );

                    if (!reconciled.ok) {
                        if (!scheduleRepair(state, taskRun, [...reconciled.errors], context, occurrence, run.id)) {
                            return false;
                        }

                        continue;
                    }
                }

                taskRun.blindAudit.phase = 'completed';
                taskRun.blindAudit.dispatchInFlight = false;
            }
            taskRun.frozenRevertPaths = [];
            taskRun.readOnlyBaseline = null;
            taskRun.status = 'done';
            taskRun.endCommit = task.allowed === 'read-only'
                ? (roWorkspace?.targetOid ?? (git.branchExists(run.branch) ? git.resolve(run.branch) : verifyGit.head()))
                : verifyGit.head();
            taskRun.failures = [];

            if (range !== null && result.findings.length > 0 && taskRun.startCommit !== null) {
                // PL-3 R-4: Pass the writable canonical repository root (`activeWritable?.worktreeDir ?? root`),
                // NEVER the locked read-only `roWorkspace.sourceDir`, so Git four-cell materialization succeeds!
                await traceFindings(run, punchList, task, taskRun, result, { ...context, git: activeWritable?.git ?? git, root: activeWritable?.worktreeDir ?? root });
            }

            // PL-1 R-3 & AU-61: Publish verified private checkpoint onto refs/heads/${run.branch} via strict CAS
            // against preTurnHead ONLY now that verification passed! Refuse if an intervening commit advanced the topic!
            if (activeWritable !== null) {
                try {
                    activeWritable.publish();
                } catch (publishError) {
                    const reason = `${task.id}: refusing to overwrite concurrent commit on ${run.branch} (expected ${activeWritable.preTurnHead.slice(0, 12)}): ${(publishError as Error).message}`;

                    taskRun.status = 'failed';
                    taskRun.failures = [reason];

                    return halt(state, context, 'failed', reason);
                }
                activeWritable.release();
                activeWritable = null;

                // Advance the pinned authority snapshot strictly for in-scope repo files committed
                // by this verified task onto `run.branch` (e.g. `CONTEXT_MAP.md` or reference files),
                // while preserving fail-closed drift detection for any external out-of-band edit.
                if (run.authoritySnapshot !== undefined) {
                    const postPublishCheck = verifyAuthoritySnapshot(root, punchList, config, run.authoritySnapshot);

                    if (!postPublishCheck.ok && verifiedRunAuthorityDriftEntries(git, root, run, postPublishCheck.drifted)) {
                        run.authoritySnapshot = captureAuthoritySnapshot(root, punchList, config, {
                            listDigest: run.digest,
                            snapshotDir: authoritySnapshotDir,
                            strictMissing: false,
                        });
                    }
                }
            }
            taskRun.turnWorktree = null;

            store.save(state);

            if (checking.length > 0) {
                const reviews = result.noteReview ?? [];

                recordReviews(root, state.runId, task.id, checking, reviews);
                store.event({ type: 'notes.reviewed', ...eventScope, reviews });
            }

            store.event({ type: 'task.done', ...eventScope, endCommit: taskRun.endCommit, rounds: taskRun.rounds, turns: taskRun.turns });
            context.print(`  ✓ ${task.id} done at ${taskRun.endCommit.slice(0, 8)}${result.noChange === null ? '' : ` with no change: ${result.noChange}`}`);

            return true;
        }

        taskRun.frozenRevertPaths = verdict.frozenTouched ?? [];

        if (!scheduleRepair(state, taskRun, verdict.failures, context, occurrence, run.id)) {
            return false;
        }
        } finally {
            roWorkspace?.cleanup();
            roWorkspace = null;
        }
    }
    } finally {
        // AU-61: Retain the locked turn worktree whenever the task did NOT complete cleanly (blocked,
        // needs_input, stopped, failed, or crash) so uncommitted drafts survive and resume reacquires it!
        if (taskRun.status === 'done' && activeWritable !== null) {
            activeWritable.release();
            taskRun.turnWorktree = null;
        }
    }
}

/**
 * Records where the lines that a review's findings name came from: a defect in an earlier fix of the run, or a defect
 * that an earlier review checked and did not report. The remediation's prompt and the scorecard show it. A failure
 * of git here costs only the labels, so it never stops the task.
 */
async function traceFindings(run: PunchListRun, punchList: PunchList, task: Task, taskRun: TaskRun, result: TaskResult, context: RunContext): Promise<void> {
    let traced: NonNullable<TaskRun['origins']>;

    try {
        traced = findingOrigins(context.git, punchList, run, task.id, result.findings, taskRun.startCommit!, context.store.runId);
    } catch (error) {
        context.print(`  · the runner could not trace ${task.id}'s findings: ${(error as Error).message}`);

        return;
    }

    const currentAttempt = taskRun.attempt ?? 1;
    const priorOrigins = (taskRun.origins ?? []).filter((entry) => (entry.attempt ?? 1) !== currentAttempt);

    taskRun.origins = [...priorOrigins, ...traced];

    if (traced.length === 0) return;

    context.store.event({ type: 'findings.traced', occurrence: run.occurrence ?? 0, punchList: run.id, task: task.id, origins: traced });

    for (const origin of traced) {
        const parts = [
            ...(origin.inFixOf.length === 0 ? [] : [`in the fix for ${origin.inFixOf.join(', ')}`]),
            ...(origin.missedBy.length === 0 ? [] : [`in code that ${origin.missedBy.join(', ')} checked`]),
        ];

        if (parts.length > 0) context.print(`  · ${origin.finding} is ${parts.join(', and ')} (${origin.introducedBy}${origin.commit === null ? '' : `, ${origin.commit.slice(0, 8)}`})`);

        if (origin.commit !== null && taskRun.startCommit !== null) {
            const parentCommit = run.tasks[0]?.startCommit ?? taskRun.startCommit;
            const childCommit = taskRun.startCommit;
            const parentTreeOid = (() => { try { return context.git.treeOf(parentCommit); } catch { return parentCommit; } })();
            const childTreeOid = (() => { try { return context.git.treeOf(childCommit); } catch { return childCommit; } })();
            const witnessedSiblings = [...new Set(
                run.tasks.flatMap((entry) => (entry.proofs ?? [])
                    .filter((p) => p.onStartCommit === 'failed')
                    .map((p) => `${p.subject}:${p.id}`)),
            )];
            const witnessPath = origin.location.split(':')[0] ?? '';
            const witnessBytes = witnessPath !== '' && existsSync(join(context.root, witnessPath))
                ? readFileSync(join(context.root, witnessPath))
                : Buffer.from(`${origin.finding}:${origin.location}`, 'utf8');
            const witnessSourceDigest = sha256Hex(witnessBytes);
            const nomination: CausalNomination = {
                nominationKey: `${run.occurrence ?? 0}:${task.id}#${Math.max(1, currentAttempt)}:${origin.finding}`,
                occurrence: run.occurrence ?? 0,
                taskId: task.id,
                attempt: Math.max(1, currentAttempt),
                findingId: origin.finding,
                minimizedWitnessDigest: sha256Hex(`${childTreeOid}:${origin.finding}:${witnessSourceDigest}`),
                witnessSourceDigest,
                alternativeExplanation: `Neighboring edit or prior commit before ${origin.introducedBy}`,
                parentOid: parentTreeOid,
                childOid: childTreeOid,
                deltaA: { id: origin.introducedBy, description: `Task ${origin.introducedBy} commit ${origin.commit}` },
                deltaB: { id: `${task.id}:neighbor`, description: 'Neighboring delta' },
                environmentId: context.store.runId,
                checkId: `audit:${task.id}`,
                neighborCheckId: `neighbor:${task.id}`,
                preservedSiblingCases: witnessedSiblings,
            };

            const matchingFinding = result.findings.find((f) => f.id === origin.finding);
            const proofTestSelector = (matchingFinding?.proofTest ?? '').trim();
            const runOneTemplate = context.config.requirementTests?.runOne;
            const executeReplay = context.causalReplay ?? (async (nom: CausalNomination): Promise<FourCellReplayResult> => {
                const replayDir = mkdtempSync(join(tmpdir(), 'lad-causal-replay-'));
                const deltaACommit = origin.commit!;
                const neighborCommit = childCommit !== deltaACommit ? childCommit : parentCommit;

                try {
                    return await runFourCellIntervention({
                        nomination: nom,
                        repoRoot: context.root,
                        materializeCell: async (cellId) => materializeGitFourCell({
                            repoRoot: context.root,
                            cellId,
                            parentOid: parentCommit,
                            deltaACommit,
                            deltaBCommit: neighborCommit,
                            tempDir: replayDir,
                        }),
                        runCellCheck: async (cellId, treeOid, repeat) => {
                            const resetToken = `${nom.nominationKey}:${cellId}:r${repeat}:${randomUUID().slice(0, 8)}`;
                            const observationId = `obs-${nom.nominationKey}:${cellId}:r${repeat}:${randomUUID().slice(0, 8)}`;

                            // PL-3 R-4: NEVER fabricate defect presence from cellId or fake passing controls!
                            // Require an actual executable proof command to observe defectPresent + gate control.
                            if (runOneTemplate === undefined || proofTestSelector === '') {
                                return {
                                    defectPresent: false,
                                    neighborPassed: false,
                                    preservedSiblingsPassed: false,
                                    resetToken,
                                    observationId,
                                    sourceDigest: witnessSourceDigest,
                                };
                            }

                            const checkDir = join(replayDir, `exec-${cellId}-r${repeat}`);
                            const archiveRes = spawnSync('git', ['-C', context.root, 'archive', treeOid], {
                                env: cleanGitEnv(),
                                maxBuffer: 64 * 1024 * 1024,
                            });

                            mkdirSync(checkDir, { recursive: true });
                            if (archiveRes.status !== 0) {
                                return {
                                    defectPresent: false,
                                    neighborPassed: false,
                                    preservedSiblingsPassed: false,
                                    resetToken,
                                    observationId,
                                    sourceDigest: witnessSourceDigest,
                                };
                            }
                            const untar = spawnSync('tar', ['-xf', '-', '-C', checkDir], { input: archiveRes.stdout });

                            if (untar.status !== 0) {
                                return {
                                    defectPresent: false,
                                    neighborPassed: false,
                                    preservedSiblingsPassed: false,
                                    resetToken,
                                    observationId,
                                    sourceDigest: witnessSourceDigest,
                                };
                            }

                            const shellInfraError = (label: string, out: ShellOutcome): string | null => {
                                if (out.timedOut) return `${label} timed out`;
                                if (out.signal !== null) return `${label} killed by signal ${out.signal}`;
                                if (out.exitCode === 126 || out.exitCode === 127 || out.exitCode > 128 || out.exitCode < 0) {
                                    return `${label} failed with infrastructure exit ${out.exitCode}: ${(out.stderr || out.stdout).trim().slice(0, 200)}`;
                                }

                                return null;
                            };

                            const cmd = runOneTemplate.replace('{test}', `'${proofTestSelector.replace(/'/g, "'\\''")}'`);
                            const witnessOut = await runShell(cmd, checkDir, context.config.caps);
                            const witnessInfra = shellInfraError('proof command', witnessOut);

                            if (witnessInfra !== null) {
                                return {
                                    defectPresent: false,
                                    neighborPassed: false,
                                    preservedSiblingsPassed: false,
                                    resetToken,
                                    observationId,
                                    sourceDigest: witnessSourceDigest,
                                    infrastructureError: witnessInfra,
                                };
                            }

                            // PL-3 R-4: Exercise EVERY configured gate command (not only gate[0]), and fail closed on
                            // missing gates or any gate infrastructure error!
                            let allGatesPassed = context.config.gate.length > 0;
                            let gateInfra: string | null = null;

                            for (let g = 0; g < context.config.gate.length; g += 1) {
                                const gateCmd = context.config.gate[g]!;
                                const gateOut = await runShell(gateCmd, checkDir, context.config.caps);
                                const err = shellInfraError(`gate[${g}]`, gateOut);

                                if (err !== null) {
                                    gateInfra = err;
                                    allGatesPassed = false;
                                    break;
                                }

                                if (gateOut.exitCode !== 0) {
                                    allGatesPassed = false;
                                }
                            }

                            return {
                                defectPresent: witnessOut.exitCode !== 0,
                                neighborPassed: allGatesPassed,
                                preservedSiblingsPassed: allGatesPassed,
                                resetToken,
                                observationId,
                                sourceDigest: witnessSourceDigest,
                                ...(gateInfra === null ? {} : { infrastructureError: gateInfra }),
                            };
                        },
                    });
                } finally {
                    rmSync(replayDir, { recursive: true, force: true });
                }
            });

            try {
                const replayRes = await executeReplay(nomination);

                context.store.event({
                    type: 'findings.causal_replayed',
                    occurrence: run.occurrence ?? 0,
                    punchList: run.id,
                    task: task.id,
                    nominationKey: nomination.nominationKey,
                    attribution: replayRes.attribution,
                    bitPattern: replayRes.bitPattern,
                    reason: replayRes.reason,
                });
            } catch (err) {
                context.print(`  · causal replay for ${origin.finding} remained unresolved: ${(err as Error).message}`);
            }
        }
    }
}

function remapExternalAuthoritySources(
    punchList: PunchList,
    task: Task,
    root: string,
    snapshot?: PunchListRun['authoritySnapshot'],
): { punchList: PunchList; task: Task } {
    if (snapshot === undefined || snapshot.entries.length === 0) {
        return { punchList, task };
    }

    const snapshotByLogical = new Map<string, string>();

    for (const entry of snapshot.entries) {
        if (entry.present && entry.snapshotPath !== null) {
            snapshotByLogical.set(entry.logicalPath, entry.snapshotPath);
        }
    }

    if (snapshotByLogical.size === 0) {
        return { punchList, task };
    }

    const mapSource = <T extends { path: string }>(source: T): T => {
        if (!isAbsolute(source.path) || !relative(root, source.path).startsWith('..')) {
            return source;
        }

        const mapped = snapshotByLogical.get(source.path);

        return mapped === undefined ? source : { ...source, path: mapped };
    };

    const mappedTask: Task = {
        ...task,
        ...(task.readFirst === undefined ? {} : { readFirst: task.readFirst.map(mapSource) }),
    };
    const mappedPunchList: PunchList = {
        ...punchList,
        authority: punchList.authority.map(mapSource),
        ...(punchList.readFirst === undefined ? {} : { readFirst: punchList.readFirst.map(mapSource) }),
        tasks: punchList.tasks.map((entry) => (entry.id === task.id ? mappedTask : entry)),
    };

    return { punchList: mappedPunchList, task: mappedTask };
}

/**
 * The exact captured files outside the repository that hold the punch list's sources (PL-1 R-1).
 * Never grants directory-wide access to parent directories of external sources: prefers the
 * immutable captured snapshot path when present, otherwise the exact file path itself.
 */
function outsideSources(punchList: PunchList, task: Task, root: string, snapshot?: PunchListRun['authoritySnapshot']): string[] {
    const paths = [...punchList.authority, ...(punchList.readFirst ?? []), ...(task.readFirst ?? [])].map((source) => source.path);
    const snapshotByLogical = new Map<string, string>();

    for (const entry of snapshot?.entries ?? []) {
        if (entry.present && entry.snapshotPath !== null) {
            snapshotByLogical.set(entry.logicalPath, entry.snapshotPath);
        }
    }

    return [...new Set(
        paths
            .filter((path) => isAbsolute(path) && relative(root, path).startsWith('..'))
            .map((path) => snapshotByLogical.get(path) ?? path),
    )];
}

/** Queues a repair round, or fails the task when the rounds are used up. */
function scheduleRepair(state: RunState, taskRun: TaskRun, failures: string[], context: RunContext, occurrence?: number, punchListId?: string): boolean {
    const repeated = repeatedFailureKinds(taskRun.failures, failures, context.config.gate);

    taskRun.failures = failures;
    context.store.event({
        type: 'checks.failed',
        ...(occurrence === undefined ? {} : { occurrence }),
        ...(punchListId === undefined ? {} : { punchList: punchListId }),
        task: taskRun.id,
        round: taskRun.rounds,
        failures,
    });

    for (const failure of failures) {
        context.print(`  ✗ ${failure.split('\n')[0]}`);
    }

    if (taskRun.rounds >= maxRepairRounds) {
        taskRun.status = 'failed';

        return halt(state, context, 'failed', `${taskRun.id} still fails after ${maxRepairRounds} repair rounds; lad status shows the failures`);
    }

    if (taskRun.blindAudit != null && taskRun.blindAudit.phase === 'disclosed') {
        taskRun.blindAudit.dispatchInFlight = false;
    }
    taskRun.rounds += 1;
    // Same-session check-repair rounds belong to the SAME attempt so recordedFindings merges via
    // mergeSameAttemptFinding() (AU-7) instead of cloning identical findings into distinct attempts.
    taskRun.nextMessage = repairMessage(failures, taskRun.rounds, repeated);
    context.store.save(state);

    return true;
}

/**
 * A Codex agent commits for itself: its sandbox may write the git directory. When
 * a writable Codex task still ends done with work in the tree, the runner commits it for
 * the agent: first each commit the result lists, with only its paths, so that each fix gets its
 * own commit, and then the rest with commitMessage.
 *
 * R-4 confinement: NEVER stage or commit when the task is read-only, when the punch list is
 * executing on its canonical base branch, or when the workspace is not checked out on `run.branch`.
 */
function commitForAgent(runtime: Runtime, allowed: Allowed, run: PunchListRun, taskRun: TaskRun, result: TaskResult, context: RunContext): void {
    const { git } = context;
    const current = git.currentBranch();

    if (allowed === 'read-only' || run.branch === run.base || current === run.base || (current !== '' && current !== run.branch)) {
        return;
    }

    if (runtime !== 'codex' || git.dirtyPaths().length === 0) {
        return;
    }

    const committed = (message: string): void => {
        context.store.event({ type: 'runner.committed', occurrence: run.occurrence ?? 0, punchList: run.id, task: taskRun.id, message });
        context.print(`  · committed for the agent: ${message.split('\n')[0]}`);
    };

    for (const commit of result.commits ?? []) {
        const unchanged = git.commitPaths(commit.message, commit.paths);

        if (unchanged.length < commit.paths.length) committed(commit.message);
        if (unchanged.length > 0) context.print(`  · no change to commit in ${unchanged.join(', ')} for "${commit.message.split('\n')[0]}"`);
    }

    if (result.commitMessage !== null && git.dirtyPaths().length > 0) {
        git.commitAll(result.commitMessage);
        committed(result.commitMessage);
    }
}

const LEADING_FINDING_FRAME_RE = /^(?:for|regarding|about|on)\s+(?:finding\s+)?(?:[A-Za-z0-9._-]+(?:#\d+)?:)?[A-Z][A-Z0-9._-]*-\d+,\s*/i;
const FINDING_REF_TOKEN = '(?:(?:(?:the|this)\\s+)?(?:(?:rare|critical)\\s+)*(?:(?:finding|edge\\s+case|case|issue|defect|risk)\\s+)?(?:[A-Za-z0-9._-]+(?:#\\d+)?:)?[A-Z][A-Z0-9._-]*-\\d+)';
const DISPOSITION_MODAL_AND_VERB_RE = /^(?:(?:should\s+we|do\s+you\s+want(?:\s+us)?\s+to|would\s+you\s+like(?:\s+us)?\s+to|may\s+we|can\s+we|is\s+it\s+(?:ok|okay|acceptable)\s+to)\s+)?(?:(?:accept|waive|defer|leave\s+open)\s+or\s+(?:fix|remediate|address)|(?:fix|remediate|address)\s+or\s+(?:accept|waive|defer|leave\s+open)|approve\s+(?:accepting|deferring|waiving|ignoring|leaving\s+open)|accept(?:ing)?|fix(?:ing)?|remediat(?:e|ing)|defer(?:ring)?|waiv(?:e|ing)|ignor(?:e|ing)|leave\s+open|judge|handle|address)\s+/i;
const DIRECT_TARGET_AND_BINARY_TAIL_RE = new RegExp(
    `^(?:(?:the\\s+(?:rare\\s+)?(?:critical\\s+)?(?:risk|finding|issue|defect)(?:\\s+(?:of|for)\\s+${FINDING_REF_TOKEN})?)|(?:this\\s+(?:rare\\s+)?(?:critical\\s+)?(?:risk|finding|issue|defect))|${FINDING_REF_TOKEN}|it)`
    + `(?:\\s+(?:for\\s+now|now|as[- ]is|at\\s+merge|to\\s+merge|to\\s+review|later|please`
    + `|or\\s+(?:fix|remediate|address|accept|waive|defer|leave\\s+open|not)(?:\\s+(?:it|the\\s+risk|the\\s+finding|this\\s+finding|${FINDING_REF_TOKEN}))?(?:\\s+(?:now|later|for\\s+now|at\\s+merge|as[- ]is))?`
    + `|and\\s+(?:proceed|continue|move\\s+on|defer(?:\\s+it)?|leave(?:\\s+it)?\\s+open)(?:\\s+(?:for\\s+now|at\\s+merge|as[- ]is))?))*$`,
    'i',
);
const PURE_DISPOSITION_OPTION_RE = /^(?:yes|no|accept(?:\s+(?:risk|finding|it|as[- ]is|now|for\s+now|and\s+defer))?|fix(?:\s+(?:it|now|first|later))?|remediate(?:\s+(?:it|now|first))?|defer(?:\s+(?:it|fix|remediation|to\s+merge|to\s+review))?|waive(?:\s+(?:it|risk))?|ignore(?:\s+(?:it|risk))?|leave\s+open|judge(?:\s+(?:at\s+merge|later))?|skip(?:\s+(?:fix|remediation))?|keep\s+as[- ]is|approve(?:\s+accepting)?|reject)$/i;

/** Deterministic canonical prompt synthesized by the runner for structured rare-Critical disposition questions. */
export function synthesizeRareCriticalPrompt(findingRefs: string[]): string {
    const label = findingRefs.join(', ');

    return `Accept the risk of ${label} or fix ${findingRefs.length === 1 ? 'it' : 'them'}?`;
}

function hasPureDispositionOptions(options: string[]): boolean {
    const trimmed = options.map((opt) => opt.trim()).filter((opt) => opt !== '');

    return trimmed.length === 0 || trimmed.every((opt) => PURE_DISPOSITION_OPTION_RE.test(opt.replace(/[.!?]+$/g, '').trim()));
}

/**
 * Layer-1 deterministic grammar check: matches ONLY canonical Accept/Fix disposition templates
 * targeting a finding reference (e.g. "Should we accept or fix F-2?", "For F-1, should we accept the risk?").
 * Any free-form English prose clause fails closed here and requires either structured
 * `kind: "rare-critical-disposition"` (with empty prompt) or a Layer-2 QuestionClassifier.
 */
function isCanonicalDispositionTemplate(questionText: string): boolean {
    const prompt = questionText
        .replace(/[\u2018\u2019\u02BC]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .trim();

    if (prompt === '' || (prompt.match(/\?/g) ?? []).length > 1 || /[;\n]/.test(prompt)) {
        return false;
    }

    const core = prompt.replace(/\?+$/, '').trim().replace(LEADING_FINDING_FRAME_RE, '');
    const headMatch = DISPOSITION_MODAL_AND_VERB_RE.exec(core);

    if (headMatch === null) return false;

    const rest = core.slice(headMatch[0].length).trim();

    return rest !== '' && DIRECT_TARGET_AND_BINARY_TAIL_RE.test(rest);
}

interface IndexedRareFinding {
    taskId: string;
    attempt: number;
    id: string;
    title: string;
    trigger: string;
    isRareCritical: boolean;
}

interface RareCriticalAnalysis {
    parked: Question[];
    blocking: Question[];
    /** Questions that passed origin + option checks but carry free-form prose eligible for Layer-2 classification. */
    deferredToClassifier: { question: Question; refs: string[]; summaries: { id: string; title: string; trigger: string }[] }[];
}

function analyzeRareCriticalQuestions(
    questions: Question[],
    run: PunchListRun,
    currentResult: TaskResult,
    currentTaskId?: string,
    originContext?: { runId?: string; occurrence?: number; attempt?: number },
): RareCriticalAnalysis {
    const expectedRunId = originContext?.runId;
    const expectedOccurrence = originContext?.occurrence ?? run.occurrence ?? 0;
    const activeAttempt = Math.max(1, originContext?.attempt ?? 1);
    const indexed: IndexedRareFinding[] = [];
    const seenOrigin = new Set<string>();
    const add = (taskId: string, attempt: number, finding: { id?: string; severity: string; likelihood?: string; title?: string; trigger?: string }): void => {
        const id = (finding.id ?? '').trim();

        if (id === '') return;

        const normAttempt = Math.max(1, attempt);
        const originKey = `${taskId}#${normAttempt}:${id}`;
        const entry: IndexedRareFinding = {
            taskId,
            attempt: normAttempt,
            id,
            title: finding.title ?? '',
            trigger: finding.trigger ?? '',
            isRareCritical: finding.severity === 'critical' && finding.likelihood === 'rare',
        };

        if (seenOrigin.has(originKey)) {
            const idx = indexed.findIndex((item) => item.taskId === taskId && item.attempt === normAttempt && item.id === id);

            if (idx >= 0) indexed[idx] = entry;

            return;
        }

        seenOrigin.add(originKey);
        indexed.push(entry);
    };

    for (const entry of run.tasks) {
        for (const { finding, attempt } of taskRunFindings(entry)) {
            add(entry.id, attempt, finding);
        }
    }

    const activeTask = currentTaskId ?? '__current__';

    for (const finding of currentResult.findings) {
        add(activeTask, activeAttempt, finding);
    }

    const resolveRef = (rawRef: string): { status: 'rare-critical' | 'other' | 'ambiguous' | 'unknown'; findings: IndexedRareFinding[] } => {
        const ref = rawRef.trim();

        if (ref === '') return { status: 'unknown', findings: [] };

        // Full canonical subjectKey: `<run>/<occ>/<task>#<att>:finding:<id>` -> validate ALL components (AU-10)!
        const fullSubjectMatch = /^([^/]+)\/(\d+)\/([^#]+)#(\d+):finding:(.+)$/.exec(ref);

        if (fullSubjectMatch !== null) {
            const [, refRunId, refOccStr, refTask, refAttStr, refId] = fullSubjectMatch;

            if (expectedRunId === undefined || refRunId !== expectedRunId) return { status: 'unknown', findings: [] };
            if (Number(refOccStr) !== expectedOccurrence) return { status: 'unknown', findings: [] };

            const refAttempt = Number(refAttStr);
            const exact = indexed.find((entry) => entry.taskId === refTask && entry.attempt === refAttempt && entry.id === refId);

            return exact === undefined
                ? { status: 'unknown', findings: [] }
                : { status: exact.isRareCritical ? 'rare-critical' : 'other', findings: [exact] };
        }

        if (ref.includes('/') || ref.includes(':finding:')) {
            return { status: 'unknown', findings: [] };
        }

        const attemptMatch = /^([^#:]+)#(\d+):(.+)$/.exec(ref);

        if (attemptMatch !== null) {
            const [, targetTask, targetAttStr, targetId] = attemptMatch;
            const targetAtt = Number(targetAttStr);
            const exact = indexed.find((entry) => entry.taskId === targetTask && entry.attempt === targetAtt && entry.id === targetId);

            return exact === undefined
                ? { status: 'unknown', findings: [] }
                : { status: exact.isRareCritical ? 'rare-critical' : 'other', findings: [exact] };
        }

        if (ref.includes(':')) {
            const colon = ref.indexOf(':');
            const targetTask = ref.slice(0, colon);
            const targetId = ref.slice(colon + 1);
            const matches = indexed.filter((entry) => entry.taskId === targetTask && entry.id === targetId);

            if (matches.length === 0) return { status: 'unknown', findings: [] };
            if (matches.length > 1) return { status: 'ambiguous', findings: matches };

            return { status: matches[0]!.isRareCritical ? 'rare-critical' : 'other', findings: matches };
        }

        const allMatches = indexed.filter((entry) => entry.id === ref);

        if (allMatches.length === 0) return { status: 'unknown', findings: [] };
        // AU-10: A bare finding ID shared across multiple distinct origins (even if all are rare
        // Criticals) is ambiguous and must be origin-qualified before parking.
        if (allMatches.length > 1) return { status: 'ambiguous', findings: allMatches };

        return { status: allMatches[0]!.isRareCritical ? 'rare-critical' : 'other', findings: allMatches };
    };

    const allKnownIds = [...new Set(indexed.map((entry) => entry.id))];
    const parked: Question[] = [];
    const blocking: Question[] = [];
    const deferredToClassifier: RareCriticalAnalysis['deferredToClassifier'] = [];

    for (const question of questions) {
        if (question.kind === 'blocking' || question.dispositionOnly === false || !hasPureDispositionOptions(question.options)) {
            blocking.push(question);
            continue;
        }

        const explicit = (question.findingRefs ?? []).map((ref) => ref.trim()).filter((ref) => ref !== '');
        const mentionedKnown = allKnownIds.length === 0 ? [] : findingIdsIn(question.question, allKnownIds);
        const refs = explicit.length > 0 ? explicit : mentionedKnown;

        if (refs.length === 0) {
            blocking.push(question);
            continue;
        }

        const resolutions = refs.map((ref) => resolveRef(ref));

        if (!resolutions.every((res) => res.status === 'rare-critical')) {
            blocking.push(question);
            continue;
        }

        // AU-10: Explicit findingRefs must NEVER override finding IDs named in the prompt itself.
        // If the prompt mentions any known finding ID (e.g. an ordinary finding `ORD-1`) or any
        // finding-shaped token (`Z-99`) not covered by the resolved explicit rare-Critical refs, block!
        if (explicit.length > 0 && question.question.trim() !== '') {
            const resolvedExplicitIds = new Set(resolutions.flatMap((res) => res.findings.map((f) => f.id)));
            const promptTokens = [...new Set([
                ...mentionedKnown,
                ...(question.question.match(/\b[A-Z][A-Z0-9._-]*-\d+\b/g) ?? []),
            ])];

            if (promptTokens.some((token) => !resolvedExplicitIds.has(token))) {
                blocking.push(question);
                continue;
            }
        }

        const trimmedPrompt = question.question.trim();

        // Layer 1a: Structured discriminated rare-critical-disposition with empty prompt -> synthesize deterministically!
        if (question.kind === 'rare-critical-disposition' && explicit.length > 0 && trimmedPrompt === '') {
            parked.push({
                ...question,
                question: synthesizeRareCriticalPrompt(explicit),
                findingRefs: explicit,
            });
            continue;
        }

        // Layer 1b: Canonical Accept/Fix disposition template with zero free-form clauses -> park deterministically!
        if (isCanonicalDispositionTemplate(trimmedPrompt)) {
            parked.push({ ...question, findingRefs: refs });
            continue;
        }

        // Free-form English prose -> fail closed in Layer 1; eligible for optional Layer-2 classifier.
        const summaries = resolutions.flatMap((res) => res.findings).map((f) => ({ id: f.id, title: f.title, trigger: f.trigger }));

        blocking.push(question);
        deferredToClassifier.push({ question, refs, summaries });
    }

    return { parked, blocking, deferredToClassifier };
}

/**
 * Layer-1 synchronous deterministic rare-Critical question router (AU-10).
 * Parks ONLY origin-verified rare Critical questions that use either:
 *   1. structured `kind: "rare-critical-disposition"` with empty prompt (runner synthesizes the prompt), or
 *   2. a strict canonical Accept/Fix template with zero free-form clauses.
 * All `kind: "blocking"`, mixed/ambiguous/wrong-origin, and unstructured free-form prose questions fail closed to `blocking`.
 */
export function partitionRareCriticalQuestions(
    questions: Question[],
    run: PunchListRun,
    currentResult: TaskResult,
    currentTaskId?: string,
    originContext?: { runId?: string; occurrence?: number; attempt?: number },
): { parked: Question[]; blocking: Question[] } {
    const { parked, blocking } = analyzeRareCriticalQuestions(questions, run, currentResult, currentTaskId, originContext);

    return { parked, blocking };
}

/**
 * Full two-layer rare-Critical question router used by `drive()` (AU-10):
 * runs Layer-1 deterministic routing first, and only invokes an optional Layer-2
 * `QuestionClassifier` (such as TypeSafe AI Jev) for legacy unstructured free-form
 * questions whose finding references and binary options are already origin-verified.
 * When no classifier is configured (offline/CI), free-form questions fail closed to `blocking`.
 */
export async function partitionRareCriticalQuestionsWithClassifier(
    questions: Question[],
    run: PunchListRun,
    currentResult: TaskResult,
    currentTaskId?: string,
    originContext?: { runId?: string; occurrence?: number; attempt?: number },
    classifier?: QuestionClassifier,
): Promise<{ parked: Question[]; blocking: Question[] }> {
    const analysis = analyzeRareCriticalQuestions(questions, run, currentResult, currentTaskId, originContext);

    if (classifier === undefined || analysis.deferredToClassifier.length === 0) {
        return { parked: analysis.parked, blocking: analysis.blocking };
    }

    const parked = [...analysis.parked];
    const promoted = new Set<Question>();

    for (const candidate of analysis.deferredToClassifier) {
        let decision: 'park' | 'block' = 'block';

        try {
            const verdict = await classifier.classifyRareCriticalQuestion({
                question: candidate.question.question,
                options: candidate.question.options,
                findingRefs: candidate.refs,
                findingSummaries: candidate.summaries,
            });

            if (verdict?.decision === 'park') decision = 'park';
        } catch {
            // Fail closed on any classifier exception or rejected promise (AU-10).
            decision = 'block';
        }

        if (decision === 'park') {
            promoted.add(candidate.question);
            parked.push({ ...candidate.question, findingRefs: candidate.refs });
        }
    }

    const blocking = analysis.blocking.filter((q) => !promoted.has(q));

    return { parked, blocking };
}

/**
 * Merges the branch of a held (or stopped with --skip-rest) punch list into its base through the
 * single pretested two-parent publisher, enforcing candidate-bound grouped Accept/Fix dispositions
 * for every unresolved Critical finding. Retires the legacy post-mutation merge/gate body (R1).
 */
export async function mergeHeldBranch(
    state: RunState,
    context: RunContext,
    deleteBranch: boolean,
    skipRest = false,
    options: { reply?: GroupReply | null; actor?: string } = {},
): Promise<string | null> {
    const outcome = await mergeHeldBranchDetailed(state, context, deleteBranch, skipRest, options);

    return outcome.outcome === 'published' || outcome.outcome === 'external' || outcome.outcome === 'repair-requested'
        ? null
        : outcome.message ?? 'could not publish branch';
}

/**
 * Detailed variant returning full PublicationResult (including conflict flag and durable
 * GroupReplyReceipt) for CLI `--dispositions` and watch `/api/continue`.
 */
export async function mergeHeldBranchDetailed(
    state: RunState,
    context: RunContext,
    deleteBranch: boolean,
    skipRest = false,
    options: { reply?: GroupReply | null; actor?: string } = {},
): Promise<PublicationResult> {
    const ownedLease = context.lease !== undefined && context.lease.active ? null : requireRepositoryLease(context.root);
    const activeContext: RunContext = ownedLease === null ? context : { ...context, lease: ownedLease };

    try {
        // Reconcile any interrupted publication BEFORE selecting a held or running occurrence (AU-15).
        const recovery = await reconcile(activeContext.lease!, activeContext, state, activeContext.publicationHooks);

        if (recovery.recoveryHold !== null) {
            return { outcome: 'recovery', publication: null, conflict: true, message: recovery.recoveryHold };
        }

        // AU-2, AU-23, AU-45: When a typed GroupReply is supplied, validate shape, check durable requestId
        // receipts across ALL occurrences (including already-merged ones), and resolve the EXACT target
        // run/occurrence/group/revision BEFORE entering publication (never falling through to another held list!).
        let occurrence = -1;
        let validatedReply: GroupReply | null = null;

        if (options.reply !== undefined && options.reply !== null) {
            const shape = validateGroupReplyShape(options.reply);

            if (!shape.ok) {
                return { outcome: 'rejected', publication: null, conflict: false, message: shape.message };
            }

            validatedReply = shape.reply;
            const digest = canonicalReplyDigest(validatedReply);

            // Durable requestId replay across ALL occurrences (AU-23, AU-50):
            // Acknowledge `published` or `repair-requested` ONLY when the durable Git receipt /
            // repair job actually exists; otherwise resume the interrupted transition via `publish()`!
            let resumedOccurrence = -1;

            for (let idx = 0; idx < state.punchLists.length; idx += 1) {
                const entry = state.punchLists[idx]!;
                const recorded = entry.publication?.replies?.[validatedReply.requestId];

                if (recorded !== undefined) {
                    if (recorded.replyDigest !== digest) {
                        return {
                            outcome: 'rejected',
                            publication: entry.publication ?? null,
                            conflict: true,
                            message: `requestId "${validatedReply.requestId}" was already used for a different disposition submission`,
                        };
                    }

                    if (recorded.outcome === 'repair') {
                        const jobId = entry.publication?.repairJob?.id;
                        const repairDurable = entry.publication?.phase === 'repair'
                            && jobId !== undefined
                            && entry.tasks.some((task) => task.repairJobId === jobId);

                        if (repairDurable) {
                            return {
                                outcome: 'repair-requested',
                                publication: entry.publication ?? null,
                                message: null,
                                replyReceipt: recorded,
                            };
                        }

                        resumedOccurrence = idx;
                        break;
                    }

                    const pub = entry.publication ?? null;
                    const installedDurable = entry.status === 'merged'
                        && pub !== null
                        && (
                            (pub.phase === 'published' && pub.C !== null && activeContext.git.resolveExactRef(receiptRefFor(pub.id)) === pub.C)
                            || pub.phase === 'no-change'
                            || (pub.phase === 'external' && entry.externalIntegration != null)
                        );

                    if (installedDurable) {
                        return {
                            outcome: pub.phase === 'external' ? 'external' : 'published',
                            publication: pub,
                            message: null,
                            replyReceipt: recorded,
                        };
                    }

                    resumedOccurrence = idx;
                    break;
                }
            }

            if (resumedOccurrence !== -1) {
                occurrence = resumedOccurrence;
            } else {
                if (validatedReply.run !== state.runId) {
                    return {
                        outcome: 'rejected',
                        publication: null,
                        conflict: true,
                        message: `disposition targets run ${validatedReply.run}, but the active run is ${state.runId}`,
                    };
                }

                occurrence = state.punchLists.findIndex((entry, idx) => (entry.occurrence ?? idx) === validatedReply!.occurrence);

                if (occurrence === -1) {
                    return {
                        outcome: 'rejected',
                        publication: null,
                        conflict: true,
                        message: `occurrence ${validatedReply.occurrence} does not exist in run ${state.runId}`,
                    };
                }

                const target = state.punchLists[occurrence]!;

                if (target.publication?.phase === 'repair' && target.publication.repairJob?.status === 'pending') {
                    return {
                        outcome: 'rejected',
                        publication: target.publication,
                        conflict: true,
                        message: `occurrence ${validatedReply.occurrence} is in exclusive repair phase for job ${target.publication.repairJob.id}; complete repair before submitting a new decision`,
                    };
                }

                if (target.status !== 'held' || target.pendingCritical == null) {
                    return {
                        outcome: 'rejected',
                        publication: target.publication ?? null,
                        conflict: true,
                        message: `occurrence ${validatedReply.occurrence} (${target.id}) has no pending Critical decision group; stale disposition refused`,
                    };
                }
            }
        } else {
            occurrence = skipRest
                ? (() => {
                    const runningIdx = state.punchLists.findIndex((entry) => entry.status === 'running');

                    if (runningIdx !== -1) return runningIdx;

                    return state.punchLists.findIndex((entry) => entry.status === 'held' && entry.pendingCritical != null && (entry.publication?.skip?.length ?? 0) > 0);
                })()
                : state.punchLists.findIndex((entry) => entry.status === 'held');
        }

        if (occurrence === -1) {
            return {
                outcome: 'rejected',
                publication: null,
                conflict: true,
                message: skipRest
                    ? 'The stopped run has no punch list in progress to merge.'
                    : 'Only a held run has a branch to merge.',
            };
        }

        const run = state.punchLists[occurrence]!;

        run.occurrence ??= occurrence;

        let punchList: PunchList;

        try {
            punchList = loadPunchList(run);
        } catch (error) {
            return { outcome: 'rejected', publication: null, message: (error as Error).message };
        }

        const unresolvedCritical = unresolvedCriticalSubjects(state, occurrence, punchList, run);
        const missingProof = missingCriticalProofReason(punchList, run);
        const result = await publish(activeContext.lease!, activeContext, {
            state,
            run,
            occurrence,
            punchList,
            by: 'operator',
            deleteTopic: deleteBranch,
            skipRest,
            unresolvedCritical,
            missingCriticalProof: missingProof,
            reply: validatedReply,
            actor: options.actor,
        }, activeContext.publicationHooks);

        if (result.outcome === 'gate-failed') {
            halt(state, activeContext, 'blocked', result.message ?? `the done gate failed on candidate for ${run.branch}`);
        }

        if (result.outcome === 'held-decision' && options.reply == null) {
            return { ...result, conflict: true };
        }

        return result;
    } finally {
        ownedLease?.release();
    }
}

async function runGate(where: string, context: RunContext): Promise<string[]> {
    const failures: string[] = [];

    for (const command of context.config.gate) {
        context.print(`  · gate on ${where}: ${command}`);
        context.store.event({ type: 'gate.started', where, command });
        const outcome = await runShell(command, context.root, context.config.caps);
        context.store.event({ type: 'gate.ended', where, command, exitCode: outcome.exitCode });

        if (outcome.exitCode !== 0) {
            failures.push(`\`${command}\` exited ${outcome.exitCode}:\n${tail(outcome.output)}`);
        }
    }

    return failures;
}

/** Applies the punch list's after setting once its tasks are done through the single pretested publisher. */
async function finishPunchList(state: RunState, run: PunchListRun, punchList: PunchList, context: RunContext): Promise<boolean> {
    const { git, store } = context;

    // A read-only punch list ran on its base and changed nothing, so there is no gate to run and nothing to merge.
    if (changesNothing(punchList) && run.branch === run.base) {
        const readOnlyProofHold = missingCriticalProofReason(punchList, run);

        if (readOnlyProofHold !== null) {
            run.status = 'held';

            return halt(state, context, 'held', readOnlyProofHold);
        }

        run.status = 'done';
        store.save(state);
        store.event({ type: 'punchList.done', punchList: run.id, on: run.base });
        context.print(`  ✓ ${run.id} is done; it changed nothing, so there is nothing to merge`);

        return true;
    }

    if (git.resolve(run.branch) !== run.tasks.at(-1)?.endCommit) {
        const failures = await runGate(run.branch, context);

        if (failures.length > 0) {
            return halt(state, context, 'blocked', `the done gate fails on ${run.branch}:\n${failures.join('\n')}`);
        }
    }

    const occurrence = run.occurrence ?? state.punchLists.indexOf(run);
    const unresolvedCritical = unresolvedCriticalSubjects(state, occurrence, punchList, run);
    const missingProof = missingCriticalProofReason(punchList, run);

    // Hotfixes / main targets always hold without attempting publication onto main.
    if (run.base === 'main') {
        run.status = 'held';

        return halt(state, context, 'held', `${run.branch} is done and held for your review. LAD never publishes directly into main; merge it manually.`);
    }

    // If after:hold AND no open Criticals or missing Critical proof exist, hold immediately without constructing a merge candidate yet.
    if (run.after === 'hold' && unresolvedCritical.length === 0 && missingProof === null) {
        run.status = 'held';

        return halt(state, context, 'held', `${run.branch} is done and held for your review. Merge it into ${run.base} with the page's Merge button or lad resume --merge, or merge it yourself, then run lad resume.`);
    }

    const result = await publish(context.lease!, context, {
        state,
        run,
        occurrence,
        punchList,
        by: 'runner',
        deleteTopic: false,
        skipRest: false,
        unresolvedCritical,
        missingCriticalProof: missingProof,
    }, context.publicationHooks);

    if (result.outcome === 'published' || result.outcome === 'external') {
        if (run.after === 'pause') {
            run.pausePending = true;

            return halt(state, context, 'paused', `paused after ${run.id}. Commit any manual changes on ${run.base}, then run lad resume.`);
        }

        return true;
    }

    if (result.outcome === 'conflict') {
        return halt(state, context, 'paused', result.message ?? `merging ${run.branch} into ${run.base} conflicted`);
    }

    if (result.outcome === 'gate-failed') {
        return halt(state, context, 'blocked', result.message ?? `the done gate fails on candidate for ${run.branch}`);
    }

    return halt(state, context, 'held', result.message ?? `${run.branch} is held for your decision`);
}
