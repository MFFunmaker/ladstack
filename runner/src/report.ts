import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Proof } from './checks.ts';
import { readDigestMatchedPunchList } from './extend.ts';
import { findProfile } from './profiles.ts';
import { settledFindings } from './findings.ts';
import type { FormalFindingEnvelope } from './cards.ts';
import type { SettledFinding } from './findings.ts';
import { normalizeCachedOrigin, originChain } from './origins.ts';
import type { FindingOrigin } from './origins.ts';
import { reportsFixedFindings } from './prompt.ts';
import { reviewSteps } from './punch-list.ts';
import type { PunchList } from './punch-list.ts';
import { ledgerNoteKey, noteHandle } from './ledger.ts';
import { foldNotes } from './notes.ts';
import type { Note, NoteLine } from './notes.ts';
import { questionKey } from './result.ts';
import type { AgentDecision, DomainCheck, RequirementReview, ReviewFinding, TaskResult, WalkStep } from './result.ts';
import type { PunchListRun, RunState, TaskStatus } from './state.ts';

export interface TaskScore {
    /** Zero-based occurrence of the punch list in the run queue. */
    occurrence?: number;
    /** 1-based task execution attempt when recorded on TaskRun (AU-38). */
    attempt?: number;
    punchList: string;
    task: string;
    mode: string | null;
    profile: string;
    status: TaskStatus;
    /** Done, with the runner's checks passing on the agent's first result. */
    firstPass: boolean;
    repairRounds: number;
    failureKinds: string[];
    agentQuestions: number;
    runnerQuestions: number;
    turns: number;
    noChange: string | null;
    findings: ReviewFinding[];
    skippedSteps: { step: number; evidence: string }[];
    guidanceRead: string[];
    /** The files in guidanceRead that no read or command of the task's session named. Empty when the events hold no reads or commands. */
    guidanceNotOpened: string[];
    /** What the runner saw when it reran tests on the task's start commit. */
    proofs: Proof[];
    /** The out-of-scope follow-ups the agent put in its result's notes. */
    followUps: string[];
    /** The choices the agent made that nothing settled and that are not routine. */
    decisions: AgentDecision[];
    /** The standards the agent applied and the compliance questions it raised, by domain. */
    domainChecks: DomainCheck[];
    /** The task's notes, from the run's note events: how many were written, by subagents among them, and how each stands. */
    notes: { written: number; bySubagents: number } & Record<Note['status'], number>;
    covers: string[];
    /** The time of the task's agent turns and of its checks, together. Time when no process ran is not in it. */
    seconds: number | null;
    turnSeconds: number;
    checkSeconds: number;
    /** What the runtime reported, for this task's turns only. */
    costUsd: number | null;
    /** For turns whose runtime reports tokens and no cost: the tokens at the list prices in prices.json. */
    estimatedUsd: number | null;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
}

/** A time when the run did not work: it waited for the operator, it was stopped, or no process ran. */
export interface Halt {
    task: string | null;
    kind: 'question' | 'stopped' | 'no process';
    seconds: number;
    reason: string;
}

/** One finding as it stands at the end of the run. */
export type { SettledFinding } from './findings.ts';
export { settledFindings };

export interface Scorecard {
    runId: string;
    repository: string;
    status: string;
    createdAt: string;
    punchLists: {
        id: string;
        occurrence?: number;
        status: string;
        branch: string;
        /** Distinct integration provenance: LAD receipt, LAD receipt later externally advanced, no-change completion, external-only, or none (AU-48). */
        integration?: 'lad-receipt' | 'lad-receipt+external' | 'no-change' | 'external' | 'none';
        receiptCommit?: string | null;
        externalCommit?: string | null;
    }[];
    tasks: TaskScore[];
    totals: {
        tasks: number;
        done: number;
        firstPass: number;
        repairRounds: number;
        agentQuestions: number;
        runnerQuestions: number;
        noChange: number;
        costUsd: number;
        estimatedUsd: number;
        inputTokens: number;
        cachedInputTokens: number;
        outputTokens: number;
        seconds: number;
        turnSeconds: number;
        checkSeconds: number;
    };
    /** From the run's first event to its last, or null when it has none. */
    wallSeconds: number | null;
    halts: Halt[];
    failureKinds: Record<string, number>;
    findings: SettledFinding[];
    /** Optional Wave 3 formal subject-bound findings (including null v1 locations) (PL-3 R-2). */
    formalFindings?: (FormalFindingEnvelope & { occurrence?: number; task: string })[];
    /** The commits of the last fixes, which no later task of the review tail checked. A person's review starts here. */
    unreviewedCommits: { task: string; sha: string; subject: string }[];
    skippedSteps: Record<string, string[]>;
    guidance: Record<string, number>;
    /** Guidance files no task listed in this run or the runs before it, or null when the caller gave no file list. */
    guidanceUnread: { runs: number; files: string[] } | null;
    followUps: { occurrence?: number; attempt?: number; task: string; note: string }[];
    decisions: (AgentDecision & { occurrence?: number; attempt?: number; task: string })[];
    domainChecks: (DomainCheck & { occurrence?: number; attempt?: number; task: string })[];
    /** For each task, the guidance files its result listed that its session did not open. */
    guidanceNotOpened: { occurrence?: number; attempt?: number; task: string; files: string[] }[];
    proofs: (Proof & { occurrence?: number; attempt?: number; task: string })[];
    /** Covered requirement IDs whose tagged tests passed, or null when the repository doesn't configure requirementTests. */
    requirementsTraced: string[] | null;
    /**
     * Where the lines of the findings came from, when a task of the run made them: a defect in an earlier fix, or a
     * defect that an earlier review checked and did not report. chain lists the findings whose fixes led to this one.
     */
    origins: (FindingOrigin & { occurrence?: number; attempt?: number; reportedBy: string; chain: string[] })[];
    /** Each requirement as an audit judged it. Absent in a scorecard that was saved before audits judged requirements. */
    requirementVerdicts?: (RequirementReview & { occurrence?: number; attempt?: number; task: string })[];
    /** Each step of the main story that an audit walked. Absent in a scorecard that was saved before audits walked one. */
    walk?: (WalkStep & { occurrence?: number; attempt?: number; task: string })[];
    /** Count of legacy events lacking occurrence identity that matched multiple tasks and were left unattributed. */
    ambiguousEvents?: number;
    /** Whether historical policy routing came from a pinned risk bar in RunState or is unknown for a legacy run. */
    policySource?: 'pinned' | 'unknown';
}

/**
 * Names the kind of check a failure came from, so the scorecard can count
 * which checks catch agents most. Every kind is a candidate for a stronger
 * check or a clearer rule.
 */
