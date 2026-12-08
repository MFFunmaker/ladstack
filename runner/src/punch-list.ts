import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { mentionedDomains } from './guidance.ts';
import { findProfile, profileIds, resolveSettings, settingsProblems } from './profiles.ts';
import type { AgentSettings, OpenWeightsConfig, QualificationRecord, SettingsLayer } from './profiles.ts';
import { describeSchemaErrors, punchListShape, punchListV2Shape } from './schemas.ts';

export type Kind = 'feature' | 'bugfix' | 'hotfix' | 'chore';
export type After = 'merge' | 'pause' | 'hold';
export type Allowed = 'read-only' | 'planning' | 'tests' | 'code';
export type Mode =
    | 'FEATURE_IMPLEMENTATION'
    | 'BUG_FIX'
    | 'FEATURE_HARDENING'
    | 'MIGRATION_SCHEMA_CHANGE'
    | 'REVIEW_AND_FIX'
    | 'POST_REVIEW'
    | 'AUDIT_BRIEF'
    | 'CLOSING_AUDIT'
    | 'REMEDIATION'
    | 'AUDIT'
    | 'SPEC_WRITING'
    | 'SPEC_TO_PUNCHLIST'
    | 'NOTES_TO_PUNCHLIST'
    | 'NOTES_REVIEW';
export type Lens =
    | 'ARCHITECTURE'
    | 'DDD'
    | 'DEPENDENCIES'
    | 'EXECUTION_PATH'
    | 'INTERFACE_USABILITY'
    | 'NAMING'
    | 'PERFORMANCE'
    | 'RESOURCE_LIFECYCLE'
    | 'SCHEMA_MIGRATION'
    | 'SECURITY'
    | 'TEST_PROOF';

/** A subject where an error costs money or breaks a rule: a file in guidance/domains. */
export type Domain = 'TIME' | 'MONEY' | 'ACCESS' | 'PERSONAL_DATA';

/** What a task does not do when a word of a domain is in its text and the domain does not apply. It ends the warning that asks for the task's domains. */
const outsideDomain = {
    TIME: 'computes and stores no time',
    MONEY: 'computes and stores no money or paid time',
    ACCESS: 'changes no sign-in, session, token, role, or permission code',
    PERSONAL_DATA: 'collects, stores, shows, sends, and deletes no data about a person',
} satisfies Record<Domain, string>;

/** Text, or text with one level of sub-items. */
export type Point = string | { text: string; items: string[] };

export interface AuthoritySource {
    path: string;
    governs: string;
    version?: string;
    note?: string;
}

export interface PunchListDependency {
    punchList: string;
    condition?: string;
}

export interface Source {
    path: string;
    sections?: string[];
    role: 'authoritative' | 'reference';
    note?: string;
}

export interface Package {
    manager: 'composer' | 'npm';
    name: string;
    constraint: string;
    why: string;
}

export interface Requirement {
    id: string;
    summary?: string;
    severity?: 'critical' | 'high' | 'medium' | 'low';
    status: 'covered' | 'deferred' | 'rejected';
    reason?: string;
}

export interface Decision {
    id: string;
    title?: string;
    decision: string;
    details?: Point[];
    rationale?: string;
    basis?: 'owner' | 'default';
    date?: string;
    source?: string;
}

export interface OpenQuestion {
    id: string;
    question: string;
    default?: string;
    recommendation?: string;
    blocks?: string[];
}

export interface Assumption {
    premise: string;
    verifyFirst: boolean;
}

export interface TaskObligation {
    id: string;
    sourcePointer: string;
    claim: string;
    kind: 'behavior' | 'structure' | 'judgment';
    checkIds: string[];
}

export interface Task {
    id: string;
    title: string;
    mode: Mode;
    lenses?: Lens[];
    /** Sieve names from guidance/sieves. The schema holds the list, and scripts/check-guidance.mjs keeps it equal to the files. */
    sieves?: string[];
    /** Domain names from guidance/domains, such as TIME and ACCESS. */
    domains?: Domain[];
    profile?: string;
    /** The main agent's effort. */
    effort?: string;
    /** What this task's subagents use. */
    subagents?: SubagentChoice;
    dependsOn?: string[];
    goal?: string;
    context?: string;
    readFirst?: Source[];
    assumptions?: Assumption[];
    allowed: Allowed;
    askBefore?: string[];
    inScope?: string[];
    outOfScope?: string[];
    /** Path patterns this task must not change, added to the repository's frozen list. */
    frozen?: string[];
    /** Path patterns from the repository's frozen list that this task may change. */
    unfreeze?: string[];
    blastRadius?: string;
    covers?: string[];
    /** Closed v2 task obligations compiled alongside requirements and step clauses (PL-1 R-1). */
    obligations?: TaskObligation[];
    /** Whether the tagged tests must fail on the task's start commit. Absent: true for BUG_FIX, false otherwise. */
    proveFirst?: boolean;
    steps: Point[];
    outcomes: string[];
    checks?: string[];
    stopIf?: string[];
}

