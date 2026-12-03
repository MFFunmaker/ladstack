import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { Git } from './git.ts';
import { compileObligations, digestOfJson, isObligationDischarged } from './kernel.ts';
import type { AttemptKey, Digest, Obligation, Observation, Oid } from './kernel.ts';
import { atomicWriteFile } from './ownership.ts';
import { auditBriefTask, coveredRequirements, firstAuditId, reviewSteps } from './punch-list.ts';
import type { PunchList, Requirement, Task } from './punch-list.ts';
import type { BriefEntry, CoverageEntry, RequirementReview, TaskResult, WalkStep } from './result.ts';
import { isRegularWithinRoot } from './slices.ts';
import type { PunchListRun, TaskRun } from './state.ts';

/** One task's part of the work that an audit checks: what it delivers, its commits, and the files it changed. */
export interface ManifestGroup {
    task: string;
    title: string;
    /** The requirements that the task delivers. */
    requirements: string[];
    /** The task's commits, as from..to. */
    range: string;
    paths: string[];
}

/** The fewest steps a story can have and still cross a piece of work from its first action to its last result. */
export const minStorySteps = 3;

/**
 * The work that a task of the audit checks, grouped by the task that made it, in order:
 * - for the audit brief and the first closing audit: each earlier task that made a commit;
 * - for a later audit: the task whose fixes it audits.
 * A file that two tasks changed is in both groups. Empty for every other task, and while commits aren't known.
 */
export function auditManifest(git: Pick<Git, 'changedPathsBetween'>, punchList: PunchList, run: PunchListRun, taskId: string): ManifestGroup[] {
    const step = reviewSteps(punchList).find((entry) => entry.id === taskId && entry.role === 'audit');
    const brief = auditBriefTask(punchList);
    const facts = (id: string): Task | undefined => punchList.tasks.find((task) => task.id === id);
    const covered = new Set(coveredRequirements(punchList).map((requirement) => requirement.id));
    const group = (entry: TaskRun): ManifestGroup[] => {
        if (entry.startCommit == null || entry.endCommit == null || entry.startCommit === entry.endCommit) return [];

        return [{
            task: entry.id,
            title: facts(entry.id)?.title ?? entry.id,
            requirements: (facts(entry.id)?.covers ?? []).filter((id) => covered.has(id)),
            range: `${entry.startCommit}..${entry.endCommit}`,
            paths: git.changedPathsBetween(entry.startCommit, entry.endCommit),
        }];
    };

    if (step !== undefined && step.of !== null) {
        return run.tasks.filter((entry) => entry.id === step.of).flatMap(group);
    }

    if (step === undefined && brief?.id !== taskId) {
        return [];
    }

    const end = run.tasks.findIndex((entry) => entry.id === (brief?.id ?? taskId));

    return run.tasks.slice(0, end).flatMap(group);
}

/** The manifest as lines of a prompt. */
export function manifestLines(groups: ManifestGroup[]): string[] {
    if (groups.length === 0) {
        return ['No earlier task made a commit, so there is no file to list.'];
    }

    return groups.flatMap((entry, index) => [
        `**${index + 1}. \`${entry.task}\`: ${entry.title}**`,
        '',
        `- Requirements: ${entry.requirements.length === 0 ? 'none named' : entry.requirements.join(', ')}`,
        `- Commits: \`${entry.range}\``,
        `- Files (${entry.paths.length}):`,
        ...entry.paths.map((path) => `  - \`${path}\``),
        '',
    ]);
}

function hasDeclaredObligationInventory(punchList: PunchList): boolean {
    if (punchList.schemaVersion === 2) return true;
    if ((punchList.requirements?.length ?? 0) > 0) return true;
    if ((punchList.deliverables?.length ?? 0) > 0) return true;
    if ((punchList.guardrails?.length ?? 0) > 0) return true;
    if ((punchList.decisions?.length ?? 0) > 0) return true;

    return punchList.tasks.some((task) => (task.obligations?.length ?? 0) > 0);
}

export function briefSubjects(
    punchList: PunchList,
    built: Task[],
    options: { listDigest?: Digest; includeObligations?: boolean } = {},
): { id: string; text: string; severity: Requirement['severity'] | null }[] {
    const requirements = coveredRequirements(punchList);
    const reqSeverity = new Map(requirements.map((requirement) => [requirement.id, requirement.severity ?? null]));
    const base = requirements.length > 0
        ? requirements.map((requirement) => ({ id: requirement.id, text: requirement.summary ?? '', severity: requirement.severity ?? null }))
        : built.map((task) => ({ id: task.id, text: task.goal ?? task.title, severity: null }));
    const seen = new Set(base.map((entry) => entry.id));
    const extras: { id: string; text: string; severity: Requirement['severity'] | null }[] = [];

    for (const task of punchList.tasks) {
        for (const obl of task.obligations ?? []) {
            if (!seen.has(obl.id)) {
                seen.add(obl.id);
                extras.push({ id: obl.id, text: obl.claim, severity: reqSeverity.get(obl.id) ?? null });
            }
        }
    }

    const useCompiled = options.includeObligations ?? hasDeclaredObligationInventory(punchList);

    if (useCompiled) {
        const digest = options.listDigest ?? digestOfJson(punchList);

        for (const obl of compileObligations(punchList, digest)) {
            if (obl.disposition === 'required' && !seen.has(obl.id)) {
                seen.add(obl.id);
                extras.push({ id: obl.id, text: obl.claim, severity: reqSeverity.get(obl.id) ?? null });
            }
        }
    }

    return [...base, ...extras];
}