export function failureKind(failure: string, gate: string[]): string {
    const command = /^`([^`]+)` (exited|found critical)/.exec(failure);

    if (command !== null) {
        if (command[2] === 'found critical') return 'audit: critical advisory';

        return gate.includes(command[1] ?? '') ? `gate: ${command[1]}` : `check: ${command[1]}`;
    }

    const kinds: [RegExp, string][] = [
        [/^the tree has uncommitted changes/, 'uncommitted work'],
        [/^there is no new commit/, 'no commit'],
        [/^this task is read-only/, 'read-only task committed'],
        [/^commit [0-9a-f]+ /, 'commit style'],
        [/^these changed paths are outside inScope/, 'out of scope'],
        [/^result\.steps/, 'playbook steps'],
        [/^no test is tagged/, 'untagged requirement'],
        [/^result/, 'result shape'],
    ];

    return kinds.find(([pattern]) => pattern.test(failure))?.[1] ?? 'other';
}

/**
 * The kinds of check that failed in both of two rounds. A second failure of the
 * same check is when an agent should question the premise its fixes share.
 * Failures of no known kind are left out, since two of them need not be related.
 */
export function repeatedFailureKinds(before: string[], now: string[], gate: string[]): string[] {
    const earlier = new Set(before.map((failure) => failureKind(failure, gate)));

    return [...new Set(now.map((failure) => failureKind(failure, gate)))].filter((kind) => kind !== 'other' && earlier.has(kind));
}

/** The guidance paths the tasks of a run listed as read. */
function guidanceReadIn(state: RunState): string[] {
    return state.punchLists.flatMap((run) => run.tasks.flatMap((task) => (task.result?.guidanceUsed ?? []).map((entry) => guidanceFile(entry.file))));
}

/** A guidance path as the agent named it, reduced to its path inside guidance/. */
function guidanceFile(file: string): string {
    return file.replace(/^.*\/guidance\//, '').replace(/^\.\//, '');
}

/** Whether a read or a command in a task's session named a guidance file. */
function openedIn(events: Record<string, unknown>[], file: string): boolean {
    return events.some((event) => event['type'] === 'feed' && (
        (event['kind'] === 'read' && String(event['path']).endsWith(file))
        || (event['kind'] === 'command' && String(event['command']).includes(file))
        || (event['kind'] === 'tool' && String(event['detail']).includes(file))
    ));
}

const count = (record: Record<string, number>, key: string, by = 1): void => {
    record[key] = (record[key] ?? 0) + by;
};

/** A list price per million tokens, from a date on, or from any date when from is null. */
export interface PricePeriod {
    from: string | null;
    input: number;
    cachedInput: number;
    output: number;
}

const pricesFile = fileURLToPath(new URL('../prices.json', import.meta.url));

/** The list prices in runner/prices.json, by model ID. Empty when the file can't be read. */
export function loadPrices(): Record<string, PricePeriod[]> {
    try {
        const raw = JSON.parse(readFileSync(pricesFile, 'utf8')) as { models: Record<string, { periods: PricePeriod[] }> };

        return Object.fromEntries(Object.entries(raw.models).map(([model, entry]) => [model, entry.periods]));
    } catch {
        return {};
    }
}

/** The price that applies on the date of an ISO time: the last period that has begun by then. */
function priceOn(periods: PricePeriod[], at: string): PricePeriod | null {
    const day = at.slice(0, 10);

    return periods.filter((period) => period.from === null || period.from <= day).at(-1) ?? null;
}

const AMBIGUOUS_KEY = '__ambiguous__';

/** Merges overlapping [start, end] millisecond intervals and returns the total union duration in ms. */
export function unionIntervalMs(intervals: readonly [number, number][]): number {
    const valid = intervals
        .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    if (valid.length === 0) return 0;

    let total = 0;
    let [curStart, curEnd] = valid[0]!;

    for (let index = 1; index < valid.length; index += 1) {
        const [start, end] = valid[index]!;

        if (start <= curEnd) {
            curEnd = Math.max(curEnd, end);
        } else {
            total += curEnd - curStart;
            curStart = start;
            curEnd = end;
        }
    }

    return total + (curEnd - curStart);
}

/**
 * The cost of each usage event, by its position in the events:
 * - reported: what the runtime reported for that turn alone. Claude Code reports a resumed session's running total, so
 *   the session's previous total is subtracted ONCE per provider session. The session comes from the event, or from the
 *   task's last session event in runs recorded before usage events named it.
 * - estimated: for a runtime that reports tokens and no cost, the tokens at the list price of the task's model, when
 *   the event gives the cached tokens and prices.json has the model.
 */
export function usageCosts(
    events: Record<string, unknown>[],
    modelOf: (taskKey: string) => string | null,
    prices: Record<string, PricePeriod[]>,
    keyOf: (event: Record<string, unknown>) => string | null = (event) => (typeof event['task'] === 'string' ? event['task'] : null),
): Map<number, { reported: number | null; estimated: number | null }> {
    const costs = new Map<number, { reported: number | null; estimated: number | null }>();
    const sessionOf = new Map<string, string>();
    const totals = new Map<string, number>();
    const number = (value: unknown): number | null => (typeof value === 'number' ? value : null);

    events.forEach((event, index) => {
        const taskKey = keyOf(event);

        if (event['type'] !== 'feed' || taskKey === null || taskKey === AMBIGUOUS_KEY) return;

        if (event['kind'] === 'session' && event['agent'] === undefined && typeof event['sessionId'] === 'string') {
            sessionOf.set(taskKey, event['sessionId']);

            return;
        }

        if (event['kind'] !== 'usage') return;

        const cost = number(event['costUsd']);

        if (cost !== null) {
            const session = typeof event['sessionId'] === 'string' ? event['sessionId'] : sessionOf.get(taskKey) ?? taskKey;
            const before = totals.get(session) ?? 0;

            totals.set(session, cost);
            costs.set(index, { reported: cost >= before ? cost - before : cost, estimated: null });

            return;
        }

        const input = number(event['inputTokens']);
        const cached = number(event['cachedInputTokens']);
        const output = number(event['outputTokens']);
        const model = modelOf(taskKey);
        const price = model === null ? null : priceOn(prices[model] ?? [], String(event['at'] ?? ''));

        costs.set(index, {
            reported: null,
            estimated: input === null || cached === null || output === null || price === null
                ? null
                : ((input - cached) * price.input + cached * price.cachedInput + output * price.output) / 1_000_000,
        });
    });

    return costs;
}

/**
 * How long each task's agent turns and checks took, plus the run-wide interval union across all tasks (AU-39).
 * Tracks open turns and open checks per occurrence-scoped task key (`openTurns`, `openChecks`) so concurrent
 * or overlapping spans never overwrite or truncate each other, and computes both per-task union durations and
 * run-wide union elapsed duration.
 */
export function runTimes(
    events: Record<string, unknown>[],
    keyOf: (event: Record<string, unknown>) => string | null = (event) => (typeof event['task'] === 'string' ? event['task'] : null),
): {
    tasks: Map<string, { turns: number; checks: number; seconds: number }>;
    totals: { turns: number; checks: number; seconds: number };
    halts: Halt[];
    wall: number | null;
} {
    const intervals = new Map<string, { turns: [number, number][]; checks: [number, number][] }>();
    const allTurnIntervals: [number, number][] = [];
    const allCheckIntervals: [number, number][] = [];
    const halts: Halt[] = [];
    const pushInterval = (taskKey: string, kind: 'turns' | 'checks', start: number, end: number): void => {
        if (taskKey === AMBIGUOUS_KEY || end < start) return;

        const entry = intervals.get(taskKey) ?? { turns: [], checks: [] };

        entry[kind].push([start, end]);
        intervals.set(taskKey, entry);
        if (kind === 'turns') allTurnIntervals.push([start, end]);
        else allCheckIntervals.push([start, end]);
    };
    const times = events.map((event) => Date.parse(String(event['at'] ?? ''))).filter((time) => !Number.isNaN(time));
    const openTurns = new Map<string, { label: string; start: number; last: number }>();
    const openChecks = new Map<string, { start: number }>();
    let halted: { at: number; status: string; reason: string; task: string | null } | null = null;
    let lastTask: string | null = null;

    for (const event of events) {
        const type = event['type'];
        const time = Date.parse(String(event['at'] ?? ''));
        const taskKey = keyOf(event);
        const taskLabel = typeof event['task'] === 'string' ? event['task'] : null;

        if (Number.isNaN(time)) continue;

        if (halted !== null && (type === 'answered' || type === 'resumed' || type === 'turn.started' || type === 'checks.started')) {
            halts.push({ task: halted.task, kind: halted.status === 'needs_input' ? 'question' : 'stopped', seconds: Math.round((time - halted.at) / 1000), reason: halted.reason });
            halted = null;
        }

        // A `resumed` event closes any open turn that died without a result and records the no-process halt.
        if (type === 'resumed' && openTurns.size > 0) {
            for (const [openKey, open] of openTurns.entries()) {
                pushInterval(openKey, 'turns', open.start, open.last);
                halts.push({ task: open.label, kind: 'no process', seconds: Math.round((time - open.last) / 1000), reason: 'the turn ended without a result, and no process ran until the run was resumed' });
            }

            openTurns.clear();
        }

        if (taskLabel !== null) lastTask = taskLabel;

        if (type === 'turn.started' && taskKey !== null && taskKey !== AMBIGUOUS_KEY) {
            const prior = openTurns.get(taskKey);

            if (prior !== undefined) {
                pushInterval(taskKey, 'turns', prior.start, prior.last);
            }

            openTurns.set(taskKey, { label: taskLabel ?? taskKey, start: time, last: time });
        } else if (taskKey !== null && openTurns.has(taskKey)) {
            const open = openTurns.get(taskKey)!;

            open.last = time;

            if (type === 'result' || type === 'task.done') {
                pushInterval(taskKey, 'turns', open.start, time);
                openTurns.delete(taskKey);
            }
        }

        if (type === 'checks.started' && taskKey !== null && taskKey !== AMBIGUOUS_KEY) {
            openChecks.set(taskKey, { start: time });
        } else if ((type === 'checks.failed' || type === 'task.done') && taskKey !== null && openChecks.has(taskKey)) {
            const open = openChecks.get(taskKey)!;

            pushInterval(taskKey, 'checks', open.start, time);
            openChecks.delete(taskKey);
        }

        if (type === 'run.halted') {
            halted = { at: time, status: String(event['status'] ?? ''), reason: String(event['reason'] ?? ''), task: lastTask };
        }
    }

    // Any turn still open at EOF ended at its task's last event.
    for (const [openKey, open] of openTurns.entries()) {
        pushInterval(openKey, 'turns', open.start, open.last);
    }

    const tasks = new Map<string, { turns: number; checks: number; seconds: number }>();

    for (const [taskKey, entry] of intervals.entries()) {
        const turns = Math.round(unionIntervalMs(entry.turns) / 1000);
        const checks = Math.round(unionIntervalMs(entry.checks) / 1000);
        const seconds = Math.round(unionIntervalMs([...entry.turns, ...entry.checks]) / 1000);

        tasks.set(taskKey, { turns, checks, seconds });
    }

    return {
        tasks,
        totals: {
            turns: Math.round(unionIntervalMs(allTurnIntervals) / 1000),
            checks: Math.round(unionIntervalMs(allCheckIntervals) / 1000),
            seconds: Math.round(unionIntervalMs([...allTurnIntervals, ...allCheckIntervals]) / 1000),
        },
        halts,
        wall: times.length === 0 ? null : Math.round((Math.max(...times) - Math.min(...times)) / 1000),
    };
}

/**
 * The commits of fixes that no later task of the review tail checked: a closing review's without a post-review that
 * ran, a post-review's, and a remediation's without a later audit that ran.
 */
export function unreviewedCommits(punchList: PunchList, run: PunchListRun, commits: (start: string, end: string) => { sha: string; subject: string }[]): Scorecard['unreviewedCommits'] {
    const steps = reviewSteps(punchList);
    const ran = (id: string): boolean => {
        const task = run.tasks.find((entry) => entry.id === id);

        return task?.status === 'done' && task.skipped === undefined;
    };

    return steps.filter((step) => step.role !== 'audit').flatMap((step) => {
        const task = run.tasks.find((entry) => entry.id === step.id);

        if (task === undefined || !ran(step.id) || task.startCommit == null || task.endCommit == null || task.startCommit === task.endCommit) return [];
        if (steps.some((later) => later.of === step.id && later.role !== 'remediation' && ran(later.id))) return [];

        return commits(task.startCommit, task.endCommit).map((commit) => ({ task: step.id, sha: commit.sha, subject: commit.subject }));
    });
}

/**
 * @param guidance The guidance files that exist and the states of earlier runs, so the scorecard
 *   can list the files no task read. A file that stays on that list is a candidate for removal.
 * @param extras The list prices for estimates (prices.json when absent), and a way to list a range of commits, for the
 *   commits no agent reviewed (none are listed when absent).
 */
export function buildScorecard(
    state: RunState,
    events: Record<string, unknown>[],
    gate: string[],
    tracesRequirements: boolean,
    guidance?: { files: string[]; earlier: RunState[] },
    extras: { prices?: Record<string, PricePeriod[]>; commits?: (start: string, end: string) => { sha: string; subject: string }[]; storeDirectory?: string; repositoryRoot?: string } = {},
): Scorecard {
    const tasks: TaskScore[] = [];
    const failureKinds: Record<string, number> = {};
    const findings: Scorecard['findings'] = [];
    const formalFindings: NonNullable<Scorecard['formalFindings']> = [];
    const unreviewed: Scorecard['unreviewedCommits'] = [];
    const skippedSteps: Record<string, string[]> = {};
    const followUps: Scorecard['followUps'] = [];
    /** The handles of the notes a review found no longer hold. */
    const resolved = new Set(events.filter((event) => event['type'] === 'notes.reviewed')
        .flatMap((event) => (event['reviews'] as { note: string; status: string }[]).filter((review) => review.status === 'resolved').map((review) => review.note)));
    const decisions: Scorecard['decisions'] = [];
    const domainChecks: Scorecard['domainChecks'] = [];
    const guidanceNotOpened: Scorecard['guidanceNotOpened'] = [];
    const proofs: Scorecard['proofs'] = [];
    const guidanceCounts: Record<string, number> = {};
    const requirementsTraced: string[] = [];
    const profileOf = new Map<string, string>();
    const keysByTaskId = new Map<string, string[]>();
    const keysByListTask = new Map<string, string[]>();

    state.punchLists.forEach((run, index) => {
        const occ = run.occurrence ?? index;

        for (const taskRun of run.tasks) {
            const occKey = `${occ}:${taskRun.id}`;

            profileOf.set(occKey, taskRun.profile);
            (keysByTaskId.get(taskRun.id) ?? keysByTaskId.set(taskRun.id, []).get(taskRun.id)!).push(occKey);
            const listTask = `${run.id}/${taskRun.id}`;
            (keysByListTask.get(listTask) ?? keysByListTask.set(listTask, []).get(listTask)!).push(occKey);
        }
    });

    const resolveEventKey = (event: Record<string, unknown>): string | null => {
        const task = typeof event['task'] === 'string' ? event['task'] : null;

        if (task === null) return null;

        if (typeof event['occurrence'] === 'number') {
            return `${event['occurrence']}:${task}`;
        }

        if (typeof event['punchList'] === 'string') {
            const byList = keysByListTask.get(`${event['punchList']}/${task}`) ?? [];

            if (byList.length === 1) return byList[0]!;
            if (byList.length > 1) return AMBIGUOUS_KEY;
        }

        const byId = keysByTaskId.get(task) ?? [];

        if (byId.length === 1) return byId[0]!;
        if (byId.length > 1) return AMBIGUOUS_KEY;

        return null;
    };

    let ambiguousEvents = 0;

    for (const event of events) {
        if (resolveEventKey(event) === AMBIGUOUS_KEY) ambiguousEvents += 1;
    }

    const costs = usageCosts(events, (taskKey) => findProfile(profileOf.get(taskKey) ?? '')?.model ?? null, extras.prices ?? loadPrices(), resolveEventKey);
    const times = runTimes(events, resolveEventKey);

    state.punchLists.forEach((run, runIndex) => {
        const occurrence = run.occurrence ?? runIndex;
        const punchList = readDigestMatchedPunchList(run, extras.storeDirectory);

        for (const taskRun of run.tasks) {
            const occKey = `${occurrence}:${taskRun.id}`;
            const mine = events.filter((event) => resolveEventKey(event) === occKey);
            const failed = mine.filter((event) => event['type'] === 'checks.failed');
            const kinds = [...new Set(failed.flatMap((event) => (event['failures'] as string[]).map((failure) => failureKind(failure, gate))))];
            const questions = mine.filter((event) => event['type'] === 'questions');
            const usage = events.flatMap((event, index) => (resolveEventKey(event) === occKey && event['type'] === 'feed' && event['kind'] === 'usage' ? [{ event, cost: costs.get(index) }] : []));
            const sum = (key: string): number => usage.reduce((total, { event }) => total + (typeof event[key] === 'number' ? event[key] : 0), 0);
            const reported = usage.flatMap(({ cost }) => (cost?.reported == null ? [] : [cost.reported]));
            const estimated = usage.flatMap(({ cost }) => (cost?.estimated == null ? [] : [cost.estimated]));
            const time = times.tasks.get(occKey);
            const result: TaskResult | null = taskRun.result;
            const task = punchList?.tasks.find((entry) => entry.id === taskRun.id);
            const guidanceRead = [...new Set((result?.guidanceUsed ?? []).map((entry) => guidanceFile(entry.file)))];
            const sawOpens = mine.some((event) => event['type'] === 'feed' && (event['kind'] === 'read' || event['kind'] === 'command'));
            const score: TaskScore = {
                occurrence,
                ...(taskRun.attempt === undefined ? {} : { attempt: taskRun.attempt }),
                punchList: run.id,
                task: taskRun.id,
                mode: task?.mode ?? null,
                profile: taskRun.profile,
                status: taskRun.status,
                // R-6: firstPass requires an executed, accepted first submission with zero repair rounds and no skipped marker.
                firstPass: taskRun.status === 'done' && taskRun.skipped === undefined && taskRun.turns > 0 && taskRun.rounds === 0 && failed.length === 0,
                repairRounds: failed.length,
                failureKinds: kinds,
                agentQuestions: questions.filter((event) => event['fromRunner'] === false).length,
                runnerQuestions: questions.filter((event) => event['fromRunner'] === true).length,
                turns: taskRun.turns,
                // A read-only task, such as an audit, never changes the code, so its noChange is not a task that found nothing to do.
                noChange: taskRun.status === 'done' ? (taskRun.skipped ?? (task?.allowed === 'read-only' ? null : result?.noChange) ?? null) : null,
                findings: result?.findings ?? [],
                skippedSteps: (result?.steps ?? []).filter((step) => step.status === 'skipped').map(({ step, evidence }) => ({ step, evidence })),
                guidanceRead,
                guidanceNotOpened: sawOpens ? guidanceRead.filter((file) => !openedIn(mine, file)) : [],
                proofs: taskRun.proofs ?? [],
                followUps: followUpsOf(state.runId, run.id, occurrence, taskRun.id, mine, result?.notes ?? [], resolved),
                decisions: result?.decisions ?? [],
                domainChecks: result?.domainChecks ?? [],
                notes: noteCounts(foldNotes(mine.filter((event) => event['type'] === 'note').map((event) => event['note'] as NoteLine))),
                covers: task?.covers ?? [],
                seconds: time === undefined ? null : time.seconds,
                turnSeconds: time?.turns ?? 0,
                checkSeconds: time?.checks ?? 0,
                costUsd: reported.length === 0 ? null : reported.reduce((total, value) => total + value, 0),
                estimatedUsd: estimated.length === 0 ? null : estimated.reduce((total, value) => total + value, 0),
                inputTokens: sum('inputTokens'),
                cachedInputTokens: sum('cachedInputTokens'),
                outputTokens: sum('outputTokens'),
            };

            tasks.push(score);

            for (const event of failed) {
                for (const failure of event['failures'] as string[]) count(failureKinds, failureKind(failure, gate));
            }

            if (punchList === null) {
                findings.push(...score.findings.map((finding) => ({ ...finding, occurrence, task: taskRun.id, attempt: taskRun.attempt ?? 1, status: finding.fixed ? 'fixed' as const : 'open' as const })));
            }

            if (result?.formalFindings !== undefined && result.formalFindings.length > 0) {
                formalFindings.push(...result.formalFindings.map((ff) => ({ ...ff, occurrence, task: taskRun.id })));
            }

            for (const { step, evidence } of score.skippedSteps) {
                (skippedSteps[`${score.mode ?? '?'} step ${step}`] ??= []).push(evidence);
            }

            for (const file of score.guidanceRead) count(guidanceCounts, file);

            const originMeta = {
                ...(run.occurrence !== undefined || state.punchLists.length > 1 ? { occurrence } : {}),
                ...(taskRun.attempt === undefined ? {} : { attempt: taskRun.attempt }),
            };

            followUps.push(...score.followUps.map((note) => ({ ...originMeta, task: taskRun.id, note })));
            decisions.push(...score.decisions.map((entry) => ({ ...entry, ...originMeta, task: taskRun.id })));
            domainChecks.push(...score.domainChecks.map((entry) => ({ ...entry, ...originMeta, task: taskRun.id })));

            if (score.guidanceNotOpened.length > 0) guidanceNotOpened.push({ ...originMeta, task: taskRun.id, files: score.guidanceNotOpened });

            proofs.push(...score.proofs.map((proof) => ({ ...proof, ...originMeta, task: taskRun.id })));

            if (taskRun.status === 'done') requirementsTraced.push(...score.covers);
        }

        if (punchList !== null) {
            findings.push(...settledFindings(punchList, run, { runId: state.runId }));

            if (extras.commits !== undefined) unreviewed.push(...unreviewedCommits(punchList, run, extras.commits));
        }
    });

    const effectiveRepository = extras.repositoryRoot ?? state.repository;
    const origins = state.punchLists.flatMap((run, index) => {
        const occurrence = run.occurrence ?? index;
        const includeOcc = run.occurrence !== undefined || state.punchLists.length > 1;

        return run.tasks.flatMap((task) => (task.origins ?? []).flatMap((rawOrigin) => {
            const origin = normalizeCachedOrigin(run, task, rawOrigin, state.runId, effectiveRepository);

            if (origin === null) return [];

            // AU-38: Retain legacy unstamped origins on attempt 1 (never relabeling them to a later `task.attempt`).
            const originAttempt = origin.attempt ?? (task.attempt === undefined ? undefined : 1);

            return [{
                ...origin,
                ...(origin.occurrence !== undefined ? { occurrence: origin.occurrence } : includeOcc ? { occurrence } : {}),
                ...(originAttempt === undefined ? {} : { attempt: originAttempt }),
                reportedBy: task.id,
                chain: originChain(run, origin.finding, task.id, originAttempt ?? 1, state.runId, effectiveRepository),
            }];
        }));
    });
    const requirementVerdicts = state.punchLists.flatMap((run, index) => {
        const occurrence = run.occurrence ?? index;
        const includeOcc = run.occurrence !== undefined || state.punchLists.length > 1;

        return run.tasks.flatMap((task) => (task.result?.requirementReview ?? []).map((review) => ({
            ...review,
            ...(includeOcc ? { occurrence } : {}),
            ...(task.attempt === undefined ? {} : { attempt: task.attempt }),
            task: task.id,
        })));
    });
    const walk = state.punchLists.flatMap((run, index) => {
        const occurrence = run.occurrence ?? index;
        const includeOcc = run.occurrence !== undefined || state.punchLists.length > 1;

        return run.tasks.flatMap((task) => (task.result?.walk ?? []).map((step) => ({
            ...step,
            ...(includeOcc ? { occurrence } : {}),
            ...(task.attempt === undefined ? {} : { attempt: task.attempt }),
            task: task.id,
        })));
    });
    const read = guidance === undefined ? [] : [state, ...guidance.earlier].flatMap(guidanceReadIn);
    const total = (pick: (score: TaskScore) => number): number => tasks.reduce((sum, score) => sum + pick(score), 0);
    const integrationOf = (run: PunchListRun): {
        integration: 'lad-receipt' | 'lad-receipt+external' | 'no-change' | 'external' | 'none';
        receiptCommit: string | null;
        externalCommit?: string | null;
    } => {
        if (run.publication?.phase === 'no-change' || run.noChangeCompleted === true) {
            return { integration: 'no-change', receiptCommit: null };
        }

        if (run.publication?.phase === 'published' && run.publication.C !== null) {
            if (run.externalIntegration != null) {
                return {
                    integration: 'lad-receipt+external',
                    receiptCommit: run.publication.C,
                    externalCommit: run.externalIntegration.commit,
                };
            }

            return { integration: 'lad-receipt', receiptCommit: run.publication.C };
        }

        if (run.externalIntegration != null || run.publication?.phase === 'external') {
            const ext = run.externalIntegration?.commit ?? run.publication?.C ?? null;

            return { integration: 'external', receiptCommit: ext, externalCommit: ext };
        }

        if (run.status === 'merged') {
            return { integration: 'external', receiptCommit: null };
        }

        return { integration: 'none', receiptCommit: null };
    };

    return {
        runId: state.runId,
        repository: state.repository,
        status: state.status,
        createdAt: state.createdAt,
        punchLists: state.punchLists.map((run, index) => ({
            id: run.id,
            occurrence: run.occurrence ?? index,
            status: run.status,
            branch: run.branch,
            ...integrationOf(run),
        })),
        tasks,
        totals: {
            tasks: tasks.length,
            done: tasks.filter((score) => score.status === 'done').length,
            firstPass: tasks.filter((score) => score.firstPass).length,
            repairRounds: total((score) => score.repairRounds),
            agentQuestions: total((score) => score.agentQuestions),
            runnerQuestions: total((score) => score.runnerQuestions),
            noChange: tasks.filter((score) => score.noChange !== null).length,
            costUsd: total((score) => score.costUsd ?? 0),
            estimatedUsd: total((score) => score.estimatedUsd ?? 0),
            inputTokens: total((score) => score.inputTokens),
            cachedInputTokens: total((score) => score.cachedInputTokens),
            outputTokens: total((score) => score.outputTokens),
            seconds: times.totals.seconds,
            turnSeconds: times.totals.turns,
            checkSeconds: times.totals.checks,
        },
        wallSeconds: times.wall,
        halts: times.halts,
        failureKinds,
        findings,
        ...(formalFindings.length > 0 ? { formalFindings } : {}),
        unreviewedCommits: unreviewed,
        skippedSteps,
        guidance: guidanceCounts,
        guidanceUnread: guidance === undefined
            ? null
            : { runs: guidance.earlier.length + 1, files: guidance.files.filter((file) => !read.some((path) => path.endsWith(file))) },
        followUps,
        decisions,
        domainChecks,
        guidanceNotOpened,
        proofs,
        requirementsTraced: tracesRequirements ? [...new Set(requirementsTraced)] : null,
        origins,
        requirementVerdicts,
        walk,
        ...(ambiguousEvents > 0 ? { ambiguousEvents } : {}),
        policySource: state.riskBar === undefined ? 'unknown' : 'pinned',
    };
}

const proofMeaning: Record<Proof['onStartCommit'], string> = {
    failed: 'failed by assertion, so the test shows what the task changed',
    error: 'stopped with an error, so the test shows nothing either way',
    passed: 'passed, so the test does not show what the task changed',
    unclear: 'did not pass; ladstack.json names no JUnit report, so the runner cannot tell a failure from an error',
};

/** What a proof shows. An error is explained by what stopped the test, when the report names it. */
export function proofText(proof: Proof): string {
    if (proof.onStartCommit !== 'error' || proof.error === undefined) return proofMeaning[proof.onStartCommit];

    return proof.error.kind === 'missing-code'
        ? `stopped because code the test calls did not exist yet (${proof.error.message}), so the test shows nothing either way`
        : `stopped with an exception from the code under test (${proof.error.message}); this shows the defect only if that exception is the defect, so check it`;
}

function duration(seconds: number | null): string {
    if (seconds === null) return '?';
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;

    return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`;
}