/** The model and effort of the agents a main agent starts. An absent field means the main agent's. */
export interface SubagentChoice {
    profile?: string;
    effort?: string;
}

export interface PunchList {
    $schema?: string;
    schemaVersion: 1 | 2;
    id: string;
    kind: Kind;
    after?: After;
    /** A punch list that fixes notes or findings from earlier runs: one audit pair ends it, also when a task names a domain. */
    followUp?: boolean;
    title: string;
    goal: string;
    why?: string;
    authority: AuthoritySource[];
    dependsOn?: PunchListDependency[];
    currentState?: string[];
    readFirst?: Source[];
    deliverables?: string[];
    artifacts?: string[];
    guardrails?: string[];
    dependencies?: Package[];
    requirements?: Requirement[];
    decisions?: Decision[];
    openQuestions?: OpenQuestion[];
    defaults?: { profile?: string; effort?: string; subagents?: SubagentChoice; checks?: string[] };
    tasks: Task[];
    blindspots?: string[];
    verification?: string[];
    done?: string[];
    notRequired?: string[];
}

/**
 * `error`: the punch list is invalid. `blocker`: it is valid but cannot run yet.
 * `warning`: worth knowing, never stops a run.
 */
export type Severity = 'error' | 'blocker' | 'warning';

export interface Finding {
    severity: Severity;
    where: string;
    message: string;
}

export interface ValidationReport {
    digest: string;
    punchList: PunchList | null;
    findings: Finding[];
}

export interface ValidationOptions {
    /** When given, every path the punch list names is checked against this directory. */
    repositoryRoot?: string;
    /** The repository's default profile, for tasks and defaults that name none. */
    defaultProfile?: string;
    /** The repository's other default settings, from ladstack.json. */
    repository?: SettingsLayer;
    /** The settings that lad run names. They replace the punch list's defaults and the repository's, not a task's own. */
    commandLine?: SettingsLayer;
    /** Optional trusted open-weights repository configuration for resolving endpoint profiles (PL-2 R-1). */
    openWeights?: OpenWeightsConfig | null;
    /** Optional trusted qualification records keyed by binding name for endpoint admission (PL-2 R-1). */
    qualifications?: Readonly<Record<string, QualificationRecord>>;
}

/** One source's settings as a layer. */
function layer(source: { profile?: string; effort?: string; subagents?: SubagentChoice } | undefined): SettingsLayer {
    return { profile: source?.profile, effort: source?.effort, subagentProfile: source?.subagents?.profile, subagentEffort: source?.subagents?.effort };
}

/**
 * The settings a task runs with. For each field the first source that names it wins, in this
 * order: the task, the command line, the punch list's defaults, the repository.
 */
export function taskSettings(
    punchList: Pick<PunchList, 'defaults'>,
    task: Task,
    commandLine: SettingsLayer = {},
    repository: SettingsLayer = {},
    endpointContext?: {
        openWeights?: OpenWeightsConfig | null;
        qualifications?: Readonly<Record<string, QualificationRecord>>;
    },
): AgentSettings {
    return resolveSettings([layer(task), commandLine, layer(punchList.defaults), repository], endpointContext);
}

export function branchName(punchList: Pick<PunchList, 'kind' | 'id'>): string {
    return `${punchList.kind}/${punchList.id}`;
}

export function effectiveAfter(punchList: Pick<PunchList, 'kind' | 'after'>): After {
    return punchList.kind === 'hotfix' ? 'hold' : (punchList.after ?? 'merge');
}

/** The only task besides the closing review may leave its goal to the punch list. */
export function taskGoal(punchList: Pick<PunchList, 'goal'>, task: Pick<Task, 'goal'>): string {
    return task.goal ?? punchList.goal;
}

/**
 * Whether the runner runs the task's tagged tests on its start commit, where they must fail.
 * A bug fix does unless the task says otherwise; another mode does only when the task asks.
 */
export function provesFirst(task: Pick<Task, 'mode' | 'covers' | 'proveFirst'>): boolean {
    return (task.proveFirst ?? task.mode === 'BUG_FIX') && (task.covers ?? []).length > 0;
}

export function isRunnable(report: ValidationReport): boolean {
    return report.punchList !== null && !report.findings.some((finding) => finding.severity !== 'warning');
}