export function requirementsToJudge(
    punchList: PunchList,
    taskId: string,
    options: { listDigest?: Digest; includeObligations?: boolean } = {},
): string[] {
    if (firstAuditId(punchList) !== taskId) return [];

    const ids = coveredRequirements(punchList).map((requirement) => requirement.id);
    const seen = new Set(ids);

    for (const task of punchList.tasks) {
        for (const obl of task.obligations ?? []) {
            if (!seen.has(obl.id)) {
                seen.add(obl.id);
                ids.push(obl.id);
            }
        }
    }

    const useCompiled = options.includeObligations ?? hasDeclaredObligationInventory(punchList);

    if (useCompiled) {
        const digest = options.listDigest ?? digestOfJson(punchList);

        for (const obl of compileObligations(punchList, digest)) {
            if (obl.disposition === 'required' && !seen.has(obl.id)) {
                seen.add(obl.id);
                ids.push(obl.id);
            }
        }
    }

    return ids;
}

export function briefFor(punchList: PunchList, run: PunchListRun, taskId: string): { task: TaskRun; entries: BriefEntry[]; story: string[] } | null {
    const brief = auditBriefTask(punchList);
    const taskRun = brief === null || firstAuditId(punchList) !== taskId ? undefined : run.tasks.find((entry) => entry.id === brief.id);

    return taskRun?.status !== 'done' || taskRun.result === null ? null : { task: taskRun, entries: taskRun.result.brief ?? [], story: taskRun.result.story ?? [] };
}

function locusPath(locus: string): string {
    return locus.trim().replace(/^`/, '').split(/[:\s`]/)[0] ?? '';
}

const listed = (ids: string[]): string => `${ids.slice(0, 30).join(', ')}${ids.length > 30 ? `, and ${ids.length - 30} more` : ''}`;

/**
 * Computes the exact cryptographic story step ID mandated by Blueprint Section 5 (PL-3 R-3):
 * `stepId = SHA256(canonicalJSON([storyDigest, ordinal, exactText]))`.
 */
export function storyStepId(storyDigest: Digest, ordinal: number, exactText: string): Digest {
    return digestOfJson([storyDigest, ordinal, exactText]);
}

export interface SealedStoryStep {
    ordinal: number;
    stepId: Digest;
    exactText: string;
}

/** Seals a story into its digest and ordered cryptographic step IDs. */
export function sealStorySteps(story: readonly string[]): { storyDigest: Digest; steps: readonly SealedStoryStep[] } {
    const storyDigest = digestOfJson(story);
    const steps = story.map((exactText, ordinal) => ({
        ordinal,
        stepId: storyStepId(storyDigest, ordinal, exactText),
        exactText,
    }));

    return { storyDigest, steps };
}

export function briefProblems(subjects: string[], result: TaskResult, root: string): string[] {
    const entries = result.brief ?? [];
    const story = result.story ?? [];
    const given = new Set(entries.map((entry) => entry.subject.trim()));
    const missing = subjects.filter((subject) => !given.has(subject));
    const absent = entries.flatMap((entry) => entry.loci.map(locusPath).filter((path) => path !== '' && !existsSync(isAbsolute(path) ? path : join(root, path))).map((path) => `${path} (${entry.subject})`));
    const unasked = entries.filter((entry) => entry.questions.filter((question) => question.trim() !== '').length === 0).map((entry) => entry.subject);
    const unconditioned = entries.filter((entry) => entry.conditions.trim() === '').map((entry) => entry.subject);

    return [
        ...(missing.length === 0 ? [] : [`brief has no entry for ${listed(missing)}; give each subject under "Subjects the brief must cover" one entry, with its ID as the subject`]),
        ...(absent.length === 0 ? [] : [`brief names ${absent.length === 1 ? 'a path that does' : 'paths that do'} not exist: ${listed([...new Set(absent)])}; write each place as path:line from the repository root, then the name`]),
        ...(unasked.length === 0 ? [] : [`brief asks no question about ${listed(unasked)}; give each entry at least one question that names code and a case to try`]),
        ...(unconditioned.length === 0 ? [] : [`brief gives no conditions for ${listed(unconditioned)}; write what the code branches on at the places it names`]),
        ...(story.filter((step) => step.trim() !== '').length >= minStorySteps ? [] : [`story has ${story.length} ${story.length === 1 ? 'step' : 'steps'}; write the main story from its first action to its last result, one step in each entry, with explicit values`]),
        ...(result.findings.length === 0 ? [] : [`a brief lists no finding, but findings has ${result.findings.map((finding) => finding.id).join(', ')}; write each doubt as a question in its entry, and the audit settles it`]),
    ];
}