function usageLine(card: Scorecard): string {
    const { totals } = card;

    if (totals.costUsd === 0 && totals.inputTokens === 0) {
        return '- **Usage:** not recorded for this run.';
    }

    // Runs recorded before the drivers counted cached tokens have none, so the count shows only when there is one.
    const cached = totals.cachedInputTokens === 0 ? '' : ` (${totals.cachedInputTokens.toLocaleString('en-US')} of them cached)`;
    const tokens = `${totals.inputTokens.toLocaleString('en-US')} input tokens${cached} and ${totals.outputTokens.toLocaleString('en-US')} output tokens`;
    const uncosted = card.tasks.filter((score) => score.costUsd === null && score.estimatedUsd === null && score.inputTokens > 0).map((score) => score.task);

    return [
        `- **Usage:** $${totals.costUsd.toFixed(2)} reported by the runtimes`,
        ...(totals.estimatedUsd === 0 ? [] : [`, and about $${totals.estimatedUsd.toFixed(2)} estimated from tokens at list prices (normal-length rates; see runner/prices.json)`]),
        `; ${tokens}.`,
        ...(uncosted.length === 0 ? [] : [` No cost is reported or estimated for ${uncosted.join(', ')}.`]),
    ].join('');
}

function haltText(halt: Halt): string {
    const what = { question: 'waited for your answer', stopped: 'was stopped', 'no process': 'had no process running' }[halt.kind];

    return `${halt.task ?? 'the run'} ${what} for ${duration(halt.seconds)}`;
}