export function validatePunchListText(text: string, options: ValidationOptions = {}): ValidationReport {
    const digest = createHash('sha256').update(text).digest('hex');
    let document: unknown;

    try {
        document = JSON.parse(text);
    } catch (error) {
        return { digest, punchList: null, findings: [{ severity: 'error', where: 'file', message: `not valid JSON: ${(error as Error).message}` }] };
    }

    const isV2 = document !== null && typeof document === 'object' && (document as { schemaVersion?: unknown }).schemaVersion === 2;
    const validator = isV2 ? punchListV2Shape : punchListShape;

    if (!validator(document)) {
        const describe = pointerDescriber(document);
        const findings = describeSchemaErrors(validator.errors, describe).map((line): Finding => {
            const separator = line.indexOf(': ');

            return { severity: 'error', where: line.slice(0, separator), message: line.slice(separator + 2) };
        });

        return { digest, punchList: null, findings };
    }

    const punchList = document as PunchList;
    const obligationFindings: Finding[] = [];
    const seenObligationIds = new Set<string>();
    const reqIds = new Set((punchList.requirements ?? []).map((req) => req.id));

    for (const task of punchList.tasks) {
        for (const obl of task.obligations ?? []) {
            if (seenObligationIds.has(obl.id)) {
                obligationFindings.push({
                    severity: 'error',
                    where: `task "${task.id}".obligations`,
                    message: `duplicate obligation id "${obl.id}"`,
                });
            } else {
                seenObligationIds.add(obl.id);
            }

            if (reqIds.has(obl.id)) {
                obligationFindings.push({
                    severity: 'error',
                    where: `task "${task.id}".obligations`,
                    message: `obligation id "${obl.id}" collides with a requirement id`,
                });
            }
        }
    }

    return {
        digest,
        punchList,
        findings: [...obligationFindings, ...semanticFindings(punchList, options), ...reviewFindings(punchList, options), ...pathFindings(punchList, options)],
    };
}

/**
 * The rules JSON Schema cannot express: references between parts of the document.
 */
function semanticFindings(punchList: PunchList, options: ValidationOptions): Finding[] {
    const findings: Finding[] = [];
    const error = (where: string, message: string): void => {
        findings.push({ severity: 'error', where, message });
    };

    // A task that names its domains, even none ([]), was planned with them in mind, so only a task without the field is warned.
    punchList.tasks.forEach((task, index) => {
        if (task.domains !== undefined) return;

        for (const { domain, word } of mentionedDomains(JSON.stringify([task.title, task.goal, task.context, task.steps, task.outcomes]))) {
            findings.push({
                severity: 'warning',
                where: `${taskLabel(task, index)}.domains`,
                message: `the task mentions "${word}", so the ${domain} domain may apply; list the domains that apply in domains, or [] when the task ${(outsideDomain as Record<string, string>)[domain] ?? 'does no work in that domain'}`,
            });
        }
    });

    duplicateIds(punchList.tasks.map((task) => task.id), 'tasks', error);
    duplicateIds((punchList.decisions ?? []).map((decision) => decision.id), 'decisions', error);
    duplicateIds((punchList.openQuestions ?? []).map((question) => question.id), 'openQuestions', error);
    duplicateIds((punchList.requirements ?? []).map((requirement) => requirement.id), 'requirements', error);

    const taskPosition = new Map(punchList.tasks.map((task, index) => [task.id, index]));
    const onlyBuildTask = punchList.tasks.slice(1).every((task) => tailModes.has(task.mode));

    if (punchList.defaults?.profile !== undefined && findProfile(punchList.defaults.profile) === undefined) {
        error('defaults.profile', unknownProfile(punchList.defaults.profile));
    }

    punchList.tasks.forEach((task, index) => {
        const where = taskLabel(task, index);

        if (task.goal === undefined && !(index === 0 && onlyBuildTask)) {
            error(`${where}.goal`, "is required unless this is the punch list's only task besides the closing review");
        }

        if (task.profile !== undefined && findProfile(task.profile) === undefined) {
            error(`${where}.profile`, unknownProfile(task.profile));
        }

        const endpointContext = (options.openWeights !== undefined || options.qualifications !== undefined)
            ? { openWeights: options.openWeights, qualifications: options.qualifications }
            : undefined;
        const settings = taskSettings(punchList, task, options.commandLine, { profile: options.defaultProfile, ...options.repository }, endpointContext);

        if (findProfile(settings.profile) !== undefined) {
            for (const problem of settingsProblems(settings, endpointContext)) {
                error(where, problem);
            }
        }

        for (const dependency of task.dependsOn ?? []) {
            const position = taskPosition.get(dependency);

            if (position === undefined) {
                error(`${where}.dependsOn`, `names unknown task "${dependency}"`);
            } else if (position >= index) {
                error(`${where}.dependsOn`, `names "${dependency}", which does not come before it; tasks run in order`);
            }
        }

        if (task.proveFirst === true && (task.covers ?? []).length === 0) {
            error(`${where}.proveFirst`, 'needs covers: the runner runs the tests tagged with those requirement IDs on the start commit');
        }

        if (task.allowed === 'read-only' && provesFirst(task)) {
            error(`${where}.proveFirst`, 'a read-only task cannot require a start-commit red/green proof for covered requirements');
        }

        for (const pattern of task.unfreeze ?? []) {
            findings.push({ severity: 'warning', where: `${where}.unfreeze`, message: `lets the task change "${pattern}", which is frozen for every other task` });
        }

        const changesCode = task.allowed === 'code' || task.allowed === 'tests';
        const hasChecks = (task.checks ?? []).length > 0 || (punchList.defaults?.checks ?? []).length > 0;

        if (changesCode && !hasChecks) {
            error(`${where}.checks`, `a task allowed to change ${task.allowed} needs checks, here or in defaults.checks`);
        }
    });

    (punchList.openQuestions ?? []).forEach((question, index) => {
        const where = `openQuestions[${index}] (${question.id})`;
        const blocked = question.blocks ?? [];

        for (const taskId of blocked) {
            if (!taskPosition.has(taskId)) {
                error(`${where}.blocks`, `names unknown task "${taskId}"`);
            }
        }

        if (blocked.length > 0) {
            findings.push({
                severity: 'blocker',
                where,
                message: `blocks ${blocked.join(', ')} until answered; move it to decisions with your answer`,
            });
        }
    });

    findings.push(...requirementFindings(punchList));

    return findings;
}

