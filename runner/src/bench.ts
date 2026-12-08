import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RepositoryConfig } from './config.ts';
import { Git } from './git.ts';
import { locationRefs } from './origins.ts';
import { findProfile } from './profiles.ts';
import type { AgentSettings } from './profiles.ts';
import type { Domain, Lens, PunchList, Source } from './punch-list.ts';
import { buildScorecard } from './report.ts';
import type { ReviewFinding } from './result.ts';
import { runTask } from './run.ts';
import type { RunContext } from './run.ts';
import { benchShape, describeSchemaErrors } from './schemas.ts';
import { newRunId, repositoryStateDirectory, RunStore } from './state.ts';
import type { PunchListRun, RunState, TaskRun } from './state.ts';

/** A place of a known defect at a case's to commit: a file, and its first and last line, or no lines to match on the file alone. */
export interface BenchPlace {
    path: string;
    lines?: [number, number];
}

/** A defect that is known to be in a case's commits. */
export interface BenchDefect {
    id: string;
    /** Where the defect is. A finding that names one of these places matches it. */
    places: BenchPlace[];
    severity: ReviewFinding['severity'];
    title: string;
}

/** A commit range with known defects. lad bench runs one closing audit on it. */
export interface BenchCase {
    id: string;
    title: string;
    goal: string;
    from: string;
    to: string;
    lenses?: Lens[];
    sieves?: string[];
    domains?: Domain[];
    readFirst?: Source[];
    expected: BenchDefect[];
}

export interface BenchFile {
    cases: BenchCase[];
}

/** What one audit of a case found, against the defects the case lists. */
export interface CaseScore {
    case: string;
    profile: string;
    effort: string;
    /** done, or why the audit did not finish: the run's status and reason. */
    outcome: string;
    found: { defect: string; finding: string; severity: ReviewFinding['severity'] }[];
    missed: BenchDefect[];
    /** The findings that match no known defect. A person decides whether each one is real. */
    other: { id: string; severity: ReviewFinding['severity']; title: string; location: string }[];
    seconds: number | null;
    costUsd: number | null;
    estimatedUsd: number | null;
    /** The bench run's state folder, which holds its events, transcript, and result. */
    directory: string;
}

/** How many lines outside a defect's range a finding may name and still match it. */
const slack = 3;

/** Reads and checks a bench file. */
export function readBenchFile(file: string): { bench: BenchFile | null; problems: string[] } {
    let value: unknown;

    try {
        value = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        return { bench: null, problems: [`${file} isn't readable JSON: ${(error as Error).message}`] };
    }

    if (!benchShape(value)) {
        return { bench: null, problems: describeSchemaErrors(benchShape.errors, (pointer) => (pointer === '' ? 'bench' : `bench${pointer}`)) };
    }

    const bench = value as BenchFile;
    const ids = bench.cases.map((entry) => entry.id);
    const repeated = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];

    return { bench, problems: repeated.length === 0 ? [] : [`bench.cases: ${repeated.join(', ')} is the id of more than one case`] };
}