const severities = ['critical', 'high', 'medium', 'low'] as const;

/**
 * A task's follow-ups, as the notes ledger has them: the notes it left open or moved out of its scope, or, for a task
 * that kept no notes, its result's notes. A note that a later review found no longer holds drops out.
 */
function followUpsOf(runId: string, punchList: string, occurrence: number, task: string, events: Record<string, unknown>[], resultNotes: string[], resolved: Set<string>): string[] {
    const notes = foldNotes(events.filter((event) => event['type'] === 'note').map((event) => event['note'] as NoteLine));
    const kept = (id: string): boolean => !resolved.has(noteHandle(ledgerNoteKey(runId, punchList, task, id, occurrence)));

    if (notes.length > 0) {
        return notes.filter((note) => (note.status === 'open' || note.status === 'moved') && kept(note.id))
            .map((note) => (note.file === null ? note.text : `${note.text} (${note.file}${note.line === null ? '' : `:${note.line}`})`));
    }

    return resultNotes.filter((_, index) => kept(`R-${index + 1}`));
}

function noteCounts(notes: Note[]): TaskScore['notes'] {
    const counts: TaskScore['notes'] = { written: notes.length, bySubagents: notes.filter((note) => note.agent !== 'main').length, open: 0, fixed: 0, finding: 0, moved: 0, retracted: 0 };

    for (const note of notes) counts[note.status] += 1;

    return counts;
}