export function requirementReviewProblems(
    required: string[],
    reviews: RequirementReview[],
    findings: { id?: string }[],
    dischargeContext?: {
        obligations: readonly Obligation[];
        observations: readonly Observation[];
        subjectOid: Oid;
        registeredCheckIds: readonly string[];
    },
): string[] {
    const given = reviews.map((review) => review.requirement.trim());
    const missing = required.filter((id) => !given.includes(id));
    const unknown = [...new Set(given.filter((id) => !required.includes(id)))];
    const twice = [...new Set(given.filter((id, index) => given.indexOf(id) !== index))];
    const ids = new Set(findings.map((finding) => finding.id));
    const unlinked = reviews.filter((review) => review.verdict === 'broken' && (review.finding === null || !ids.has(review.finding))).map((review) => review.requirement);
    const placeless = reviews.filter((review) => review.verdict === 'met' && !/[\w./-]+\.\w+:\d+/.test(review.evidence)).map((review) => review.requirement);
    const unsaid = reviews.filter((review) => review.proves.trim() === '').map((review) => review.requirement);
    const undischarged: string[] = [];

    if (dischargeContext !== undefined) {
        const oblById = new Map(dischargeContext.obligations.map((o) => [o.id, o]));

        for (const review of reviews) {
            if (review.verdict !== 'met') continue;
            const obl = oblById.get(review.requirement.trim());

            if (obl === undefined || (obl.kind !== 'behavior' && obl.kind !== 'structure')) continue;
            const discharged = isObligationDischarged(obl, {
                subjectOid: dischargeContext.subjectOid,
                observations: dischargeContext.observations,
                registeredCheckIds: dischargeContext.registeredCheckIds,
            });

            if (!discharged) {
                undischarged.push(obl.id);
            }
        }
    }

    return [
        ...(missing.length === 0 ? [] : [`requirementReview has no verdict for ${listed(missing)}; give each requirement under "Requirements to judge" one: met, broken, or unproven`]),
        ...(unknown.length === 0 ? [] : [`requirementReview names ${listed(unknown)}, which the brief did not list; use the IDs under "Requirements to judge"`]),
        ...(twice.length === 0 ? [] : [`requirementReview gives ${listed(twice)} more than one verdict; give each requirement one`]),
        ...(unlinked.length === 0 ? [] : [`requirementReview marks ${listed(unlinked)} broken without a finding of this result; name in finding the id of the finding that shows it, and list that finding in findings`]),
        ...(placeless.length === 0 ? [] : [`requirementReview marks ${listed(placeless)} met without a place in the code; give in evidence the path:line of the code that makes it true and the test that proves it, or mark it unproven`]),
        ...(unsaid.length === 0 ? [] : [`requirementReview does not say what the tests of ${listed(unsaid)} prove; fill in proves, or write "No test"`]),
        ...(undischarged.length === 0 ? [] : [`requirementReview marks behavior/structure obligation(s) met without a current registered passing observation: ${listed(undischarged)}`]),
    ];
}

export interface WalkValidationOptions {
    /** Require every walk entry to carry its exact cryptographic `stepId`. */
    requireStepIds?: boolean;
    /** Pinned tree blob line counts (`relPath -> lineCount`) for strict blob/line-range validation! */
    pinnedBlobs?: ReadonlyMap<string, number>;
    /** Pinned tree paths (when exact line counts are unavailable; still requires valid positive line >= 1). */
    pinnedPaths?: ReadonlySet<string>;
    /** Optional repository root on disk (strictly confined via `isRegularWithinRoot`, validating real line counts!). */
    root?: string;
}