function unknownProfile(id: string): string {
    return `names unknown profile "${id}"; the profiles are ${profileIds().join(', ')}`;
}

/** The modes of the tasks that end a punch list: the reviews, and the fixes of what they found. */
export const tailModes: ReadonlySet<Mode> = new Set<Mode>(['REVIEW_AND_FIX', 'POST_REVIEW', 'CLOSING_AUDIT', 'REMEDIATION']);

/**
 * One task of the punch list's review tail.
 * - review: a REVIEW_AND_FIX task. It finds defects in the punch list's work and fixes them.
 * - post-review: a POST_REVIEW task right after the review. It checks the review's own fixes.
 * - audit: a CLOSING_AUDIT task. It finds defects and changes no code. The first audit checks the punch list's work;
 *   a later one checks the fixes of the remediation before it.
 * - remediation: a REMEDIATION task right after an audit. It confirms the audit's findings and fixes the confirmed ones.
 */
export interface TailStep {
    index: number;
    id: string;
    role: 'review' | 'post-review' | 'audit' | 'remediation';
    /** The tail task whose commits this one checks, or whose findings it fixes; null for the first review or audit. */
    of: string | null;
}

/**
 * The tasks that end the punch list and review its work, in order. There are two forms:
 * - a REVIEW_AND_FIX task that is last, or that is right before a POST_REVIEW task that is last;
 * - one or more pairs of a CLOSING_AUDIT task and a REMEDIATION task, at the end.
 * Empty when the punch list ends in neither form.
 */
export function reviewSteps(punchList: PunchList): TailStep[] {
    const tasks = punchList.tasks;
    const last = tasks.length - 1;
    const step = (index: number, role: TailStep['role'], of: string | null): TailStep => ({ index, id: tasks[index]!.id, role, of });

    let start = tasks.length;

    while (start >= 2 && tasks[start - 1]?.mode === 'REMEDIATION' && tasks[start - 2]?.mode === 'CLOSING_AUDIT') {
        start -= 2;
    }

    // Before the audit pairs, or alone: a closing review, and the post-review that may follow it. The first audit
    // then checks the last of their fixes, as when a held run is extended with audit pairs.
    const end = start - 1;
    const steps: TailStep[] = tasks[end]?.mode === 'REVIEW_AND_FIX'
        ? [step(end, 'review', null)]
        : tasks[end]?.mode === 'POST_REVIEW' && tasks[end - 1]?.mode === 'REVIEW_AND_FIX'
            ? [step(end - 1, 'review', null), step(end, 'post-review', tasks[end - 1]!.id)]
            : [];

    for (let index = start; index < tasks.length; index += 2) {
        steps.push(step(index, 'audit', steps.at(-1)?.id ?? null));
        steps.push(step(index + 1, 'remediation', tasks[index]!.id));
    }

    return steps;
}

/** Whether the task's playbook has the agent report the defects it fixed, each with the test that proves the fix. */
export function reportsFixedFindings(task: Pick<Task, 'mode'>): boolean {
    return task.mode === 'REVIEW_AND_FIX' || task.mode === 'POST_REVIEW' || task.mode === 'REMEDIATION' || task.mode === 'FEATURE_HARDENING';
}

/**
 * Whether every task of the punch list is read-only. Such a punch list runs on its base branch with no branch of its
 * own, because it has nothing to merge, and the runner refuses a commit from each of its tasks.
 */