/**
 * The compliance questions for the operator first, then the standards the agents applied. The agents never state
 * that code complies; these lists show what they checked and what a person must decide.
 */
function domainCheckLines(checks: Scorecard['domainChecks']): string[] {
    if (checks.length === 0) return ['None reported.'];

    const line = (entry: Scorecard['domainChecks'][number], tasks = entry.task): string => `- ${entry.domain}: ${entry.item} ${entry.note} (${tasks}${entry.source === null ? '' : `; source: ${entry.source}`})`;
    // A question that several tasks raised in the same words shows once, with every task that raised it.
    const asked = new Map<string, { entry: Scorecard['domainChecks'][number]; tasks: string[] }>();

    for (const entry of checks.filter((check) => check.kind === 'question')) {
        const key = `${entry.domain} ${questionKey(entry.item)}`;
        const seen = asked.get(key);

        if (seen === undefined) {
            asked.set(key, { entry, tasks: [entry.task] });
        } else if (!seen.tasks.includes(entry.task)) {
            seen.tasks.push(entry.task);
        }
    }

    const questions = [...asked.values()].map(({ entry, tasks }) => line(entry, tasks.join(', ')));
    const applied = checks.filter((entry) => entry.kind === 'applied');

    return [
        '### Questions for you', '', ...(questions.length === 0 ? ['None raised.'] : questions), '',
        '### Standards applied', '', ...(applied.length === 0 ? ['None listed.'] : applied.map((entry) => line(entry))),
    ];
}

