import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { abandonableBranches, abandonRun, dirtyPathsText, planRun, submit, turnProblems } from './commands.ts';
import { loadRepositoryConfig } from './config.ts';
import { systemdScopesWork } from './exec.ts';
import { readDigestMatchedPunchList } from './extend.ts';
import { Git } from './git.ts';
import type { GroupReply, GroupReplyReceipt } from './kernel.ts';
import { notesByHandle, planFromNotes, readLedger, recordDecision, recordReviewing, reviewFromNotes, reviewSettings, runStates } from './ledger.ts';
import { acquireRepositoryLease } from './ownership.ts';
import { branchName, changesNothing, effectiveAfter, isRunnable, validatePunchListText } from './punch-list.ts';
import type { After, PunchList } from './punch-list.ts';
import { allProfiles, findProfile, runtimeAbilities, subagentProfileIds, unrunnableReason } from './profiles.ts';
import type { SettingsLayer } from './profiles.ts';
import { mergeHeldBranchDetailed, settingsOf } from './run.ts';
import { isTerminalRunStatus, repositoryStateDirectory, RunStore } from './state.ts';
import { discardStart, planStart, startView, writeStart } from './start.ts';
import type { PlannedTask, StartInput } from './start.ts';
import type { InboxRequest, RunState } from './state.ts';

const pagePath = fileURLToPath(new URL('../web/watch.html', import.meta.url));
const fontsPath = fileURLToPath(new URL('../web/fonts/', import.meta.url));
const threePath = fileURLToPath(new URL('../../node_modules/three/build/', import.meta.url));
const cliPath = fileURLToPath(new URL('./cli.ts', import.meta.url));

/** How often the server looks for new events in a run's file, in milliseconds. */
const followIntervalMs = 700;

/** How long a detached continuation handoff (answer/resume/merge/repair) stays shown before expiring if the child never updates state. */
const handoffTimeoutMs = 30_000;

/** Transient in-flight intervention tracked by lad watch so the UI stays explicit between click, process startup, and durable state transitions. */
export interface ActiveIntervention {
    kind: 'dispositions' | 'merge' | 'answer' | 'resume' | 'repair';
    at: string;
    branch: string | null;
    base: string | null;
    detail: string | null;
    baselineStatus: RunState['status'];
    baselineRevision: number;
    inProcess: boolean;
    pid: number | null;
}

const activeInterventions = new Map<string, ActiveIntervention>();

function setActiveIntervention(repository: string, intervention: ActiveIntervention): void {
    activeInterventions.set(resolve(repository), intervention);
}

function clearActiveIntervention(repository: string, matchAt?: string): void {
    const key = resolve(repository);
    const current = activeInterventions.get(key);

    if (current === undefined) return;
    if (matchAt !== undefined && current.at !== matchAt) return;
    activeInterventions.delete(key);
}

function readActiveIntervention(
    repository: string,
    state: RunState,
    driven: boolean,
    hasActivePublication: boolean,
    exists: (pid: number) => boolean = processExists,
    now = Date.now(),
): { kind: ActiveIntervention['kind']; at: string; branch: string | null; base: string | null; detail: string | null } | null {
    const key = resolve(repository);
    const entry = activeInterventions.get(key);

    if (entry === undefined) return null;

    if (!entry.inProcess) {
        const elapsed = now - Date.parse(entry.at);
        const stateAdvanced = state.status !== entry.baselineStatus || (state.revision ?? 0) !== entry.baselineRevision;
        const takenOver = driven && (state.status === 'running' || hasActivePublication);
        const exitedWithoutProgress = entry.pid !== null && elapsed > 4_000 && !exists(entry.pid);

        if (stateAdvanced || takenOver || exitedWithoutProgress || elapsed > handoffTimeoutMs) {
            activeInterventions.delete(key);

            return null;
        }
    }

    return { kind: entry.kind, at: entry.at, branch: entry.branch, base: entry.base, detail: entry.detail };
}

function publicationView(publication: RunState['punchLists'][number]['publication']): Record<string, unknown> | null {
    if (publication === undefined || publication === null) return null;

    return {
        id: publication.id,
        phase: publication.phase,
        revision: publication.revision,
        C: publication.C,
        B: publication.B,
        H: publication.H,
        baseRef: publication.baseRef,
        topicRef: publication.topicRef,
        by: publication.by ?? null,
        reason: publication.reason ?? null,
        repairJob: publication.repairJob === undefined || publication.repairJob === null ? null : {
            id: publication.repairJob.id,
            status: publication.repairJob.status,
            taskId: publication.repairJob.taskId,
            verifyTaskId: publication.repairJob.verifyTaskId,
            findingIds: publication.repairJob.subjects.map((subject) => subject.findingId),
        },
    };
}

function pendingStopRequest(store: RunStore, state: RunState): boolean {
    if (state.status !== 'running') return false;

    try {
        return store.inbox().slice(state.inboxDone ?? 0).some((item) => item.kind === 'stop');
    } catch {
        return false;
    }
}