export function changesNothing(punchList: Pick<PunchList, 'tasks'>): boolean {
    return punchList.tasks.length > 0 && punchList.tasks.every((task) => task.allowed === 'read-only');
}

/** The ID of the first task that reviews the punch list's work: the closing review, or the first closing audit. */
export function closingReviewId(punchList: PunchList): string | null {
    return reviewSteps(punchList)[0]?.id ?? null;
}

/**
 * The task that writes the audit brief: an AUDIT_BRIEF task right before the first closing audit. It reads the
 * finished code and writes, for each requirement, where the code implements it and how it could be false. The first
 * audit starts from that brief. null when the punch list has none.
 */
export function auditBriefTask(punchList: PunchList): Task | null {
    const first = reviewSteps(punchList).find((step) => step.role === 'audit');
    const before = first === undefined ? undefined : punchList.tasks[first.index - 1];

    return first !== undefined && first.of === null && before?.mode === 'AUDIT_BRIEF' ? before : null;
}

/** The ID of the first closing audit when it audits the punch list's work, and not a review's fixes; else null. */
export function firstAuditId(punchList: PunchList): string | null {
    const first = reviewSteps(punchList).find((step) => step.role === 'audit');

    return first !== undefined && first.of === null ? first.id : null;
}

/** The requirements that a task of the punch list delivers, in the punch list's order. */
export function coveredRequirements(punchList: PunchList): Requirement[] {
    return (punchList.requirements ?? []).filter((requirement) => requirement.status === 'covered');
}

/** The tasks that change code or tests before the review tail and the audit brief: the work that an audit checks. */
export function buildTasks(punchList: PunchList): Task[] {
    const tail = new Set(reviewSteps(punchList).map((step) => step.index));

    return punchList.tasks.filter((task, index) => !tail.has(index) && (task.allowed === 'code' || task.allowed === 'tests'));
}

/**
 * The IDs of the punch list's review tail, with the audit brief before it. A change of model for every task leaves
 * their models as they are.
 */
export function tailIds(punchList: PunchList): string[] {
    const brief = auditBriefTask(punchList);

    return [...(brief === null ? [] : [brief.id]), ...reviewSteps(punchList).map((step) => step.id)];
}

const roleNames: Record<TailStep['role'], string> = { review: 'the closing review', 'post-review': 'the post-review', audit: 'the closing audit', remediation: 'the remediation' };

/**
 * Where a tail task would run on the vendor of the work it checks, or an audit brief on the vendor of its audit. The first review or audit must come from a vendor
 * that built no task, a post-review or a later audit from another vendor than the fixes it checks, and a remediation
 * from another vendor than the audit whose findings it fixes, so that the vendor that finds a defect does not fix it.
 *
 * @param profileOf The profile each task runs on.
 */
function tailVendorProblems(punchList: PunchList, profileOf: (task: Task) => string | undefined): { index: number; message: string }[] {
    const steps = reviewSteps(punchList);
    const problems: { index: number; message: string }[] = [];
    const brief = auditBriefTask(punchList);

    // The brief and the audit are two looks at the same code, so they come from two vendors.
    if (brief !== null) {
        const index = punchList.tasks.indexOf(brief);
        const mine = findProfile(profileOf(brief) ?? '');
        const theirs = findProfile(profileOf(punchList.tasks[index + 1]!) ?? '');

        if (mine !== undefined && theirs !== undefined && mine.vendor === theirs.vendor) {
            problems.push({ index, message: 'the audit brief, ' + brief.id + ', would run on ' + mine.id + ', which is from ' + mine.vendor + ", like the audit's " + theirs.id + '; a second vendor writes the questions that the auditor answers' });
        }
    }

    for (const step of steps) {
        const task = punchList.tasks[step.index]!;
        const mine = findProfile(profileOf(task) ?? '');

        if (mine === undefined) {
            continue;
        }

        const others = step.of === null
            ? punchList.tasks.filter((other, index) => index < steps[0]!.index && (other.allowed === 'code' || other.allowed === 'tests'))
            : punchList.tasks.filter((other) => other.id === step.of);
        const checked = steps.find((entry) => entry.id === step.of);
        const reason = checked === undefined
            ? 'a second vendor reviews the work'
            : step.role === 'remediation'
                ? 'the vendor that finds the defects does not fix them'
                : step.role === 'post-review'
                    ? "another vendor reviews the closing review's fixes"
                    : `another vendor audits ${roleNames[checked.role]}'s fixes`;

        for (const other of others) {
            const theirs = findProfile(profileOf(other) ?? '');

            if (theirs !== undefined && theirs.vendor === mine.vendor) {
                const owner = checked === undefined ? other.id : roleNames[checked.role];

                problems.push({ index: step.index, message: `${roleNames[step.role]}, ${task.id}, would run on ${mine.id}, which is from ${mine.vendor}, like ${owner}'s ${theirs.id}; ${reason}` });
                break;
            }
        }
    }

    return problems;
}