function extractEvidenceLoci(evidence: string): { path: string; line: number }[] {
    const out: { path: string; line: number }[] = [];

    for (const match of evidence.matchAll(/([A-Za-z0-9._/-]+\.[A-Za-z0-9]+):(\d+)/g)) {
        const p = match[1]!.replace(/^\.\//, '');
        const line = Number(match[2]);

        out.push({ path: p, line });
    }

    return out;
}

function countFileLines(filePath: string): number {
    const text = readFileSync(filePath, 'utf8');

    if (text.length === 0) return 0;

    return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

/**
 * Whether a first audit walked the main story (PL-3 R-3):
 * - Computes `stepId = SHA256(canonicalJSON([storyDigest, ordinal, exactText]))`.
 * - Enforces equal length, exact ordered `stepId`s, matching echoed text, unique IDs, distinct
 *   event-specific evidence, linked finding on `breaks`, explicit missing evidence on `unproven`,
 *   and blob/line-range locus validation confined to the pinned tree (allowing a documented
 *   `negativeSearch` ONLY for absence claims, never to excuse an invalid positive locus!).
 */
export function walkProblems(
    story: string[] | null,
    walk: WalkStep[],
    findings: { id?: string }[],
    options: WalkValidationOptions = {},
): string[] {
    const problems: string[] = [];
    const ids = new Set(findings.map((finding) => finding.id));
    const unlinked = walk.filter((entry) => entry.verdict === 'breaks' && (entry.finding === null || !ids.has(entry.finding))).length;
    const bare = walk.filter((entry) => entry.evidence.trim() === '').length;

    if (story !== null) {
        if (walk.length !== story.length) {
            problems.push(`walk has ${walk.length} ${walk.length === 1 ? 'entry' : 'entries'}, but "The story to walk" has ${story.length} steps; give each step one entry, in order`);
        }

        const sealed = sealStorySteps(story);
        const seenStepIds = new Set<string>();
        const seenEchoedSteps = new Set<string>();

        for (let i = 0; i < Math.min(walk.length, sealed.steps.length); i += 1) {
            const entry = walk[i]!;
            const expected = sealed.steps[i]!;

            if (options.requireStepIds && (entry.stepId === undefined || entry.stepId.trim() === '')) {
                problems.push(`walk[${i}] is missing required cryptographic stepId (${expected.stepId})`);
            } else if (entry.stepId !== undefined) {
                if (seenStepIds.has(entry.stepId)) {
                    problems.push(`walk[${i}] duplicates stepId ${entry.stepId}; every story step must be walked once with a unique stepId`);
                } else {
                    seenStepIds.add(entry.stepId);
                }
                if (entry.stepId !== expected.stepId) {
                    problems.push(`walk[${i}] stepId ${entry.stepId} does not match expected step ${i} (${expected.stepId})`);
                }
            }

            if (entry.step !== expected.exactText) {
                if (seenEchoedSteps.has(entry.step)) {
                    problems.push(`walk[${i}] duplicates an earlier story step "${entry.step}" instead of walking step ${i} ("${expected.exactText}")`);
                } else {
                    problems.push(`walk[${i}] echoed "${entry.step}", but story step ${i} is "${expected.exactText}"`);
                }
            }
            seenEchoedSteps.add(entry.step);
        }

        for (let i = sealed.steps.length; i < walk.length; i += 1) {
            const entry = walk[i]!;

            if (entry.stepId !== undefined && seenStepIds.has(entry.stepId)) {
                problems.push(`walk[${i}] duplicates stepId ${entry.stepId}`);
            }
        }
    } else if (walk.length === 0) {
        problems.push('walk is empty; write the main story of the work with explicit values, and walk each step through the code');
    } else {
        const seenOwnSteps = new Set<string>();

        for (let i = 0; i < walk.length; i += 1) {
            const txt = walk[i]!.step.trim();

            if (txt === '') {
                problems.push(`walk[${i}] has empty step text`);
            } else if (seenOwnSteps.has(txt)) {
                problems.push(`walk[${i}] duplicates earlier story step "${txt}"`);
            } else {
                seenOwnSteps.add(txt);
            }
        }
    }

    if (unlinked > 0) {
        problems.push(`walk marks ${unlinked === 1 ? 'a step' : `${unlinked} steps`} as breaks without a finding of this result; name the finding's id in finding, and list that finding in findings`);
    }
    if (bare > 0) {
        problems.push(`walk has ${bare === 1 ? 'a step' : `${bare} steps`} with no evidence; give the code that handles the step as path:line`);
    }

    const strictEvidence = options.requireStepIds === true || options.pinnedBlobs !== undefined || options.pinnedPaths !== undefined || options.root !== undefined;
    const realRoot = options.root !== undefined ? realpathSync(options.root) : null;
    const lineCountCache = new Map<string, number>();
    const seenEvidence = new Map<string, number>();

    for (let i = 0; i < walk.length; i += 1) {
        const entry = walk[i]!;
        const trimmedEvidence = entry.evidence.trim();
        const hasNegativeSearch = typeof entry.negativeSearch === 'string' && entry.negativeSearch.trim() !== '';

        // Event-specific evidence: in strict mode, reject identical recycled evidence across distinct steps!
        if (strictEvidence && trimmedEvidence !== '') {
            const prevIdx = seenEvidence.get(trimmedEvidence);

            if (prevIdx !== undefined) {
                problems.push(`walk[${i}] recycles identical evidence from walk[${prevIdx}]; each story step requires event-specific evidence`);
            } else {
                seenEvidence.set(trimmedEvidence, i);
            }
        }

        if (entry.verdict === 'unproven') {
            const missingNamed = (typeof entry.missingEvidence === 'string' && entry.missingEvidence.trim() !== '')
                || /\b(?:missing|absent|not found|untested|no test|no code|lacks|cannot|unable)\b/i.test(trimmedEvidence);

            if (!missingNamed) {
                problems.push(`walk[${i}] marks step as unproven without naming the missing evidence`);
            }
        }

        if (options.pinnedBlobs !== undefined || options.pinnedPaths !== undefined || realRoot !== null) {
            const loci = extractEvidenceLoci(trimmedEvidence);

            // `negativeSearch` is permitted ONLY for absence claims (`unproven` or `breaks` with NO positive locus),
            // NEVER for `holds` and NEVER to excuse an invalid `path:line` locus!
            if (loci.length === 0) {
                if (entry.verdict === 'holds') {
                    problems.push(`walk[${i}] marks step as holds without a pinned-tree path:line locus`);
                } else if (!hasNegativeSearch && entry.verdict === 'breaks') {
                    problems.push(`walk[${i}] marks step as breaks without a pinned-tree path:line locus or documented negativeSearch`);
                }
            }

            for (const locus of loci) {
                if (!Number.isInteger(locus.line) || locus.line < 1) {
                    problems.push(`walk[${i}] references invalid line number ${locus.path}:${locus.line}`);
                    continue;
                }

                if (options.pinnedBlobs !== undefined) {
                    const maxLine = options.pinnedBlobs.get(locus.path);

                    if (maxLine === undefined) {
                        problems.push(`walk[${i}] references locus path "${locus.path}" not present in pinned tree`);
                    } else if (locus.line > maxLine) {
                        problems.push(`walk[${i}] references out-of-range line ${locus.path}:${locus.line} (file has ${maxLine} lines)`);
                    }
                } else if (realRoot !== null) {
                    if (!isRegularWithinRoot(realRoot, locus.path)) {
                        problems.push(`walk[${i}] references locus path "${locus.path}" outside or absent from pinned root`);
                    } else {
                        let maxLine = lineCountCache.get(locus.path);

                        if (maxLine === undefined) {
                            maxLine = countFileLines(join(realRoot, locus.path));
                            lineCountCache.set(locus.path, maxLine);
                        }
                        if (locus.line > maxLine) {
                            problems.push(`walk[${i}] references out-of-range line ${locus.path}:${locus.line} (file has ${maxLine} lines)`);
                        }
                    }
                } else if (options.pinnedPaths !== undefined && !options.pinnedPaths.has(locus.path)) {
                    problems.push(`walk[${i}] references locus path "${locus.path}" not present in pinned tree`);
                }
            }
        }
    }

    return problems;
}

export function briefLines(entries: BriefEntry[]): string[] {
    return entries.flatMap((entry) => [
        `**${entry.subject}**`,
        '',
        `- Claim: ${entry.claim}`,
        '- Places:',
        ...entry.loci.map((locus) => `  - ${locus}`),
        `- The code branches on: ${entry.conditions}`,
        '- Questions:',
        ...entry.questions.map((question, index) => `  ${index + 1}. ${question}`),
        '',
    ]);
}

// ---------------------------------------------------------------------------
// Blind-First Two-Turn Audit Disclosure Controller (PL-3 R-3)
// ---------------------------------------------------------------------------

export interface SealedBriefPackage {
    briefDigest: Digest;
    storyDigest: Digest;
    treeOid: Oid;
    entries: readonly BriefEntry[];
    story: readonly string[];
    sealedSteps: readonly SealedStoryStep[];
}

export interface BlindSessionFirewallInput {
    promptText: string;
    accessiblePaths: readonly string[];
    excludedMarkers: readonly string[];
    sealedBriefPath?: string;
}

const DEFAULT_FORBIDDEN_LEAKAGE_PATTERNS: readonly { label: string; re: RegExp }[] = [
    { label: 'builder_narrative', re: /\b(?:builder[-_ ]narrative|builder[-_ ]handoff|handoff\.json)\b/i },
    { label: 'notes_ledger', re: /\b(?:notes[-_ ]ledger|notes\.json|note-box)\b/i },
    { label: 'prior_questions', re: /\b(?:prior[-_ ]questions|owner[-_ ]answers|private[-_ ]answers)\b/i },
    { label: 'other_sessions', re: /\b(?:other[-_ ]sessions|transcript\.jsonl|transcript_full\.jsonl)\b/i },
    { label: 'future_git_objects', re: /\b(?:future[-_ ]git[-_ ]objects|future[-_ ]commits)\b/i },
    { label: 'bench_labels', re: /\b(?:bench[-_ ]labels|expected[-_ ]defects|ground[-_ ]truth)\b/i },
];

export function checkBlindSessionFirewall(input: BlindSessionFirewallInput): { ok: boolean; violations: readonly string[] } {
    const violations: string[] = [];

    for (const pat of DEFAULT_FORBIDDEN_LEAKAGE_PATTERNS) {
        if (pat.re.test(input.promptText)) {
            violations.push(`Turn 1 prompt leaked forbidden category "${pat.label}"`);
        }
        for (const p of input.accessiblePaths) {
            if (pat.re.test(p)) {
                violations.push(`accessible tool/file path "${p}" leaked forbidden category "${pat.label}"`);
            }
        }
    }

    if (input.sealedBriefPath !== undefined && input.sealedBriefPath.trim() !== '') {
        const bp = input.sealedBriefPath.trim();

        if (input.promptText.includes(bp)) {
            violations.push(`Turn 1 prompt referenced sealed brief path "${bp}" before disclosure`);
        }
        if (input.accessiblePaths.some((p) => p === bp || p.endsWith(`/${bp}`))) {
            violations.push(`accessible tool/file path exposes sealed brief "${bp}" before disclosure`);
        }
    }

    for (const marker of input.excludedMarkers) {
        if (marker.trim() === '') continue;
        if (input.promptText.includes(marker)) {
            violations.push(`Turn 1 prompt leaked excluded marker "${marker}"`);
        }
        if (input.accessiblePaths.some((p) => p.includes(marker))) {
            violations.push(`accessible tool/file path leaked excluded marker "${marker}"`);
        }
    }

    return { ok: violations.length === 0, violations };
}

export interface ColdCandidate {
    candidateId: string;
    suspectedRule: string;
    publicInputs: string;
    evidenceRefs: readonly string[];
}

export interface ColdDiscoveryReport {
    sessionId: string;
    treeOid: Oid;
    coldCandidates: readonly ColdCandidate[];
    checkedScope: readonly string[];
    auditorStory: readonly string[];
}

export interface DisclosureOutboxIntent {
    sessionId: string;
    attempt: AttemptKey;
    treeOid: Oid;
    briefDigest: Digest;
    firstTurnDigest: Digest;
    seq: number;
    deliveryToken: Digest;
    recordedAt: string;
}

export interface ColdCandidateDisposition {
    candidateId: string;
    disposition: 'confirmed' | 'retracted' | 'refined';
    findingId: string | null;
    reason: string;
}

export interface PostDisclosureDiscovery {
    findingId: string;
    origin: 'post_disclosure';
    title: string;
    evidence: string;
}

export interface PostDisclosureResult {
    sessionId: string;
    treeOid: Oid;
    briefDigest: Digest;
    firstTurnDigest: Digest;
    coldDispositions: readonly ColdCandidateDisposition[];
    newDiscoveries: readonly PostDisclosureDiscovery[];
    requirementReview: RequirementReview[];
    coverage: CoverageEntry[];
    walk: WalkStep[];
    findings: { id: string }[];
}

export interface BlindAuditPersistedState {
    sessionId: string;
    attempt: AttemptKey;
    treeOid: Oid;
    briefDigest: Digest;
    storyDigest: Digest;
    status: 'fresh' | 'cold_sealed' | 'disclosure_persisted' | 'completed' | 'invalidated';
    firstTurnDigest: Digest | null;
    coldReport: ColdDiscoveryReport | null;
    outboxIntent: DisclosureOutboxIntent | null;
    chargedMicroUsd: number;
    invalidationReason: string | null;
    retractedColdCandidates: readonly ColdCandidateDisposition[];
    reconciliation: PostDisclosureResult | null;
}

export function sealAuditBrief(treeOid: Oid, entries: readonly BriefEntry[], story: readonly string[]): SealedBriefPackage {
    const { storyDigest, steps } = sealStorySteps(story);
    const briefDigest = digestOfJson({ treeOid, entries, story, storyDigest });

    return {
        briefDigest,
        storyDigest,
        treeOid,
        entries: [...entries],
        story: [...story],
        sealedSteps: steps,
    };
}

/**
 * Durable Blind-First Two-Turn Audit Session controller (PL-3 R-3):
 * - ALWAYS requires a durable `statePath` and recovers existing attempt state on restart (NEVER
 *   resetting `disclosure_persisted` or `invalidated` back to `fresh`!).
 * - Makes `invalidated` and `completed` strictly terminal and charging idempotent.
 * - Accounts for EVERY Turn 2 finding exactly once (cold disposition OR post_disclosure discovery),
 *   validates coverage against pinned `auditedPaths`, and persists the complete reconciliation.
 */
export class BlindAuditSession {
    readonly state: BlindAuditPersistedState;
    readonly sealedBrief: SealedBriefPackage;
    readonly requiredObligations: readonly string[];
    readonly auditedPaths: readonly string[];
    readonly preregisteredBudgetMicroUsd: number;
    private readonly statePath: string;

    constructor(input: {
        sessionId: string;
        attempt: AttemptKey;
        treeOid: Oid;
        sealedBrief: SealedBriefPackage;
        requiredObligations: readonly string[];
        auditedPaths?: readonly string[];
        firewall: BlindSessionFirewallInput;
        preregisteredBudgetMicroUsd: number;
        statePath: string;
    }) {
        if (typeof input.statePath !== 'string' || input.statePath.trim() === '') {
            throw new Error('BlindAuditSession requires a non-blank durable statePath');
        }
        if (input.sealedBrief.treeOid !== input.treeOid) {
            throw new Error(`sealed brief treeOid ${input.sealedBrief.treeOid} != session treeOid ${input.treeOid}`);
        }

        this.sealedBrief = input.sealedBrief;
        this.requiredObligations = [...input.requiredObligations];
        this.auditedPaths = [...(input.auditedPaths ?? [])];
        this.preregisteredBudgetMicroUsd = input.preregisteredBudgetMicroUsd;
        this.statePath = input.statePath;

        // Recover existing durable attempt BEFORE any write or send so restarts NEVER permit cold rediscovery!
        if (existsSync(this.statePath)) {
            const loaded = JSON.parse(readFileSync(this.statePath, 'utf8')) as BlindAuditPersistedState;

            if (
                loaded.sessionId !== input.sessionId
                || loaded.treeOid !== input.treeOid
                || loaded.briefDigest !== input.sealedBrief.briefDigest
                || JSON.stringify(loaded.attempt) !== JSON.stringify(input.attempt)
            ) {
                throw new Error(`persisted blind audit state at ${this.statePath} does not match session/attempt/tree/brief identity`);
            }

            this.state = loaded;

            return;
        }

        const fw = checkBlindSessionFirewall(input.firewall);

        if (!fw.ok) {
            throw new Error(`blind-audit isolation firewall failed: ${fw.violations.join('; ')}`);
        }

        this.state = {
            sessionId: input.sessionId,
            attempt: input.attempt,
            treeOid: input.treeOid,
            briefDigest: input.sealedBrief.briefDigest,
            storyDigest: input.sealedBrief.storyDigest,
            status: 'fresh',
            firstTurnDigest: null,
            coldReport: null,
            outboxIntent: null,
            chargedMicroUsd: 0,
            invalidationReason: null,
            retractedColdCandidates: [],
            reconciliation: null,
        };
        this.persist();
    }

    private persist(): void {
        mkdirSync(dirname(this.statePath), { recursive: true });
        atomicWriteFile(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`);
    }

    recordColdDiscovery(report: ColdDiscoveryReport, turnCostMicroUsd: number): { ok: boolean; firstTurnDigest: Digest | null; errors: readonly string[] } {
        const errors: string[] = [];

        if (this.state.outboxIntent !== null || this.state.status === 'disclosure_persisted' || this.state.status === 'completed') {
            return { ok: false, firstTurnDigest: null, errors: ['discovery cannot be cold again after disclosure intent has been persisted'] };
        }
        if (this.state.status === 'invalidated') {
            return { ok: false, firstTurnDigest: null, errors: [`attempt is invalidated: ${this.state.invalidationReason}`] };
        }
        if (this.state.status === 'cold_sealed') {
            return { ok: false, firstTurnDigest: this.state.firstTurnDigest, errors: ['cold discovery already sealed for this attempt'] };
        }
        if (report.sessionId !== this.state.sessionId) {
            errors.push(`cold report sessionId "${report.sessionId}" != expected "${this.state.sessionId}"`);
        }
        if (report.treeOid !== this.state.treeOid) {
            errors.push(`cold report treeOid ${report.treeOid} != pinned ${this.state.treeOid}`);
        }
        if (report.checkedScope.length === 0) {
            errors.push('cold discovery must report non-empty checkedScope');
        }
        if (report.auditorStory.filter((s) => s.trim() !== '').length < minStorySteps) {
            errors.push(`cold discovery must include the auditor's own story (>= ${minStorySteps} non-empty steps)`);
        }

        const seenIds = new Set<string>();

        for (const cand of report.coldCandidates) {
            if (cand.candidateId.trim() === '') errors.push('cold candidate missing candidateId');
            else if (seenIds.has(cand.candidateId)) errors.push(`duplicate cold candidateId "${cand.candidateId}"`);
            else seenIds.add(cand.candidateId);

            if (cand.suspectedRule.trim() === '') errors.push(`cold candidate "${cand.candidateId}" missing suspectedRule`);
            if (cand.publicInputs.trim() === '') errors.push(`cold candidate "${cand.candidateId}" missing publicInputs`);
            if (cand.evidenceRefs.length === 0) errors.push(`cold candidate "${cand.candidateId}" missing evidenceRefs`);
        }

        if (errors.length > 0) {
            return { ok: false, firstTurnDigest: null, errors };
        }

        const firstTurnDigest = digestOfJson(report);

        this.state.coldReport = report;
        this.state.firstTurnDigest = firstTurnDigest;
        this.state.chargedMicroUsd += turnCostMicroUsd;
        this.state.status = 'cold_sealed';
        this.persist();

        return { ok: true, firstTurnDigest, errors: [] };
    }

    prepareDisclosureOutbox(seq = 2): { ok: boolean; intent: DisclosureOutboxIntent | null; brief: SealedBriefPackage | null; reason: string } {
        if (this.state.status === 'invalidated') {
            return { ok: false, intent: null, brief: null, reason: `attempt is invalidated: ${this.state.invalidationReason}` };
        }
        if (this.state.status === 'disclosure_persisted' && this.state.outboxIntent !== null) {
            return { ok: true, intent: this.state.outboxIntent, brief: this.sealedBrief, reason: 'existing durable outbox intent reused' };
        }
        if (this.state.status !== 'cold_sealed' || this.state.firstTurnDigest === null) {
            return { ok: false, intent: null, brief: null, reason: 'cannot disclose brief before Turn 1 cold discovery is durably sealed' };
        }

        const deliveryToken = digestOfJson({
            sessionId: this.state.sessionId,
            attempt: this.state.attempt,
            treeOid: this.state.treeOid,
            briefDigest: this.state.briefDigest,
            firstTurnDigest: this.state.firstTurnDigest,
            seq,
        });
        const intent: DisclosureOutboxIntent = {
            sessionId: this.state.sessionId,
            attempt: this.state.attempt,
            treeOid: this.state.treeOid,
            briefDigest: this.state.briefDigest,
            firstTurnDigest: this.state.firstTurnDigest,
            seq,
            deliveryToken,
            recordedAt: new Date().toISOString(),
        };

        this.state.outboxIntent = intent;
        this.state.status = 'disclosure_persisted';
        this.persist();

        return { ok: true, intent, brief: this.sealedBrief, reason: 'durable outbox disclosure intent persisted; resume same session' };
    }

    /**
     * Handles an interruption after disclosure intent:
     * - Terminal `invalidated` stays invalidated (NEVER returns `resend` and NEVER double-charges!).
     * - Permits `resend` ONLY from `disclosure_persisted` with proven idempotent delivery on the
     *   exact same session/tree/deliveryToken and zero leakage.
     */
    handleTurn2Interruption(input: {
        idempotentDeliveryProven: boolean;
        deliveryToken: Digest | null;
        sessionAlive: boolean;
        currentTreeOid: Oid;
        leakageDetected: boolean;
        incurredCostMicroUsd: number;
    }): { action: 'resend' | 'invalidate_and_restart' | 'invalidate_budget_exhausted'; reason: string } {
        if (this.state.status === 'invalidated') {
            const remaining = this.preregisteredBudgetMicroUsd - this.state.chargedMicroUsd;

            return {
                action: remaining > 0 ? 'invalidate_and_restart' : 'invalidate_budget_exhausted',
                reason: `attempt already invalidated (${this.state.invalidationReason}); resend forbidden`,
            };
        }

        if (this.state.status !== 'disclosure_persisted' || this.state.outboxIntent === null) {
            return { action: 'invalidate_budget_exhausted', reason: `cannot handle Turn 2 interruption in status="${this.state.status}"` };
        }

        const canResend = input.idempotentDeliveryProven
            && input.sessionAlive
            && !input.leakageDetected
            && input.currentTreeOid === this.state.treeOid
            && input.deliveryToken === this.state.outboxIntent.deliveryToken;

        if (canResend) {
            return { action: 'resend', reason: 'idempotent delivery proven on same session and pinned tree; safe to resend Turn 2' };
        }

        const reasons: string[] = [];

        if (!input.idempotentDeliveryProven || input.deliveryToken !== this.state.outboxIntent.deliveryToken) reasons.push('ambiguous delivery');
        if (!input.sessionAlive) reasons.push('lost session');
        if (input.currentTreeOid !== this.state.treeOid) reasons.push('changed subject tree');
        if (input.leakageDetected) reasons.push('disclosure leakage detected');

        this.state.chargedMicroUsd += Math.max(0, input.incurredCostMicroUsd);
        this.state.status = 'invalidated';
        this.state.invalidationReason = reasons.join(', ');
        this.persist();

        const remaining = this.preregisteredBudgetMicroUsd - this.state.chargedMicroUsd;

        if (remaining > 0) {
            return {
                action: 'invalidate_and_restart',
                reason: `attempt invalidated (${this.state.invalidationReason}) and charged (${this.state.chargedMicroUsd} microUSD); restart both turns under a new attempt (remaining budget ${remaining} microUSD)`,
            };
        }

        return {
            action: 'invalidate_budget_exhausted',
            reason: `attempt invalidated (${this.state.invalidationReason}) and charged (${this.state.chargedMicroUsd} microUSD); preregistered budget exhausted`,
        };
    }

    /**
     * Turn 2 reconciliation: requires EVERY final finding to resolve exactly once to a cold
     * disposition OR a distinct post-disclosure discovery, validates coverage against pinned
     * `auditedPaths`, validates cryptographic `walkProblems`, and persists the complete result!
     */
    recordPostDisclosureResult(
        result: PostDisclosureResult,
        turnCostMicroUsd: number,
        walkOptions: WalkValidationOptions = {},
    ): { ok: boolean; errors: readonly string[]; retractionsPreserved: readonly ColdCandidateDisposition[] } {
        const errors: string[] = [];

        if (this.state.status !== 'disclosure_persisted' || this.state.outboxIntent === null || this.state.coldReport === null) {
            return { ok: false, errors: [`cannot record Turn 2 result in status "${this.state.status}"`], retractionsPreserved: [] };
        }
        if (result.sessionId !== this.state.sessionId) {
            errors.push(`Turn 2 must resume the SAME session "${this.state.sessionId}" (got "${result.sessionId}")`);
        }
        if (result.treeOid !== this.state.treeOid) {
            errors.push(`Turn 2 treeOid ${result.treeOid} != pinned ${this.state.treeOid}`);
        }
        if (result.briefDigest !== this.state.briefDigest) {
            errors.push(`Turn 2 briefDigest ${result.briefDigest} != sealed ${this.state.briefDigest}`);
        }
        if (result.firstTurnDigest !== this.state.firstTurnDigest) {
            errors.push(`Turn 2 firstTurnDigest ${result.firstTurnDigest} != sealed ${this.state.firstTurnDigest}`);
        }

        const coldIds = new Set(this.state.coldReport.coldCandidates.map((c) => c.candidateId));
        const seenDisp = new Set<string>();
        const findingIds = new Set(result.findings.map((f) => f.id));
        const retractions: ColdCandidateDisposition[] = [];
        const originCountByFinding = new Map<string, number>();

        for (const disp of result.coldDispositions) {
            if (!coldIds.has(disp.candidateId)) {
                errors.push(`coldDisposition references unknown cold candidateId "${disp.candidateId}"`);
            }
            if (seenDisp.has(disp.candidateId)) {
                errors.push(`duplicate coldDisposition for "${disp.candidateId}"`);
            }
            seenDisp.add(disp.candidateId);
            if (disp.reason.trim() === '') {
                errors.push(`coldDisposition for "${disp.candidateId}" missing reason`);
            }
            if (disp.disposition === 'confirmed' || disp.disposition === 'refined') {
                if (disp.findingId === null || !findingIds.has(disp.findingId)) {
                    errors.push(`coldDisposition "${disp.candidateId}" (${disp.disposition}) must link an existing findingId`);
                } else {
                    originCountByFinding.set(disp.findingId, (originCountByFinding.get(disp.findingId) ?? 0) + 1);
                }
            } else if (disp.disposition === 'retracted') {
                retractions.push(disp);
            }
        }

        for (const cid of coldIds) {
            if (!seenDisp.has(cid)) {
                errors.push(`Turn 2 omitted disposition for cold candidate "${cid}" (must confirm, refine, or explicitly retract)`);
            }
        }

        const seenNewIds = new Set<string>();

        for (const nd of result.newDiscoveries) {
            if (nd.origin !== 'post_disclosure') {
                errors.push(`newDiscovery "${nd.findingId}" must carry origin="post_disclosure"`);
            }
            if (coldIds.has(nd.findingId)) {
                errors.push(`newDiscovery "${nd.findingId}" collides with a Turn 1 cold candidateId`);
            }
            if (seenNewIds.has(nd.findingId)) {
                errors.push(`duplicate newDiscovery "${nd.findingId}"`);
            }
            seenNewIds.add(nd.findingId);
            if (!findingIds.has(nd.findingId)) {
                errors.push(`newDiscovery "${nd.findingId}" must also be listed in findings`);
            } else {
                originCountByFinding.set(nd.findingId, (originCountByFinding.get(nd.findingId) ?? 0) + 1);
            }
        }

        // EVERY final finding MUST resolve EXACTLY ONCE to a cold disposition or a post-disclosure discovery!
        for (const f of result.findings) {
            const count = originCountByFinding.get(f.id) ?? 0;

            if (count === 0) {
                errors.push(`final finding "${f.id}" has unknown origin (must resolve to a coldDisposition or newDiscovery)`);
            } else if (count > 1) {
                errors.push(`final finding "${f.id}" was claimed ${count} times across coldDispositions/newDiscoveries`);
            }
        }

        if (result.coverage.length === 0) {
            errors.push('Turn 2 must report non-empty coverage');
        }
        if (this.auditedPaths.length > 0) {
            const coveredPaths = new Set(result.coverage.map((c) => c.path.trim()));

            for (const reqPath of this.auditedPaths) {
                if (!coveredPaths.has(reqPath)) {
                    errors.push(`Turn 2 coverage omits pinned audited path "${reqPath}"`);
                }
            }
        }

        errors.push(...requirementReviewProblems([...this.requiredObligations], result.requirementReview, result.findings));
        errors.push(...walkProblems([...this.sealedBrief.story], result.walk, result.findings, {
            ...walkOptions,
            requireStepIds: true,
        }));

        if (errors.length > 0) {
            return { ok: false, errors, retractionsPreserved: [] };
        }

        this.state.chargedMicroUsd += Math.max(0, turnCostMicroUsd);
        this.state.retractedColdCandidates = retractions;
        this.state.reconciliation = result;
        this.state.status = 'completed';
        this.persist();

        return { ok: true, errors: [], retractionsPreserved: retractions };
    }
}