/** Everything the page shows that is not an event: the run's state, what each task is, and the choices for each setting. */
export function runView(repository: string): Record<string, unknown> {
    const store = RunStore.latest(repository);
    const choices = {
        profiles: allProfiles().map((profile) => ({
            id: profile.id,
            model: profile.model,
            vendor: profile.vendor,
            runtime: profile.runtime,
            effort: profile.effort,
            efforts: profile.efforts,
            cannotRun: unrunnableReason(profile),
            subagentProfiles: runtimeAbilities[profile.runtime].subagentModel ? subagentProfileIds(profile) : [],
            subagentEffort: runtimeAbilities[profile.runtime].subagentEffort,
            liveMessages: runtimeAbilities[profile.runtime].liveMessages,
        })),
    };

    const start = startStatus(repository);
    // What stops a new run now, for the page's start buttons. The check of systemd is left to the start itself: it starts a process.
    const blocker = runBlocker(repository, false);

    if (store === null) {
        return { repository, run: null, start, blocker, ...choices };
    }

    const state = store.load();
    const driven = store.isDriven(repository);
    const activePubPhases = new Set(['building', 'testing', 'authorized', 'installing', 'repair']);
    const hasActivePublication = state.punchLists.some((entry) => entry.publication != null && activePubPhases.has(entry.publication.phase));
    const intervention = readActiveIntervention(repository, state, driven, hasActivePublication);

    return {
        repository,
        ...choices,
        start,
        blocker,
        run: {
            id: state.runId,
            revision: state.revision ?? 0,
            createdAt: state.createdAt,
            status: state.status,
            reason: state.reason,
            // A run that says it is running with no process to drive it has crashed or was killed; lad resume continues it.
            driven,
            stopPending: pendingStopRequest(store, state),
            intervention,
            abandonableBranches: isTerminalRunStatus(state.status) ? [] : abandonableBranches(repository, state),
            directory: store.directory,
            gate: gateOf(repository),
            punchLists: state.punchLists.map((run, occurrence) => {
                const tasks = taskFacts(run, store.directory);

                return {
                    id: run.id,
                    occurrence: run.occurrence ?? occurrence,
                    file: run.file,
                    branch: run.branch,
                    base: run.base,
                    after: run.after,
                    status: run.status,
                    pendingCritical: run.pendingCritical ?? null,
                    publication: publicationView(run.publication),
                    abandoned: run.abandoned ?? null,
                    tasks: run.tasks.map((task) => ({
                        ...task,
                        occurrence: run.occurrence ?? occurrence,
                        punchListId: run.id,
                        ...settingsOf(task),
                        ...(tasks.get(task.id) ?? { title: task.id, mode: '', goal: '' }),
                        // The first prompt and the messages are long, and the page doesn't show them.
                        nextMessage: task.nextMessage === null ? null : task.nextMessage.slice(0, 400),
                        commits: commitsOf(repository, task.startCommit, task.endCommit ?? (task.status === 'pending' ? null : run.branch)),
                    })),
                };
            }),
        },
    };
}

function gateOf(repository: string): string[] {
    try {
        return loadRepositoryConfig(repository).gate;
    } catch {
        return [];
    }
}

/** Each task's title, mode, and goal from the digest-matched occurrence punch list copy (AU-48). */
function taskFacts(run: RunState['punchLists'][number], storeDirectory: string): Map<string, { title: string; mode: string; goal: string }> {
    const punchList = readDigestMatchedPunchList(run, storeDirectory);

    if (punchList === null) return new Map();

    return new Map(punchList.tasks.map((task) => [task.id, { title: task.title ?? task.id, mode: task.mode ?? '', goal: task.goal ?? punchList.goal ?? '' }]));
}

/** The commits a task made, oldest first. */
function commitsOf(repository: string, start: string | null, end: string | null): { sha: string; subject: string }[] {
    if (start === null || end === null) {
        return [];
    }

    const log = spawnSync('git', ['log', '--reverse', '--format=%h%x09%s', `${start}..${end}`], { cwd: repository, encoding: 'utf8' });

    return log.status !== 0
        ? []
        : log.stdout.split('\n').filter((line) => line !== '').map((line) => ({ sha: line.split('\t')[0] ?? '', subject: line.split('\t').slice(1).join('\t') }));
}

/** The complete lines of a file from a byte offset, and the offset after the last complete line. */
export function linesFrom(path: string, offset: number): { lines: string[]; offset: number } {
    if (!existsSync(path)) {
        return { lines: [], offset: 0 };
    }

    const size = statSync(path).size;

    if (size <= offset) {
        return { lines: [], offset: size < offset ? 0 : offset };
    }

    const buffer = Buffer.alloc(size - offset);
    const file = openSync(path, 'r');

    try {
        readSync(file, buffer, 0, buffer.length, offset);
    } finally {
        closeSync(file);
    }

    const end = buffer.lastIndexOf(0x0a);

    return end === -1
        ? { lines: [], offset }
        : { lines: buffer.subarray(0, end).toString('utf8').split('\n').filter((line) => line !== ''), offset: offset + end + 1 };
}

function json(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
}

function readBody(request: IncomingMessage): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
        let text = '';

        request.on('data', (chunk: Buffer) => {
            text += chunk.toString('utf8');
            if (text.length > 100_000) request.destroy();
        });
        request.on('error', () => resolve(null));
        request.on('end', () => {
            try {
                const body = JSON.parse(text) as unknown;

                resolve(body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null);
            } catch {
                resolve(null);
            }
        });
    });
}

/** A request from the page as an inbox request, or a sentence that says what is wrong with it. */
export function inboxRequest(body: Record<string, unknown>): InboxRequest | string {
    if (body['kind'] === 'stop') {
        return { kind: 'stop' };
    }

    if (body['kind'] === 'steer') {
        return typeof body['text'] === 'string' && body['text'].trim() !== ''
            ? { kind: 'steer', text: body['text'].trim(), now: body['now'] === true }
            : 'The message is empty.';
    }

    if (body['kind'] === 'set') {
        const raw = (body['settings'] ?? {}) as Record<string, unknown>;
        const settings: SettingsLayer = {};

        for (const key of ['profile', 'effort'] as const) {
            if (typeof raw[key] === 'string') settings[key] = raw[key];
        }

        for (const key of ['subagentProfile', 'subagentEffort'] as const) {
            if (typeof raw[key] === 'string' || raw[key] === null) settings[key] = raw[key];
        }

        return Object.keys(settings).length === 0
            ? 'No setting was chosen.'
            : { kind: 'set', task: typeof body['task'] === 'string' ? body['task'] : null, settings };
    }

    return 'The request has no known kind.';
}

/**
 * Starts lad answer or lad resume as its own process, so the run continues when this server stops.
 * Its output goes to console.log in the run's directory.
 *
 * The process gets its own systemd user scope. A process that only detaches stays in this server's control
 * group, and when this server runs as a systemd service, stopping the service stops every process in that group,
 * the run included. continueRun has checked that systemd scopes work here (turnProblems) before it calls this.
 */
function startRunner(store: RunStore | string, repository: string, args: string[]): number | null {
    const log = openSync(join(typeof store === 'string' ? store : store.directory, 'console.log'), 'a');
    const command = [process.execPath, '--disable-warning=ExperimentalWarning', cliPath, ...args, '--repo', repository];
    const child = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', ...command], { detached: true, stdio: ['ignore', log, log] });

    child.unref();
    closeSync(log);

    return child.pid ?? null;
}

/** Starts lad with these arguments, with its output in console.log of the directory. Returns the process ID when it knows it. */
export type Starter = (directory: string, args: string[]) => number | null | void;