/**
 * Why a change of profiles during a run breaks the rule that another vendor checks each piece of work, or null when
 * it doesn't.
 *
 * @param profileOf The profile each task would run on after the change.
 */
export function sameVendorReview(punchList: PunchList, profileOf: (task: Task) => string | undefined): string | null {
    return tailVendorProblems(punchList, profileOf)[0]?.message ?? null;
}

/**
 * Validates the complete effective vendor independence graph AND the 3-pair audit cap using live
 * `TaskRun.profile` assignments (catching `lad set` + `lad extend` collisions and resumed legacy
 * 4-pair tails) (AU-33).
 */
export function effectiveVendorGraphProblem(
    punchList: PunchList,
    tasks: readonly { id: string; profile: string; repairJobId?: string; repairVerifyOf?: string }[],
    options: { defaultProfile?: string; repository?: SettingsLayer } = {},
): string | null {
    const steps = reviewSteps(punchList);
    const audits = steps.filter((step) => step.role === 'audit');

    if (audits.length > 3) {
        return `at most 3 CLOSING_AUDIT/REMEDIATION pairs are allowed (found ${audits.length}); use a separately authorized repair job or operator hold beyond three pairs`;
    }

    const liveProfiles = new Map(tasks.map((entry) => [entry.id, entry.profile]));
    const baseProblem = sameVendorReview(
        punchList,
        (task) => liveProfiles.get(task.id) ?? taskSettings(punchList, task, {}, { profile: options.defaultProfile, ...options.repository }).profile,
    );

    if (baseProblem !== null) {
        return baseProblem;
    }

    // AU-33 / AU-53: Enforce vendor independence on EVERY generated repair-verifier edge as well.
    for (const verifyTask of tasks) {
        if (verifyTask.repairVerifyOf === undefined) continue;

        const repairTask = tasks.find((entry) => entry.repairJobId === verifyTask.repairVerifyOf);

        if (repairTask === undefined) continue;

        const repairVendor = findProfile(repairTask.profile)?.vendor;
        const verifyVendor = findProfile(verifyTask.profile)?.vendor;

        if (repairVendor !== undefined && verifyVendor !== undefined && repairVendor === verifyVendor) {
            return `${verifyTask.id} (${verifyTask.profile}) verifies repair job ${repairTask.id} (${repairTask.profile}) with the same vendor (${verifyVendor}); choose another vendor`;
        }
    }

    return null;
}

/**
 * A punch list that changes code ends with its reviews, so no model reviews only its own work. The recommended ending
 * is a closing audit, which changes no code, and a remediation of what it found, then a second pair for the
 * remediation's own fixes. A REVIEW_AND_FIX task, which a POST_REVIEW task may follow, is still accepted. When a task
 * names a domain, the last fixes must be checked too: a POST_REVIEW task follows the review, or a second pair follows
 * the first.
 */