/** Whether a finding names a place of a known defect: the same file, and a line within its range when the place gives one. */
function matches(defect: BenchDefect, finding: ReviewFinding): boolean {
    const refs = locationRefs(finding.location);

    return defect.places.some((place) => {
        const sameFile = (path: string): boolean => path === place.path || place.path.endsWith(`/${path}`);

        if (place.lines === undefined) {
            // A location such as "Rules::check" names the file's class, and no file.
            const name = (place.path.split('/').at(-1) ?? '').replace(/\.[^.]+$/, '');
            const namesClass = name !== '' && new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`).test(finding.location);

            return refs.some((ref) => sameFile(ref.path)) || finding.location.includes(place.path) || namesClass;
        }

        const [first, last] = place.lines;

        return refs.some((ref) => sameFile(ref.path) && ref.line >= first - slack && ref.line <= last + slack);
    });
}

/**
 * Compares an audit's findings with a case's known defects. A known defect is found when at least one finding names
 * it; each finding counts for one defect at most. The findings that name no known defect are listed for a person to
 * judge: some are real defects that the case doesn't list.
 */
export function scoreFindings(expected: BenchDefect[], findings: ReviewFinding[]): Pick<CaseScore, 'found' | 'missed' | 'other'> {
    const used = new Set<number>();
    const found: CaseScore['found'] = [];
    const missed: BenchDefect[] = [];

    for (const defect of expected) {
        const index = findings.findIndex((finding, position) => !used.has(position) && matches(defect, finding));

        if (index === -1) {
            missed.push(defect);
            continue;
        }

        used.add(index);
        found.push({ defect: defect.id, finding: findings[index]!.id ?? `#${index + 1}`, severity: findings[index]!.severity });
    }

    const other = findings.flatMap((finding, index) => (used.has(index) ? [] : [{ id: finding.id ?? `#${index + 1}`, severity: finding.severity, title: finding.title, location: finding.location }]));

    return { found, missed, other };
}

/**
 * The punch list that a bench case runs: the case's commits as one finished task, then a closing audit of them, and the
 * remediation that a closing audit pairs with, which the bench never runs.
 */
export function benchPunchList(entry: BenchCase): PunchList {
    return {
        schemaVersion: 1,
        id: `bench-${entry.id}`,
        kind: 'bugfix',
        title: entry.title,
        goal: entry.goal,
        authority: [],
        ...(entry.readFirst === undefined ? {} : { readFirst: entry.readFirst }),
        tasks: [
            { id: 'work', title: entry.title, mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: entry.goal, steps: ['The commits under audit did this work.'], outcomes: [entry.goal] },
            {
                id: 'audit',
                title: `Audit: ${entry.title}`,
                mode: 'CLOSING_AUDIT',
                allowed: 'read-only',
                goal: 'A closing audit found every defect in the work at or above the reporting threshold, and changed no code.',
                ...(entry.lenses === undefined ? {} : { lenses: entry.lenses }),
                ...(entry.sieves === undefined ? {} : { sieves: entry.sieves }),
                ...(entry.domains === undefined ? {} : { domains: entry.domains }),
                steps: ['Audit the commits that the prompt names, and change no file.'],
                outcomes: ['Each confirmed defect is a finding with how to make it occur.'],
            },
            { id: 'remediation', title: 'Fix what the audit found', mode: 'REMEDIATION', allowed: 'code', goal: 'Not run by lad bench.', steps: ['Not run.'], outcomes: ['Not run.'] },
        ],
    } as PunchList;
}

function benchTaskRun(id: string, settings: AgentSettings): TaskRun {
    return {
        id, ...settings, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
    };
}

/**
 * Runs one closing audit on a case's commits and scores it. The repository moves to the case's to commit with no
 * branch for the audit, and back to its branch after it. The bench run has its own state folder, so it is never the
 * repository's latest run and adds nothing to its notes ledger.
 *
 * @param base The context of the turn without its store and git: the repository, its config, the output, and drivers
 *   for tests. The bench adds its store and git to this object, so a Ctrl-C that sets base.interrupted stops the turn.
 * @param programs The full path of each program, as lad bench's preflight found it.
 */
export async function runBenchCase(entry: BenchCase, settings: AgentSettings, base: Omit<RunContext, 'store' | 'git'>, programs: Record<string, string> = {}): Promise<CaseScore> {
    const git = new Git(base.root);
    const branch = git.currentBranch();
    const from = git.resolve(entry.from);
    const to = git.resolve(entry.to);

    if (branch === '' || git.dirtyPaths().length > 0) {
        throw new Error('the repository must be clean and on a branch, so that lad bench can return to it');
    }

    if (!git.isAncestor(from, to) || from === to) {
        throw new Error(`case ${entry.id}: ${entry.from} must be an earlier commit of ${entry.to}`);
    }

    const store = RunStore.reserve(base.root, new Date(), join(repositoryStateDirectory(base.root), 'bench'), entry.id);
    const runId = store.runId;
    const punchList = benchPunchList(entry);
    const text = `${JSON.stringify(punchList, null, 2)}\n`;
    const file = join(store.directory, 'punchlist.json');

    writeFileSync(file, text);

    const placeholderProfile = findProfile(settings.profile)?.vendor === 'anthropic' ? 'openai-gpt-6.2-astra' : 'anthropic-opus-5.5';
    const placeholderSettings: AgentSettings = { ...settings, profile: placeholderProfile };
    const work = { ...benchTaskRun('work', placeholderSettings), status: 'done' as const, startCommit: from, endCommit: to };
    const run: PunchListRun = {
        file, digest: createHash('sha256').update(text).digest('hex'), id: punchList.id, occurrence: 0, branch: `HEAD at ${to.slice(0, 12)}`, base: from.slice(0, 12), after: 'hold', status: 'running',
        tasks: [work, benchTaskRun('audit', settings), benchTaskRun('remediation', placeholderSettings)],
    };
    const state: RunState = { runId, repository: base.root, createdAt: new Date().toISOString(), status: 'running', reason: null, punchLists: [run], programs };
    const context = Object.assign(base, { store, git }) as RunContext;

    store.save(state);
    store.event({ type: 'bench.started', occurrence: 0, case: entry.id, from, to, profile: settings.profile, effort: settings.effort });
    base.print(`\n▶ bench ${entry.id}: ${entry.title} (${from.slice(0, 8)}..${to.slice(0, 8)}) on ${settings.profile} at ${settings.effort}`);
    git.detachAt(to);

    let done: boolean;

    try {
        done = await runTask(state, run, punchList, punchList.tasks[1]!, run.tasks[1]!, context);
    } finally {
        if (git.dirtyPaths().length === 0) {
            git.switchTo(branch);
        } else {
            base.print(`  ! the tree has changes after the audit, so the repository stays at ${to.slice(0, 8)} with no branch. Look at the changes, clean the tree, and run git switch ${branch}.`);
        }
    }

    const audit = run.tasks[1]!;
    const card = buildScorecard(state, store.events(), [], false, undefined, { storeDirectory: store.directory, repositoryRoot: store.repository });
    const score = card.tasks.find((task) => (task.occurrence ?? 0) === 0 && task.task === 'audit');
    const result: CaseScore = {
        case: entry.id,
        profile: settings.profile,
        effort: settings.effort,
        outcome: done ? 'done' : `${state.status}: ${state.reason ?? 'no reason given'}`,
        ...scoreFindings(entry.expected, audit.result?.findings ?? []),
        seconds: score?.seconds ?? null,
        costUsd: score?.costUsd ?? null,
        estimatedUsd: score?.estimatedUsd ?? null,
        directory: store.directory,
    };

    writeFileSync(join(store.directory, 'bench.json'), `${JSON.stringify(result, null, 2)}\n`);
    store.event({ type: 'bench.scored', case: entry.id, found: result.found.length, missed: result.missed.length, other: result.other.length });

    return result;
}

function minutes(seconds: number | null): string {
    return seconds === null ? '-' : `${Math.round(seconds / 60)}m`;
}

function cost(score: CaseScore): string {
    if (score.costUsd !== null) return `$${score.costUsd.toFixed(2)}`;

    return score.estimatedUsd === null ? '-' : `about $${score.estimatedUsd.toFixed(2)}`;
}

/** The bench report: one line per case, then each case's missed defects and other findings. */
export function renderBench(scores: CaseScore[]): string {
    const expected = scores.reduce((sum, score) => sum + score.found.length + score.missed.length, 0);
    const found = scores.reduce((sum, score) => sum + score.found.length, 0);
    const lines = [
        '# Audit bench',
        '',
        `Found ${found} of ${expected} known defects${expected === 0 ? '' : ` (${Math.round((found / expected) * 100)}%)`}. A finding matches a known defect when it names the same file and a line within ${slack} lines of the defect.`,
        '',
        '| Case | Profile | Outcome | Found | Missed | Other findings | Time | Cost |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
        ...scores.map((score) => `| ${score.case} | ${score.profile} at ${score.effort} | ${score.outcome === 'done' ? 'done' : 'did not finish'} | ${score.found.length} of ${score.found.length + score.missed.length} | ${score.missed.map((defect) => defect.id).join(', ') || '-'} | ${score.other.length} | ${minutes(score.seconds)} | ${cost(score)} |`),
    ];

    for (const score of scores) {
        lines.push('', `## ${score.case}`, '');

        if (score.outcome !== 'done') lines.push(`The audit did not finish: ${score.outcome}`, '');

        lines.push(...(score.found.length === 0 ? [] : score.found.map((entry) => `- Found ${entry.defect} as ${entry.finding} (${entry.severity}).`)));
        lines.push(...score.missed.map((defect) => `- **Missed** ${defect.id} (${defect.severity}): ${defect.title} (${defect.places.map((place) => `${place.path}${place.lines === undefined ? '' : `:${place.lines[0]}-${place.lines[1]}`}`).join('; ')})`));
        lines.push(...score.other.map((finding) => `- Other: ${finding.id} (${finding.severity}): ${finding.title} (${finding.location}). A person decides whether it is real.`));
        lines.push('', `State: ${score.directory}`);
    }

    return `${lines.join('\n')}\n`;
}