/** Why lad run would refuse these punch lists now, one line each, or none. The page asks before it starts a run. */
export type StartCheck = (files: string[], after?: After) => string[];

/**
 * A start of a new run from the page. The page keeps the last one, so that it can show a start that is in progress
 * and a start that failed: the runner's process ended and no new run exists.
 */
interface StartRecord {
    at: string;
    /** What starts, in words for a sentence, such as "the review of 26 notes". */
    what: string;
    /** The punch list's ID. */
    plan: string;
    pid: number | null;
    /** The file that gets the runner's output, and its size before the start. */
    log: string;
    offset: number;
    /** The latest run before the start, or null when the repository had none. A newer run means that the start worked. */
    before: string | null;
}

export interface StartStatus {
    status: 'starting' | 'failed';
    what: string;
    plan: string;
    at: string;
    /** For a failed start: what the runner wrote, or how to find the cause. */
    lines: string[];
}

/** How long a runner's process can exist with no run before the page says that the start failed, in milliseconds. */
const startingLimitMs = 5 * 60 * 1000;

function startRecordPath(repository: string): string {
    return join(repositoryStateDirectory(repository), 'starts', 'last.json');
}

/** The latest run's ID, from its directory's name, so that a check that repeats often reads no run state. */
function latestRunId(repository: string): string | null {
    const store = RunStore.latest(repository);

    return store === null ? null : basename(store.directory);
}

function processExists(pid: number): boolean {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
}