/**
 * The findings that the runner traced to a commit of the run: those in the code of an earlier fix, and those in code
 * that an earlier review checked. The first kind measures how often a fix breaks the code again; the second, what a
 * single review misses.
 */
/**
 * What the first audit said of each requirement and of the main story. A met requirement is one line in a count; a
 * broken or an unproven one is listed, because a person acts on it.
 */
function requirementSection(verdicts: NonNullable<Scorecard['requirementVerdicts']>, walk: NonNullable<Scorecard['walk']>): string[] {
    if (verdicts.length === 0 && walk.length === 0) {
        return ['No audit judged a requirement or walked a story in this run.'];
    }

    const count = (verdict: string): number => verdicts.filter((entry) => entry.verdict === verdict).length;
    const open = verdicts.filter((entry) => entry.verdict !== 'met');
    const weak = verdicts.filter((entry) => entry.verdict === 'met' && /\b(not|no test|only|never)\b/i.test(entry.proves));
    const steps = walk.filter((entry) => entry.verdict !== 'holds');

    return [
        ...(verdicts.length === 0 ? [] : [`Of ${verdicts.length} ${verdicts.length === 1 ? 'requirement' : 'requirements'}: ${count('met')} met, ${count('broken')} broken, ${count('unproven')} unproven.`]),
        ...open.map((entry) => `- **${entry.requirement}**, ${entry.verdict}${entry.finding === null ? '' : ` (${entry.finding})`}: ${entry.evidence} Its tests: ${entry.proves}`),
        ...(weak.length === 0 ? [] : ['', 'Met, with tests that prove less than the requirement says:', '', ...weak.map((entry) => `- **${entry.requirement}**: ${entry.proves}`)]),
        ...(walk.length === 0 ? [] : ['', `The main story has ${walk.length} ${walk.length === 1 ? 'step' : 'steps'}, and ${walk.length - steps.length} ${walk.length - steps.length === 1 ? 'holds' : 'hold'}.`]),
        ...steps.map((entry) => `- ${entry.verdict}${entry.finding === null ? '' : ` (${entry.finding})`}: ${entry.step} ${entry.evidence}`),
    ];
}