function reviewFindings(punchList: PunchList, options: ValidationOptions): Finding[] {
    const steps = reviewSteps(punchList);
    const inTail = new Set(steps.map((step) => step.index));
    const findings: Finding[] = [];
    const error = (where: string, message: string): void => {
        findings.push({ severity: 'error', where, message });
    };

    punchList.tasks.forEach((task, index) => {
        if (inTail.has(index)) {
            return;
        }

        if (task.mode === 'POST_REVIEW') {
            error(taskLabel(task, index), 'a POST_REVIEW task is the last task, right after the closing REVIEW_AND_FIX task');
        } else if (task.mode === 'CLOSING_AUDIT' || task.mode === 'REMEDIATION') {
            error(taskLabel(task, index), 'CLOSING_AUDIT and REMEDIATION tasks end the punch list in pairs: an audit, then the remediation of what it found');
        }
    });

    for (const step of steps) {
        const task = punchList.tasks[step.index]!;

        if (step.role === 'audit' && task.allowed !== 'read-only') {
            error(`${taskLabel(task, step.index)}.allowed`, 'a closing audit changes no code, so allowed is read-only');
        } else if (step.role === 'remediation' && task.allowed !== 'code') {
            error(`${taskLabel(task, step.index)}.allowed`, 'a remediation fixes code and adds tests, so allowed is code');
        }
    }

    punchList.tasks.forEach((task, index) => {
        if (task.mode === 'NOTES_REVIEW' && task.allowed !== 'read-only') {
            error(`${taskLabel(task, index)}.allowed`, 'a notes review gives verdicts and changes no file, so allowed is read-only');
        }
    });

    const brief = auditBriefTask(punchList);

    punchList.tasks.forEach((task, index) => {
        if (task.mode !== 'AUDIT_BRIEF') {
            return;
        }

        const where = taskLabel(task, index);

        if (task !== brief) {
            error(where, 'an AUDIT_BRIEF task is right before the first CLOSING_AUDIT task, which audits the work of the punch list: the audit starts from its brief');

            return;
        }

        if (task.allowed !== 'read-only') {
            error(`${where}.allowed`, 'an audit brief maps the code and changes no file, so allowed is read-only');
        }

        if (task.profile === undefined) {
            error(`${where}.profile`, 'the audit brief must name a profile, from a vendor other than the audit\'s, such as google-gemini-4-neon at xhigh');
        }
    });

    const audits = steps.filter((step) => step.role === 'audit');
    const maxAuditPairs = 3;

    if (audits.length > maxAuditPairs) {
        const overflow = audits[maxAuditPairs]!;

        error(taskLabel(punchList.tasks[overflow.index]!, overflow.index), `at most ${maxAuditPairs} CLOSING_AUDIT/REMEDIATION pairs are allowed (found ${audits.length}); use a separately authorized repair job or operator hold beyond three pairs`);
    }

    const builds = (task: Task, index: number): boolean => (task.allowed === 'code' || task.allowed === 'tests') && !inTail.has(index);
    const hasBuilds = punchList.tasks.some(builds);
    const lastIndex = punchList.tasks.length - 1;
    const last = punchList.tasks[lastIndex];

    const examples: Record<TailStep['role'], string> = {
        review: 'from a different vendor than the tasks that build',
        'post-review': "from a vendor other than the closing reviewer's, such as google-gemini-4-neon",
        audit: 'such as openai-gpt-6.2-astra at xhigh',
        remediation: "from a vendor other than its audit's, such as google-gemini-4-neon or anthropic-opus-5.5 at xhigh",
    };

    // Validate explicit tail profiles, adjacent vendor independence edges, and AUDIT_BRIEF independence
    // BEFORE the no-build early return, so tail-only punch lists cannot bypass independence rules.
    if (steps.length > 0) {
        const unnamed = steps.filter((step) => punchList.tasks[step.index]!.profile === undefined);

        for (const step of unnamed) {
            error(`${taskLabel(punchList.tasks[step.index]!, step.index)}.profile`, `${roleNames[step.role]} must name a profile, ${examples[step.role]}`);
        }

        if (unnamed.length === 0) {
            const profileOf = (task: Task): string | undefined => (inTail.has(punchList.tasks.indexOf(task))
                ? task.profile
                : taskSettings(punchList, task, options.commandLine, { profile: options.defaultProfile, ...options.repository }).profile);

            for (const problem of tailVendorProblems(punchList, profileOf)) {
                error(`${taskLabel(punchList.tasks[problem.index]!, problem.index)}.profile`, problem.message);
            }
        }
    }

    if (last === undefined || !hasBuilds) {
        return findings;
    }

    if (steps.length === 0) {
        error(taskLabel(last, lastIndex), 'the punch list changes code, so it ends with its reviews: a CLOSING_AUDIT task and a REMEDIATION task, or two such pairs, the first audit on a vendor that built no task; or a REVIEW_AND_FIX task, which a POST_REVIEW task may follow');

        return findings;
    }

    if (steps.some((step) => punchList.tasks[step.index]!.profile === undefined)) {
        return findings;
    }

    const domainTasks = punchList.tasks.filter((task) => (task.domains ?? []).length > 0);
    // A follow-up fixes what earlier runs found, so one audit pair ends it; a second pair finds rare cases in those fixes.
    const checked = steps.some((step) => step.role === 'post-review') || audits.length >= 2 || (punchList.followUp === true && audits.length >= 1);

    if (domainTasks.length > 0 && !checked) {
        const domains = [...new Set(domainTasks.flatMap((task) => task.domains ?? []))].join(' and ');
        const first = steps[0]!;
        const names = `${domainTasks.map((task) => task.id).join(', ')} ${domainTasks.length === 1 ? 'names' : 'name'} the ${domains} domain`;

        error(taskLabel(punchList.tasks[first.index]!, first.index), audits.length === 0
            ? `${names}, so a POST_REVIEW task must follow the closing review, on a vendor other than ${findProfile(punchList.tasks[first.index]!.profile ?? '')?.vendor ?? "the closing reviewer's"}, such as google-gemini-4-neon`
            : `${names}, so a second pair must follow the first: a CLOSING_AUDIT task that audits the remediation's fixes, and a REMEDIATION task for what it finds`);
    }

    return findings;
}