/** Starts a new run and records the start, so that the page can show how it went. */
function launch(repository: string, start: Starter, directory: string, args: string[], what: string, plan: string): void {
    const log = join(directory, 'console.log');
    const record: StartRecord = { at: new Date().toISOString(), what, plan, pid: null, log, offset: existsSync(log) ? statSync(log).size : 0, before: latestRunId(repository) };

    record.pid = start(directory, args) ?? null;
    mkdirSync(dirname(startRecordPath(repository)), { recursive: true });
    writeFileSync(startRecordPath(repository), `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * How the last start from the page stands, or null when it needs no words: no start was made, or its run exists,
 * and the page shows that run.
 *
 * @param exists Whether a process with this ID exists.
 */
export function startStatus(repository: string, exists: (pid: number) => boolean = processExists, now = Date.now()): StartStatus | null {
    const path = startRecordPath(repository);

    if (!existsSync(path)) return null;

    let record: StartRecord;

    try {
        record = JSON.parse(readFileSync(path, 'utf8')) as StartRecord;
    } catch {
        return null;
    }

    // The run exists, so the record has done its work. Without it, the next call reads nothing.
    if (latestRunId(repository) !== record.before) {
        rmSync(path, { force: true });

        return null;
    }

    const facts = { what: record.what, plan: record.plan, at: record.at };

    if (record.pid !== null && exists(record.pid) && now - Date.parse(record.at) < startingLimitMs) return { status: 'starting', ...facts, lines: [] };

    const lines = existsSync(record.log) ? linesFrom(record.log, record.offset).lines.map((line) => line.trimEnd()).filter((line) => line !== '').slice(-20) : [];

    return { status: 'failed', ...facts, lines: lines.length > 0 ? lines : [`The runner's process ended and wrote nothing to ${record.log}.`] };
}

export interface ContinueOutcome {
    status: number;
    ok: boolean;
    lines: string[];
    receipt?: GroupReplyReceipt;
    /** True when a valid decision triggered a fresh verified candidate that needs one final click to confirm. */
    reconfirm?: boolean;
    /** Fresh verified candidate commit when `reconfirm` is true. */
    candidate?: string;
}

/**
 * Validates and durably applies a typed GroupReply under the repository lease before returning.
 * Identical submissions replay their recorded receipt (HTTP 200); stale revisions, mismatched
 * groups, or conflicting requestIds return HTTP 409; a bare Merge click while a Critical decision
 * is pending also returns HTTP 409.
 */
export async function submitGroupDisposition(
    repository: string,
    reply: GroupReply,
    options: { deleteBranch?: boolean; actor?: string; startContinuation?: Starter } = {},
): Promise<ContinueOutcome> {
    const lease = acquireRepositoryLease(repository);

    if (lease === null) {
        return { status: 409, ok: false, lines: ['Another LAD process holds the repository lease now; retry once it finishes.'] };
    }

    const startedAt = new Date().toISOString();
    let handoffSet = false;

    try {
        const store = RunStore.latest(repository);
        const state = store?.load();

        if (store === null || state === undefined) {
            return { status: 409, ok: false, lines: ['This repository has no run.'] };
        }

        const occurrence = typeof reply?.occurrence === 'number' ? reply.occurrence : -1;
        const beforeEntry = occurrence >= 0 ? state.punchLists[occurrence] : undefined;
        const beforePending = beforeEntry?.pendingCritical ?? null;
        const hasFix = Array.isArray(reply?.decisions) && reply.decisions.some((decision) => decision?.choice === 'Fix');

        setActiveIntervention(repository, {
            kind: 'dispositions',
            at: startedAt,
            branch: beforeEntry?.branch ?? null,
            base: beforeEntry?.base ?? null,
            detail: hasFix ? 'Recording your Fix decisions and preparing bounded repair…' : 'Applying your decisions and preparing publication…',
            baselineStatus: state.status,
            baselineRevision: state.revision ?? 0,
            inProcess: true,
            pid: null,
        });

        const config = loadRepositoryConfig(repository);
        const lines: string[] = [];
        const result = await mergeHeldBranchDetailed(
            state,
            { root: repository, config, store, git: new Git(repository), print: (line) => lines.push(line.trim()), interrupted: false, lease },
            options.deleteBranch === true,
            false,
            { reply, actor: options.actor ?? 'watch-operator' },
        );

        if (result.outcome === 'published' || result.outcome === 'external') {
            // Persist queue continuation handoff / completion durably BEFORE spawning continuation (AU-23).
            const allFinished = state.punchLists.every((entry) => entry.status === 'merged' || entry.status === 'done');
            const hasMoreWork = !allFinished && state.status !== 'paused' && state.punchLists.some((entry) => entry.status === 'pending' || entry.status === 'running');

            if (allFinished) {
                state.status = 'done';
                state.reason = null;
                state.continuationPending = false;
                store.save(state);
                store.event({ eventId: `run:${state.runId}:done`, type: 'run.done' });
            } else if (hasMoreWork) {
                state.continuationPending = true;
                if (state.status === 'held') {
                    state.status = 'stopped';
                    state.reason = 'publication succeeded; continuing remaining queued work';
                }
                store.save(state);
            }

            if (hasMoreWork && options.startContinuation !== undefined) {
                const pid = options.startContinuation(store.directory, ['resume']) ?? null;

                setActiveIntervention(repository, {
                    kind: 'resume',
                    at: new Date().toISOString(),
                    branch: beforeEntry?.branch ?? null,
                    base: beforeEntry?.base ?? null,
                    detail: 'Merged; starting the runner for the remaining queued work…',
                    baselineStatus: state.status,
                    baselineRevision: state.revision ?? 0,
                    inProcess: false,
                    pid,
                });
                handoffSet = true;
            }

            return {
                status: 200,
                ok: true,
                lines: lines.length > 0 ? lines : ['Accepted and published the candidate commit.'],
                ...(result.replyReceipt === undefined ? {} : { receipt: result.replyReceipt }),
            };
        }

        if (result.outcome === 'repair-requested') {
            state.continuationPending = true;
            store.save(state);

            if (options.startContinuation !== undefined) {
                const pid = options.startContinuation(store.directory, ['resume']) ?? null;

                setActiveIntervention(repository, {
                    kind: 'repair',
                    at: new Date().toISOString(),
                    branch: beforeEntry?.branch ?? null,
                    base: beforeEntry?.base ?? null,
                    detail: 'Bounded repair queued; starting the repair agent…',
                    baselineStatus: state.status,
                    baselineRevision: state.revision ?? 0,
                    inProcess: false,
                    pid,
                });
                handoffSet = true;
            }

            return {
                status: 200,
                ok: true,
                lines: [result.message ?? 'Queued bounded repair for the selected Fix findings.'],
                ...(result.replyReceipt === undefined ? {} : { receipt: result.replyReceipt }),
            };
        }

        const afterPending = occurrence >= 0 ? state.punchLists[occurrence]?.pendingCritical ?? null : null;

        if (
            result.conflict === true
            && beforePending !== null
            && afterPending !== null
            && typeof reply?.group === 'string'
            && reply.group === beforePending.group
            && afterPending.group !== beforePending.group
        ) {
            return {
                status: 409,
                ok: false,
                reconfirm: true,
                candidate: afterPending.C,
                lines: [
                    `Built and verified fresh candidate ${afterPending.C.slice(0, 8)} (inputs or environment changed since ${beforePending.C.slice(0, 8)}).`,
                    `All pre-merge checks passed on ${afterPending.C.slice(0, 8)}. Confirm your decisions below to merge immediately using this verified gate result.`,
                ],
            };
        }

        return {
            status: result.conflict === true ? 409 : 400,
            ok: false,
            lines: [result.message ?? 'The disposition could not be applied.'],
        };
    } finally {
        if (!handoffSet) clearActiveIntervention(repository, startedAt);
        lease.release();
    }
}

/** Continues a run that waits or has stopped, with an answer, grouped Critical disposition, or note. */
async function continueRun(repository: string, body: Record<string, unknown>): Promise<ContinueOutcome> {
    const store = RunStore.latest(repository);
    const state: RunState | undefined = store?.load();
    const text = typeof body['text'] === 'string' ? body['text'].trim() : '';

    if (store === null || state === undefined) return { status: 409, ok: false, lines: ['This repository has no run.'] };
    if (store.isDriven(repository)) return { status: 409, ok: false, lines: ['A process drives the run now.'] };

    if (body['dispositions'] !== undefined && body['dispositions'] !== null && typeof body['dispositions'] === 'object') {
        return submitGroupDisposition(repository, body['dispositions'] as GroupReply, {
            deleteBranch: body['deleteBranch'] === true,
            actor: 'watch-operator',
            startContinuation: (dir, args) => startRunner(dir, repository, args),
        });
    }

    // The process that continues the run gets this server's environment, so a problem here is a problem there.
    const problems = isTerminalRunStatus(state.status) ? [] : turnProblems(state);

    if (problems.length > 0) return { status: 409, ok: false, lines: [`lad watch can't continue the run from its environment, and it changed nothing: ${problems.join('; ')}. Continue the run from a terminal, or start lad watch from one.`] };

    if (state.status === 'needs_input') {
        if (text === '') return { status: 409, ok: false, lines: ['The answer is empty.'] };
        const pid = startRunner(store, repository, ['answer', text]);

        setActiveIntervention(repository, {
            kind: 'answer',
            at: new Date().toISOString(),
            branch: null,
            base: null,
            detail: 'Starting the runner with your answer…',
            baselineStatus: state.status,
            baselineRevision: state.revision ?? 0,
            inProcess: false,
            pid,
        });

        return { status: 200, ok: true, lines: ['Your answer was sent; the runner is starting the next turn.'] };
    }

    if (isTerminalRunStatus(state.status)) return { status: 409, ok: false, lines: [state.status === 'done' ? 'The run is done.' : 'The run was abandoned.'] };
    // No process is recorded, but a runner from before the record existed can still be at work. A second runner in the same repository would damage both.
    if (state.status === 'running') return { status: 409, ok: false, lines: ['The run is marked as running. If its process crashed, run lad resume in a terminal.'] };

    if (body['merge'] === true) {
        const held = state.punchLists.find((run) => run.status === 'held');

        if (state.status !== 'held' || held === undefined) return { status: 409, ok: false, lines: ['Only a held run has a branch to merge.'] };
        if (held.base === 'main') return { status: 409, ok: false, lines: ['LAD Stack never publishes directly into refs/heads/main; merge main manually.'] };
        if (held.pendingCritical !== undefined && held.pendingCritical !== null) {
            return { status: 409, ok: false, lines: ['Open Critical findings require an explicit grouped Accept/Fix disposition; a bare Merge cannot clear them.'] };
        }
        if (new Git(repository).dirtyPaths().length > 0) return { status: 409, ok: false, lines: [`The working tree isn't clean, so the runner can't merge ${held.branch}. Keep or discard the changes yourself first.`] };

        const pid = startRunner(store, repository, ['resume', '--merge', ...(body['deleteBranch'] === true ? ['--delete-branch'] : [])]);

        setActiveIntervention(repository, {
            kind: 'merge',
            at: new Date().toISOString(),
            branch: held.branch,
            base: held.base,
            detail: `Starting the runner to merge ${held.branch} into ${held.base}…`,
            baselineStatus: state.status,
            baselineRevision: state.revision ?? 0,
            inProcess: false,
            pid,
        });

        return { status: 200, ok: true, lines: [`Starting merge of ${held.branch} into ${held.base}; the runner will verify the gate and update ${held.base}.`] };
    }

    const pid = startRunner(store, repository, text === '' ? ['resume'] : ['resume', '--message', text]);

    setActiveIntervention(repository, {
        kind: 'resume',
        at: new Date().toISOString(),
        branch: null,
        base: null,
        detail: 'Starting the runner to resume…',
        baselineStatus: state.status,
        baselineRevision: state.revision ?? 0,
        inProcess: false,
        pid,
    });

    return { status: 200, ok: true, lines: ['Starting the runner to continue the run.'] };
}

/** Retires an unfinished, non-running run from the page under the repository lease. */
export function abandonFromWatch(
    repository: string,
    body: Record<string, unknown>,
): {
    status: number;
    ok: boolean;
    lines: string[];
    runId?: string;
    archivedRefs?: { branch: string; ref: string; tipOid: string; unmergedCommits: number }[];
    deletedBranches?: string[];
    keptBranches?: string[];
} {
    const reason = typeof body['reason'] === 'string' ? body['reason'].trim() : '';
    const freeBranches = body['freeBranches'] !== false;
    const runId = typeof body['runId'] === 'string' && body['runId'].trim() !== '' ? body['runId'].trim() : undefined;
    const outcome = abandonRun(repository, {
        ...(reason === '' ? {} : { reason }),
        freeBranches,
        ...(runId === undefined ? {} : { runId }),
        actor: 'watch-operator',
    });

    if (outcome.ok) {
        clearActiveIntervention(repository);
    }

    return {
        status: outcome.ok ? 200 : 409,
        ok: outcome.ok,
        lines: outcome.lines,
        ...(outcome.runId === undefined ? {} : { runId: outcome.runId }),
        ...(outcome.archivedRefs === undefined ? {} : { archivedRefs: outcome.archivedRefs }),
        ...(outcome.deletedBranches === undefined ? {} : { deletedBranches: outcome.deletedBranches }),
        ...(outcome.keptBranches === undefined ? {} : { keptBranches: outcome.keptBranches }),
    };
}

/** One punch list of the repository, as the page lists it. */
export interface PunchListEntry {
    /** The file's path from the repository root. */
    file: string;
    id: string | null;
    title: string;
    kind: string | null;
    tasks: number;
    /** What happens after the run when the page names nothing else. */
    after: string | null;
    /** ready: valid and never run. ran: a run of this repository ran it. invalid: lad run refuses it. */
    status: 'ready' | 'ran' | 'invalid';
    /** The run that ran it last, and how that punch list ended there. */
    run: { id: string; status: string } | null;
    /** Why lad run refuses it. */
    problems: string[];
}

/** Every JSON file under a folder, as paths from the repository root, in name order. */
function jsonFiles(root: string, folder: string): string[] {
    const directory = join(root, folder);

    if (!existsSync(directory)) return [];

    return readdirSync(directory, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map((entry) => relative(root, join(entry.parentPath, entry.name)))
        .sort();
}

/**
 * The repository's punch lists in its punch-list folder, each checked as lad run checks it, and marked with the last
 * run that ran it. A ready punch list is valid and no run of this repository has run it, newest first.
 */
export function punchListsView(repository: string): { directory: string; base: string; entries: PunchListEntry[] } {
    const config = loadRepositoryConfig(repository);
    const git = new Git(repository);
    const ran = new Map<string, { id: string; status: string }>();

    for (const { state } of runStates(repository)) {
        for (const run of state.punchLists) {
            if (run.status === 'abandoned') continue;
            ran.set(run.id, { id: state.runId, status: run.status });
        }
    }

    const entries = jsonFiles(repository, config.punchListDirectory).map((file): PunchListEntry => {
        const report = validatePunchListText(readFileSync(join(repository, file), 'utf8'), { repositoryRoot: repository, defaultProfile: config.defaultProfile, repository: config.settings });
        const list: PunchList | null = report.punchList;
        const problems = report.findings.filter((finding) => finding.severity !== 'warning').map((finding) => `${finding.where}: ${finding.message}`);

        if (list !== null && !changesNothing(list) && git.branchExists(branchName(list)) && !ran.has(list.id)) {
            problems.push(`${branchName(list)} already exists; the punch list's branch must be new`);
        }

        const run = list === null ? null : ran.get(list.id) ?? null;

        return {
            file, id: list?.id ?? null, title: list?.title ?? file, kind: list?.kind ?? null, tasks: list?.tasks.length ?? 0, after: list === null ? null : effectiveAfter(list),
            status: run !== null ? 'ran' : list !== null && isRunnable(report) && problems.length === 0 ? 'ready' : 'invalid', run, problems,
        };
    });

    return { directory: config.punchListDirectory, base: config.base, entries: entries.reverse() };
}

/** Starts a run of one ready punch list from the page, when no other run is in the way. Returns what happened, as lines. */
export function startPunchList(repository: string, body: Record<string, unknown>, start: Starter = (directory, args) => startRunner(directory, repository, args), check: StartCheck = (files, after) => planRun(repository, files, {}, after).problems): { ok: boolean; lines: string[] } {
    const file = typeof body['file'] === 'string' ? body['file'] : '';
    const after = body['after'];
    const entry = punchListsView(repository).entries.find((candidate) => candidate.file === file);
    const path = resolve(repository, file);

    if (entry === undefined || !path.startsWith(`${repository}${sep}`)) return { ok: false, lines: ['Choose a punch list from the list. Reload the page.'] };
    if (entry.status !== 'ready') return { ok: false, lines: [entry.status === 'ran' ? `Run ${entry.run?.id} already ran ${entry.id}.` : `lad run refuses ${file}: ${entry.problems.join('; ')}`] };
    if (after !== 'merge' && after !== 'hold' && after !== 'pause') return { ok: false, lines: ['Choose what happens after the run.'] };

    const blocker = runBlocker(repository);

    if (blocker !== null) return { ok: false, lines: [`The run can't start now, because ${blocker}.`] };

    const problems = check([path], after);
    const id = entry.id ?? file;

    if (problems.length > 0) return { ok: false, lines: [`The run of ${id} can't start, and nothing changed:`, ...problems.map((problem) => `- ${problem}`)] };

    const logs = join(repositoryStateDirectory(repository), 'starts');

    mkdirSync(logs, { recursive: true });
    launch(repository, start, logs, ['run', path, '--after', after], `the run of ${id}`, id);

    return { ok: true, lines: [`The run of ${id} is starting; the page shows it when its first task begins.`] };
}

/** The notes ledger for the page: every note, newest run first, and the profile a planning task uses by default. */
export function ledgerView(repository: string, exists: (pid: number) => boolean = processExists): Record<string, unknown> {
    const state = RunStore.latest(repository)?.load();
    const start = startStatus(repository, exists);

    return {
        notes: readLedger(repository).reverse(),
        defaultProfile: loadRepositoryConfig(repository).defaultProfile,
        // The punch lists that a run works on now, or that start now. A review is in progress only while its punch list is one of them.
        activePlans: [...(state !== undefined && !isTerminalRunStatus(state.status) ? state.punchLists.map((run) => run.id) : []), ...(start?.status === 'starting' ? [start.plan] : [])],
    };
}

/**
 * Acts on the ledger for the page: dismisses or restores notes, or writes a planning punch list from the chosen notes
 * and starts its run when no other run is in the way. Returns what happened, as lines for the page.
 */
export function ledgerAction(repository: string, body: Record<string, unknown>, start: Starter = (directory, args) => startRunner(directory, repository, args), check: StartCheck = (files, after) => planRun(repository, files, {}, after).problems): { ok: boolean; lines: string[] } {
    const handles = Array.isArray(body['handles']) ? body['handles'].filter((handle): handle is string => typeof handle === 'string') : [];
    const action = body['action'];
    const { found, unknown } = notesByHandle(readLedger(repository), handles);
    const at = new Date().toISOString();
    const keys = found.map((note) => note.key);
    const count = `${found.length} ${found.length === 1 ? 'note' : 'notes'}`;

    if (found.length === 0 || unknown.length > 0) return { ok: false, lines: [unknown.length > 0 ? `No note has the handle ${unknown.join(', ')}. Reload the page.` : 'Choose at least one note.'] };

    if (action === 'dismiss') {
        const reason = typeof body['reason'] === 'string' ? body['reason'].trim() : '';

        if (reason === '') return { ok: false, lines: ['Give the reason for the dismissal.'] };
        recordDecision(repository, { at, keys, kind: 'dismissed', reason });

        return { ok: true, lines: [`Dismissed ${count}.`] };
    }

    if (action === 'restore') {
        recordDecision(repository, { at, keys, kind: 'restored' });

        return { ok: true, lines: [`Restored ${count}.`] };
    }

    if (action === 'promote') {
        const waiting = found.filter((note) => note.status !== 'judge' && note.status !== 'limit');

        if (waiting.length > 0) return { ok: false, lines: ['Only a finding to judge or a known limit can be sent to a fix.'] };
        recordDecision(repository, { at, keys, kind: 'promoted' });

        return { ok: true, lines: [`Sent ${count} to the offered notes; a plan from the notes ledger fixes ${found.length === 1 ? 'it' : 'them'}.`] };
    }

    if (action !== 'plan' && action !== 'review') return { ok: false, lines: ['Unknown action.'] };

    const notOffered = found.filter((note) => note.status !== 'offered');
    const text = (key: string): string | undefined => (typeof body[key] === 'string' && body[key] !== '' ? body[key] : undefined);
    const profile = text('profile');

    if (notOffered.length > 0) return { ok: false, lines: [`Only offered notes ${action === 'plan' ? 'go into a punch list' : 'are reviewed'}; ${notOffered.length === 1 ? 'one chosen note is' : `${notOffered.length} chosen notes are`} not offered.`] };
    if (profile !== undefined && findProfile(profile) === undefined) return { ok: false, lines: [`Unknown profile "${profile}".`] };

    const blocker = runBlocker(repository);

    if (action === 'review') {
        const { settings, problems } = reviewSettings(repository, { profile, effort: text('effort'), subagentProfile: text('subagentProfile') ?? null, subagentEffort: text('subagentEffort') ?? null });

        if (problems.length > 0) return { ok: false, lines: problems };
        if (blocker !== null) return { ok: false, lines: [`The review can't start now, because ${blocker}.`] };

        // The punch list is written first, because lad run's checks read it. The notes are marked only when the run can start.
        const now = new Date();
        const made = reviewFromNotes(repository, found, settings, now, false);
        const refused = check([made.file]);

        if (refused.length > 0) {
            rmSync(dirname(made.file), { recursive: true, force: true });

            return { ok: false, lines: ["The review can't start, and nothing changed:", ...refused.map((problem) => `- ${problem}`)] };
        }

        recordReviewing(repository, found, made, now);
        launch(repository, start, dirname(made.file), ['run', made.file], `the review of ${count}`, made.id);

        return { ok: true, lines: [`The review of ${count} is starting on ${settings.profile} at ${settings.effort}; the page shows it when its task begins.`] };
    }

    const made = planFromNotes(repository, found, profile === undefined ? {} : { profile });
    const wrote = `Wrote a punch list for ${count}; its task writes ${made.output}.`;

    if (blocker !== null) return { ok: true, lines: [wrote, `It did not start, because ${blocker}. Then start it with: lad run ${made.file}`] };

    const problems = check([made.file]);

    if (problems.length > 0) return { ok: true, lines: [wrote, 'It did not start:', ...problems.map((problem) => `- ${problem}`), `Then start it with: lad run ${made.file}`] };

    launch(repository, start, dirname(made.file), ['run', made.file], `the plan for ${count}`, made.id);

    return { ok: true, lines: [wrote, 'Its run is starting; the page shows it when the first task begins.'] };
}

/** The operator's request from the page's form, with each value as the type that planStart reads. */
function startInput(body: Record<string, unknown>): StartInput {
    const text = (key: string): string | undefined => (typeof body[key] === 'string' ? body[key] : undefined);
    const texts = (key: string): string[] | undefined => (Array.isArray(body[key]) ? body[key].filter((value): value is string => typeof value === 'string') : undefined);

    return {
        kind: text('kind') ?? '', subject: text('subject'), brief: text('brief'), spec: text('spec'), paths: texts('paths'), lenses: texts('lenses'), domains: texts('domains'),
        output: text('output'), after: text('after'), profile: text('profile'), effort: text('effort'), auditProfile: text('auditProfile'), remediationProfile: text('remediationProfile'),
    };
}

/** What a request to start work gave: the lines for the page, the run it would start, and that run's tasks. */
export interface StartOutcome {
    ok: boolean;
    lines: string[];
    plan: { id: string; title: string; branch: string | null; base: string; output: string | null; after: After | null } | null;
    tasks: PlannedTask[];
}

/**
 * Starts work from the page's form with no punch list written by hand: writes the punch list of the request and starts
 * its run, when no other run is in the way. With preview, it starts nothing and writes nothing: the reply is the run
 * that the request would start, or what the operator must correct. Returns what happened, as lines for the page.
 */
export function startWork(repository: string, body: Record<string, unknown>, start: Starter = (directory, args) => startRunner(directory, repository, args), check: StartCheck = (files, after) => planRun(repository, files, {}, after).problems): StartOutcome {
    const { plan, problems, tasks } = planStart(repository, startInput(body));
    const shown = plan === null ? null : { id: plan.id, title: plan.title, branch: plan.branch, base: plan.base, output: plan.output, after: plan.after };

    if (body['preview'] === true) return { ok: plan !== null, lines: problems, plan: shown, tasks };
    if (plan === null) return { ok: false, lines: problems, plan: null, tasks };

    const blocker = runBlocker(repository);

    if (blocker !== null) return { ok: false, lines: [`The run can't start now, because ${blocker}.`], plan: shown, tasks };

    // The punch list is written first, because lad run's checks read it. A run that can't start leaves nothing behind.
    const file = writeStart(plan);
    const refused = check([file]);

    if (refused.length > 0) {
        discardStart(plan);

        return { ok: false, lines: [`The run of ${plan.id} can't start, and nothing changed:`, ...refused.map((problem) => `- ${problem}`)], plan: shown, tasks };
    }

    launch(repository, start, plan.directory, ['run', file], `the run of ${plan.id}`, plan.id);

    return { ok: true, lines: [`The run of ${plan.id} is starting; the page shows it when its first task begins.`], plan: shown, tasks };
}

/**
 * Why a run from the page can't start now, or null when it can: another run is in the way, systemd can't start it,
 * or the working tree has changes that are not committed, which lad run refuses.
 */
function runBlocker(repository: string, checkSystemd = true): string | null {
    const latest = RunStore.latest(repository);
    const unfinished = RunStore.unfinished(repository);
    const blocking = unfinished[0];

    // A start from the page has a process and no run yet. A second start then would lose against the first one's lease.
    const starting = startStatus(repository);

    if (starting?.status === 'starting') return `${starting.what} is starting`;
    if (latest !== null && latest.isDriven(repository)) return 'a process drives the latest run';
    if (blocking !== undefined) return `the latest run, ${blocking.state.runId}, is ${STATUS_WORDS[blocking.state.status] ?? blocking.state.status}; finish it first${blocking.state.status === 'held' ? ' (merge its branch with the Merge button at the top)' : ''}`;
    if (checkSystemd && !systemdScopesWork()) return "systemd user scopes don't work for this server";

    const git = new Git(repository);
    const dirty = git.isRepository() ? git.dirtyPaths() : [];

    return dirty.length > 0 ? `the working tree has changes that are not committed: ${dirtyPathsText(dirty)}. Commit or discard them first` : null;
}

const STATUS_WORDS: Record<string, string> = { needs_input: 'waiting for your answer', held: 'held for your review', paused: 'paused', stopped: 'stopped', failed: 'failed', blocked: 'blocked', running: 'running', abandoned: 'abandoned' };

/**
 * Serves the page that shows the repository's latest run. The server reads the run's files and sends
 * requests through the run's inbox; it never changes the state of a run that a process drives.
 * It listens on this machine only, and it accepts a change only from its own page.
 */
export function watchServer(repository: string): { handle: (request: IncomingMessage, response: ServerResponse) => void; token: string } {
    const token = randomBytes(24).toString('hex');

    const handle = (request: IncomingMessage, response: ServerResponse): void => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        const host = (request.headers.host ?? '').replace(/:\d+$/, '');

        // A page on another site can make a browser call this server. The host check stops a name that
        // points at this machine, and the token stops a request that the server's own page did not make.
        if (host !== 'localhost' && host !== '127.0.0.1') {
            return json(response, 403, { ok: false, lines: ['Open the page at the address lad watch printed.'] });
        }

        if (request.method === 'GET' && url.pathname === '/') {
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            response.end(readFileSync(pagePath, 'utf8').replace('__LAD_TOKEN__', token));

            return;
        }

        // The page's typefaces. The pattern allows a plain file name only, so a request can't name a file outside the folder.
        const font = /^\/fonts\/([a-z0-9-]+\.woff2)$/.exec(url.pathname);

        if (request.method === 'GET' && font !== null) {
            const file = join(fontsPath, font[1]!);

            if (!existsSync(file)) return json(response, 404, { ok: false, lines: ['Not found.'] });

            response.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'max-age=86400' });
            response.end(readFileSync(file));

            return;
        }

        // Local Three.js ESM modules for the 3D ridgeline activity chart (strictly allowlisted).
        if (request.method === 'GET' && (url.pathname === '/vendor/three.module.js' || url.pathname === '/vendor/three.core.js')) {
            const file = join(threePath, basename(url.pathname));

            if (!existsSync(file)) return json(response, 404, { ok: false, lines: ['Not found.'] });

            response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=86400' });
            response.end(readFileSync(file));

            return;
        }

        if (request.method === 'GET' && url.pathname === '/api/view') {
            try {
                return json(response, 200, runView(repository));
            } catch (error) {
                return json(response, 500, { ok: false, lines: [(error as Error).message] });
            }
        }

        if (request.method === 'GET' && url.pathname === '/api/ledger') {
            try {
                return json(response, 200, ledgerView(repository));
            } catch (error) {
                return json(response, 500, { ok: false, lines: [(error as Error).message] });
            }
        }

        if (request.method === 'GET' && url.pathname === '/api/punchlists') {
            try {
                return json(response, 200, punchListsView(repository));
            } catch (error) {
                return json(response, 500, { ok: false, lines: [(error as Error).message] });
            }
        }

        if (request.method === 'GET' && url.pathname === '/api/start') {
            try {
                return json(response, 200, startView(repository));
            } catch (error) {
                return json(response, 500, { ok: false, lines: [(error as Error).message] });
            }
        }

        if (request.method === 'GET' && url.pathname === '/api/events') {
            return followEvents(repository, request, response);
        }

        if (request.method === 'POST' && ['/api/request', '/api/continue', '/api/abandon', '/api/ledger', '/api/punchlists', '/api/start'].includes(url.pathname)) {
            if (request.headers['x-lad-token'] !== token) {
                return json(response, 403, { ok: false, lines: ['Reload the page; this request did not come from it.'] });
            }

            void readBody(request).then((body) => {
                if (body === null) return json(response, 400, { ok: false, lines: ['The request is not a JSON object.'] });

                try {
                    if (url.pathname === '/api/abandon') {
                        const outcome = abandonFromWatch(repository, body);

                        return json(response, outcome.status, {
                            ok: outcome.ok,
                            lines: outcome.lines,
                            ...(outcome.runId === undefined ? {} : { runId: outcome.runId }),
                            ...(outcome.archivedRefs === undefined ? {} : { archivedRefs: outcome.archivedRefs }),
                            ...(outcome.deletedBranches === undefined ? {} : { deletedBranches: outcome.deletedBranches }),
                            ...(outcome.keptBranches === undefined ? {} : { keptBranches: outcome.keptBranches }),
                        });
                    }

                    if (url.pathname === '/api/ledger') {
                        const outcome = ledgerAction(repository, body);

                        return json(response, outcome.ok ? 200 : 409, outcome);
                    }

                    if (url.pathname === '/api/punchlists') {
                        const outcome = startPunchList(repository, body);

                        return json(response, outcome.ok ? 200 : 409, outcome);
                    }

                    if (url.pathname === '/api/start') {
                        const outcome = startWork(repository, body);

                        // A preview answers what the request would start, so a request with a problem is an answer too.
                        return json(response, outcome.ok || body['preview'] === true ? 200 : 409, outcome);
                    }

                    if (url.pathname === '/api/continue') {
                        void continueRun(repository, body).then((outcome) => {
                            json(response, outcome.status, {
                                ok: outcome.ok,
                                lines: outcome.lines,
                                ...(outcome.receipt === undefined ? {} : { receipt: outcome.receipt }),
                                ...(outcome.reconfirm === true ? { reconfirm: true, candidate: outcome.candidate } : {}),
                            });
                        }, (error: unknown) => {
                            json(response, 500, { ok: false, lines: [(error as Error).message] });
                        });

                        return;
                    }

                    const inbox = inboxRequest(body);

                    if (typeof inbox === 'string') return json(response, 400, { ok: false, lines: [inbox] });

                    const outcome = submit(repository, inbox);

                    return json(response, outcome.exitCode === 0 ? 200 : 409, { ok: outcome.exitCode === 0, lines: outcome.lines });
                } catch (error) {
                    return json(response, 500, { ok: false, lines: [(error as Error).message] });
                }
            });

            return;
        }

        json(response, 404, { ok: false, lines: ['Not found.'] });
    };

    return { handle, token };
}