function originSection(origins: Scorecard['origins']): string[] {
    const inFixes = origins.filter((origin) => origin.inFixOf.length > 0);
    const missed = origins.filter((origin) => origin.missedBy.length > 0);

    if (inFixes.length === 0 && missed.length === 0) {
        return ["None. No finding is in the code of an earlier fix of the run, or in code that an earlier review checked."];
    }

    const short = (sha: string): string => `\`${sha.slice(0, 7)}\``;

    return [
        `${inFixes.length} ${inFixes.length === 1 ? 'finding is a defect' : 'findings are defects'} of an earlier fix of the run, and ${missed.length} ${missed.length === 1 ? 'is' : 'are'} in lines that an earlier review checked. The runner reads git blame on the lines a finding names, and the fixed findings that its text names, so read the history to confirm each one.`,
        '',
        ...inFixes.map((origin) => `- ${origin.finding} (${origin.reportedBy}) is a defect of the fix for ${origin.inFixOf.join(', ')} (${origin.introducedBy}${origin.commit === null ? ', named in the finding' : `, ${short(origin.commit)}`}).${origin.chain.length < 3 ? '' : ` Each fix in this chain caused the next defect: ${origin.chain.join(' → ')}.`}`),
        ...missed.map((origin) => `- ${origin.finding} (${origin.reportedBy}) is in lines from ${origin.introducedBy} (${origin.commit === null ? 'no commit' : short(origin.commit)}), which ${origin.missedBy.join(' and ')} checked. Either that review missed it, or a later change elsewhere made those lines wrong.`),
    ];
}