function requirementFindings(punchList: PunchList): Finding[] {
    const findings: Finding[] = [];
    const requirements = new Map((punchList.requirements ?? []).map((requirement) => [requirement.id, requirement]));
    const covered = new Set<string>();

    punchList.tasks.forEach((task, index) => {
        for (const id of task.covers ?? []) {
            const requirement = requirements.get(id);
            const where = `${taskLabel(task, index)}.covers`;

            if (requirement === undefined) {
                findings.push({ severity: 'error', where, message: `names "${id}", which is not in requirements` });
            } else if (requirement.status !== 'covered') {
                findings.push({ severity: 'error', where, message: `names "${id}", which requirements mark ${requirement.status}` });
            } else {
                covered.add(id);
            }
        }
    });

    (punchList.requirements ?? []).forEach((requirement, index) => {
        if (requirement.status === 'covered' && !covered.has(requirement.id)) {
            findings.push({
                severity: 'error',
                where: `requirements[${index}] (${requirement.id})`,
                message: 'is marked covered, but no task covers it',
            });
        }
    });

    return findings;
}

function pathFindings(punchList: PunchList, options: ValidationOptions): Finding[] {
    if (options.repositoryRoot === undefined) {
        return [];
    }

    const root = options.repositoryRoot;
    const findings: Finding[] = [];
    const check = (path: string, where: string): void => {
        if (!existsSync(isAbsolute(path) ? path : join(root, path))) {
            findings.push({ severity: 'error', where, message: `"${path}" does not exist in ${root}` });
        }
    };

    punchList.authority.forEach((source, index) => check(source.path, `authority[${index}].path`));
    findings.push(...specRequirementFindings(punchList, root));
    (punchList.dependsOn ?? []).forEach((dependency, index) => check(dependency.punchList, `dependsOn[${index}].punchList`));
    (punchList.readFirst ?? []).forEach((source, index) => check(source.path, `readFirst[${index}].path`));
    punchList.tasks.forEach((task, taskIndex) => {
        (task.readFirst ?? []).forEach((source, index) => check(source.path, `${taskLabel(task, taskIndex)}.readFirst[${index}].path`));

        // The same rule as the runner's scope check. A single word that names nothing is dropped from the scope, which the author may not intend.
        (task.inScope ?? []).forEach((entry, index) => {
            if (!/\s/.test(entry) && !/[/*?.]/.test(entry) && !existsSync(join(root, entry))) {
                findings.push({
                    severity: 'warning',
                    where: `${taskLabel(task, taskIndex)}.inScope[${index}]`,
                    message: `"${entry}" names no file or directory in ${root}, so lad reads it as text and checks no path against it; write a path such as ${entry}/ if you mean one`,
                });
            }
        });
    });

    return findings;
}

/**
 * Every requirement ID an authoritative spec gives, such as R-12, is listed in
 * requirements, so a spec row the punch list drops is a validation error.
 */
function specRequirementFindings(punchList: PunchList, root: string): Finding[] {
    const listed = new Set((punchList.requirements ?? []).map((requirement) => requirement.id));
    const findings: Finding[] = [];

    for (const source of punchList.authority) {
        const path = isAbsolute(source.path) ? source.path : join(root, source.path);

        if (!source.path.endsWith('.md') || !existsSync(path)) {
            continue;
        }

        for (const id of new Set(readFileSync(path, 'utf8').match(/\bR-\d+\b/g) ?? [])) {
            if (!listed.has(id)) {
                findings.push({ severity: 'error', where: 'requirements', message: `"${id}" appears in ${source.path} but not in requirements` });
            }
        }
    }

    return findings;
}

function duplicateIds(ids: string[], collection: string, error: (where: string, message: string) => void): void {
    const seen = new Set<string>();

    for (const id of ids) {
        if (seen.has(id)) {
            error(collection, `ID "${id}" appears more than once`);
        }

        seen.add(id);
    }
}

function taskLabel(task: Pick<Task, 'id'>, index: number): string {
    return `tasks[${index}] (${task.id})`;
}

/**
 * Renders a JSON pointer such as `/tasks/2/mode` as `tasks[2] (fixtures).mode`,
 * naming the task when the document gives it an ID.
 */
function pointerDescriber(document: unknown): (pointer: string) => string {
    return (pointer) => {
        if (pointer === '') {
            return 'punch list';
        }

        const parts = pointer.slice(1).split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
        let node: unknown = document;
        let rendered = '';

        for (const part of parts) {
            const isIndex = /^\d+$/.test(part);
            node = isIndex && Array.isArray(node) ? node[Number(part)] : (node as Record<string, unknown> | undefined)?.[part];
            rendered += isIndex ? `[${part}]` : (rendered === '' ? part : `.${part}`);

            const id = (node as { id?: unknown } | undefined)?.id;

            if (isIndex && typeof id === 'string') {
                rendered += ` (${id})`;
            }
        }

        return rendered;
    };
}