function fileStamp(path: string): string {
    try {
        const stats = statSync(path);

        return `${stats.mtimeMs}:${stats.size}`;
    } catch {
        return '';
    }
}

/**
 * Sends the run's events as server-sent events: first every event the run has, then each new one.
 * When a newer run starts, the stream sends a "run" event and the page loads again.
 */
function followEvents(repository: string, request: IncomingMessage, response: ServerResponse): void {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });

    const repoKey = resolve(repository);
    let runId: string | null = null;
    let offset = 0;
    let index = 0;
    let startSeen: string | null = null;
    let stateSeen: string | null = null;

    const tick = (): void => {
        const store = RunStore.latest(repository);
        const latest = store === null ? null : store.directory;
        const start = startStatus(repository);
        const startNow = start === null ? '' : `${start.status} ${start.at}`;

        // A start that begins, fails, or becomes a run changes what the page says, so the page reads the view again.
        if (startNow !== startSeen) {
            if (startSeen !== null) response.write('event: start\ndata: {}\n\n');
            startSeen = startNow;
        }

        if (latest !== runId) {
            if (runId !== null || index > 0) response.write('event: run\ndata: {}\n\n');
            runId = latest;
            offset = 0;
            index = 0;
            stateSeen = null;
        }

        if (store === null) {
            return;
        }

        const active = activeInterventions.get(repoKey);
        const stateNow = `${fileStamp(join(store.directory, 'state.json'))}|${fileStamp(join(store.directory, 'inbox.jsonl'))}|${active ? `${active.kind}:${active.at}:${active.inProcess}` : ''}`;

        if (stateNow !== stateSeen) {
            if (stateSeen !== null) response.write('event: state\ndata: {}\n\n');
            stateSeen = stateNow;
        }

        const read = linesFrom(join(store.directory, 'events.jsonl'), offset);

        offset = read.offset;

        for (const line of read.lines) {
            index += 1;
            response.write(`id: ${index}\ndata: ${line}\n\n`);
        }

        // A comment line keeps the connection open through a quiet gate.
        if (read.lines.length === 0) response.write(': waiting\n\n');
    };

    tick();
    const timer = setInterval(tick, followIntervalMs);

    request.on('close', () => clearInterval(timer));
}

/** lad watch: serves the page until Ctrl-C. */
export function watch(repository: string, port: number): Promise<number> {
    const { handle } = watchServer(repository);
    const server = createServer(handle);

    return new Promise((resolve) => {
        server.on('error', (error) => {
            process.stderr.write(`lad watch: ${error.message}. Choose another port with --port.\n`);
            resolve(1);
        });
        server.listen(port, '127.0.0.1', () => {
            process.stdout.write(`Watching ${repository} at http://localhost:${port}\nThe page shows the latest run and follows a new one when it starts. "Start work" on the page starts a run with no punch list. Press Ctrl-C to stop this page; a run is not stopped by it.\n`);
        });
        process.once('SIGINT', () => {
            server.closeAllConnections();
            server.close(() => resolve(0));
        });
    });
}