export function renderScorecard(card: Scorecard): string {
    const { totals } = card;
    const provenanceItems = card.punchLists
        .filter((run) => run.integration !== undefined && run.integration !== 'none')
        .map((run) => {
            const tag = `${run.id}${card.punchLists.length > 1 ? ` (#${run.occurrence ?? 0})` : ''}`;

            if (run.integration === 'no-change') {
                return `${tag}: no-change completion`;
            }

            if (run.integration === 'lad-receipt+external') {
                const receipt = run.receiptCommit ? run.receiptCommit.slice(0, 8) : '?';
                const ext = run.externalCommit ? run.externalCommit.slice(0, 8) : '?';

                return `${tag}: LAD-verified receipt ${receipt}, externally advanced to ${ext}`;
            }

            if (run.integration === 'lad-receipt') {
                return `${tag}: LAD-verified receipt${run.receiptCommit ? ` ${run.receiptCommit.slice(0, 8)}` : ''}`;
            }

            return `${tag}: external integration${run.receiptCommit ? ` (${run.receiptCommit.slice(0, 8)})` : ' (no LAD receipt)'}`;
        });
    const lines = [
        `# Scorecard for run ${card.runId}`,
        '',
        `${card.repository}, ${card.status}. Punch lists: ${card.punchLists.map((run) => `${run.id} (${run.status})`).join(', ')}.`,
        '',
        ...(provenanceItems.length === 0 ? [] : [`- **Integration:** ${provenanceItems.join('; ')}.`]),
        `- **First pass:** ${totals.firstPass} of ${totals.tasks} tasks passed the runner's checks on their first result; ${totals.done} are done.`,
        `- **Repair rounds:** ${totals.repairRounds}. **Questions:** ${totals.agentQuestions} from agents, ${totals.runnerQuestions} from the runner. **No-change tasks:** ${totals.noChange}.`,
        usageLine(card),
        `- **Time:** ${duration(totals.turnSeconds)} in agent turns and ${duration(totals.checkSeconds)} in the runner's checks${card.wallSeconds === null ? '' : `; ${duration(card.wallSeconds)} from the run's start to its last event`}.`,
        ...(card.halts.length === 0 ? [] : [`- **Halts:** ${card.halts.map(haltText).join('; ')}.`]),
        ...((card.ambiguousEvents ?? 0) === 0 ? [] : [`- **Unattributed legacy events:** ${card.ambiguousEvents} legacy events without occurrence identity matched multiple repeated tasks and were kept unattributed.`]),
        '',
        '| Task | Profile | Status | First pass | Repairs | Failed checks | Questions | Turns | Time |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        ...card.tasks.map((score) => `| ${score.punchList} / ${score.task} | ${score.profile} | ${score.status}${score.noChange === null ? '' : ', no change'} | ${score.firstPass ? 'yes' : 'no'} | ${score.repairRounds} | ${score.failureKinds.join('; ') || '-'} | ${score.agentQuestions + score.runnerQuestions} | ${score.turns} | ${duration(score.seconds)} |`),
        '',
        '## Decisions made without you',
        '',
        ...(card.decisions.length === 0
            ? ['None reported.']
            : card.decisions.map((entry) => `- **${entry.decision}** Chose: ${entry.chose}. Other options: ${entry.options.filter((option) => option !== entry.chose).join('; ') || 'none named'}. Why: ${entry.why} (${entry.task}${entry.finding === null ? '' : ` ${entry.finding}`})`)),
        '',
        '## Domain checks',
        '',
        ...domainCheckLines(card.domainChecks),
        '',
        '## Notes',
        '',
        `${card.tasks.filter((score) => score.notes.written === 0).length} of ${card.tasks.length} tasks wrote no note.`,
        '',
        '| Task | Notes | By subagents | Open | Fixed | Finding | Moved | Retracted |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
        ...card.tasks.map(({ task, notes }) => `| ${task} | ${notes.written} | ${notes.bySubagents} | ${notes.open} | ${notes.fixed} | ${notes.finding} | ${notes.moved} | ${notes.retracted} |`),
        '',
        '## Check failures by kind',
        '',
        ...(Object.keys(card.failureKinds).length === 0 ? ['None.'] : Object.entries(card.failureKinds).sort(([, a], [, b]) => b - a).map(([kind, times]) => `- ${kind}: ${times}`)),
        '',
        '## Review and audit findings',
        '',
    ];

    if (card.findings.length === 0) {
        lines.push('None reported.');
    } else {
        lines.push(severities.map((severity) => {
            const matching = card.findings.filter((finding) => finding.severity === severity);

            const disputed = matching.filter((finding) => finding.status === 'disputed').length;

            return `${severity} ${matching.length} (${matching.filter((finding) => finding.status === 'fixed').length} fixed${disputed === 0 ? '' : `, ${disputed} disputed`})`;
        }).join(', '), '');

        const multiOcc = card.punchLists.length > 1;
        const findingLabelCounts = new Map<string, number>();

        for (const f of card.findings) {
            const label = `${f.task} ${f.id ?? ''}`;

            findingLabelCounts.set(label, (findingLabelCounts.get(label) ?? 0) + 1);
        }

        for (const finding of [...card.findings].sort((a, b) => severities.indexOf(a.severity) - severities.indexOf(b.severity))) {
            const likelihood = finding.likelihood === undefined ? '' : `${finding.likelihood}, `;
            const conditions = finding.conditions === undefined || finding.conditions === 'none' ? '' : ` Needs: ${finding.conditions}`;
            const label = `${finding.task} ${finding.id ?? ''}`;
            const duplicateLabel = (findingLabelCounts.get(label) ?? 0) > 1;
            const originTag = duplicateLabel || multiOcc
                ? `${multiOcc ? `#${finding.occurrence ?? 0} ` : ''}${finding.task}${finding.attempt !== undefined && duplicateLabel ? `@a${finding.attempt}` : ''}${finding.id === undefined ? '' : ` ${finding.id}`}`
                : `${finding.task}${finding.id === undefined ? '' : ` ${finding.id}`}`;

            lines.push(`- **${finding.severity}**, ${likelihood}${finding.lens}, ${finding.confidence}, ${finding.status}: ${finding.title} (${finding.location}; ${originTag})${conditions}`);
        }
    }

    if ((card.formalFindings?.length ?? 0) > 0) {
        lines.push('', '## Formal findings (subject-bound)', '');
        for (const ff of card.formalFindings!) {
            const loc = ff.location ?? 'no v1 locus';
            const exp = 'choiceRef' in ff.payload.expected
                ? `choiceRef=${ff.payload.expected.choiceRef}`
                : ff.payload.expected.decision;

            lines.push(`- **${ff.severity}**, ${ff.likelihood}, ${ff.lens}, ${ff.confidence}, modality=${ff.modality}: \`${ff.payload.rule}\` on \`${ff.subjectOid}\` (${loc}; ${ff.task} ${ff.findingId}) — observed ${ff.payload.observed.decision}, expected ${exp}`);
        }
    }

    lines.push('', '## Requirements, as the audit judged them', '', ...requirementSection(card.requirementVerdicts ?? [], card.walk ?? []));
    lines.push('', '## Defects in fixes, and defects found late', '', ...originSection(card.origins ?? []));
    lines.push('', '## Commits no agent reviewed', '');
    lines.push(...(card.unreviewedCommits.length === 0
        ? ['None. Every fix of the review tail was checked by a later task, or the tail made no fix.']
        : [
            'No later task checked these fixes, so a review of the branch starts here:',
            '',
            ...card.unreviewedCommits.map((commit) => `- \`${commit.sha.slice(0, 7)}\` ${commit.subject} (${commit.task})`),
        ]));

    lines.push('', '## Skipped playbook steps', '');
    lines.push(...(Object.keys(card.skippedSteps).length === 0
        ? ['None.']
        : Object.entries(card.skippedSteps).map(([step, reasons]) => `- ${step}, ${reasons.length}×: ${reasons[0]}`)));
    lines.push('', '## Guidance read', '');
    lines.push(...(Object.keys(card.guidance).length === 0
        ? ['None reported.']
        : Object.entries(card.guidance).sort(([, a], [, b]) => b - a).map(([file, times]) => `- ${file}: ${times} ${times === 1 ? 'task' : 'tasks'}`)));

    if (card.guidanceUnread !== null) {
        const { runs, files } = card.guidanceUnread;

        lines.push('', `## Guidance no task read in ${runs === 1 ? 'this run' : `the last ${runs} runs`}`, '');

        if (files.length === 0) {
            lines.push('None.');
        }

        for (const folder of new Set(files.map((file) => file.split('/')[0] ?? ''))) {
            const names = files.filter((file) => file.startsWith(`${folder}/`)).map((file) => file.slice(folder.length + 1).replace(/\.md$/, ''));

            lines.push(`- ${folder} (${names.length}): ${names.join(', ')}`);
        }
    }

    lines.push('', '## Guidance listed but not opened', '');
    lines.push(...(card.guidanceNotOpened.length === 0
        ? ['None. Every guidance file that a result listed was named by a read or a command in that task\'s session.']
        : card.guidanceNotOpened.map(({ task, files }) => `- ${task}: ${files.join(', ')}`)));
    lines.push('', "## Tests rerun on the task's start commit", '');
    lines.push(...(card.proofs.length === 0
        ? ['None rerun.']
        : card.proofs.map((proof) => `- ${proof.task}, ${proof.subject} ${proof.id}: ${proofText(proof)}`)));
    lines.push('', "## Follow-ups outside the tasks' scope", '');
    lines.push(...(card.followUps.length === 0 ? ['None reported.'] : card.followUps.map(({ task, note }) => `- ${note} (${task})`)));
    lines.push('', '## Requirements traced to passing tests', '');
    lines.push(card.requirementsTraced === null
        ? "Not traced: the repository's ladstack.json has no requirementTests."
        : (card.requirementsTraced.length === 0 ? 'None.' : card.requirementsTraced.join(', ')), '');

    return lines.join('\n');
}
