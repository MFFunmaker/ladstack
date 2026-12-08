import type { ValidateFunction } from 'ajv';
import type { FormalFindingEnvelope } from './cards.ts';
import { digestOfJson } from './kernel.ts';
import type { Digest, FreshField, Phase, PhaseContract, Schema } from './kernel.ts';
import type { Allowed, Domain, Lens, Mode } from './punch-list.ts';
import { compileSchema, describeSchemaErrors, findingSchema, resultSchema, resultShape } from './schemas.ts';

const standaloneFindingSchema: Record<string, unknown> = Object.fromEntries(
    Object.entries(findingSchema).filter(([keyword]) => keyword !== '$schema' && keyword !== '$id' && keyword !== '$defs'),
);
const findingSchemaDefs = (findingSchema['$defs'] ?? {}) as Record<string, unknown>;

export interface ReviewFinding {
    /** Absent in a run that was saved before findings had an ID. */
    id?: string;
    lens: Lens;
    severity: 'critical' | 'high' | 'medium' | 'low';
    /** Absent in a run that was saved before findings had a likelihood. */
    conditions?: string;
    likelihood?: 'deliberate' | 'routine' | 'uncommon' | 'rare';
    confidence: 'confirmed' | 'high-confidence' | 'hypothesis';
    title: string;
    /** For a person who knows the screens, not the code: the feature it affects, and how. Absent in runs saved before this field. */
    affects?: string;
    /** For the same person: who does what, when, for the defect to happen. Absent in runs saved before this field. */
    trigger?: string;
    location: string;
    fixed: boolean;
    /** The test that fails when the defect is present. Absent in a run that was saved before findings had one. */
    proofTest?: string | null;
}

/** A choice the agent made that nothing settled and that is not routine. */
export interface AgentDecision {
    decision: string;
    options: string[];
    chose: string;
    why: string;
    finding: string | null;
}

/** A standard the agent applied, or a compliance question for a person, in one domain. */
export interface DomainCheck {
    domain: Domain;
    kind: 'applied' | 'question';
    item: string;
    source: string | null;
    note: string;
}

/** One commit the runner makes for an agent whose sandbox cannot commit. */
export interface AgentCommit {
    message: string;
    paths: string[];
}

/** Whether a note from the ledger still holds, as an agent found it. */
export interface NoteReview {
    /** The note's handle. */
    note: string;
    /**
     * no-action: the note holds or records a fact, but asks for no change; the runner dismisses it. judge: it holds,
     * but only in a case that the risk bar sends to a person; the evidence says in plain words what it affects and how
     * it happens.
     */
    status: 'open' | 'resolved' | 'no-action' | 'judge';
    evidence: string;
}

/** What a remediation found about one of its audit's findings. */
export interface FindingReview {
    /** The finding's id, as the audit gave it. */
    finding: string;
    status: 'fixed' | 'disputed' | 'open';
    evidence: string;
}

/** What a review or an audit checked in one file that the reviewed commits change. */
export interface CoverageEntry {
    path: string;
    /** The functions, rules, templates, or tests in the file that the agent checked. */
    units: string[];
    /** The lenses, sieves, and case-table rows it checked them with. */
    checks: string;
    result: 'clean' | 'findings' | 'no-behavior';
}

/**
 * One entry of an audit brief: a claim that the work must keep, where the code keeps it, and how it could be false.
 * A model that read the finished code writes it, and the auditor starts from it.
 */
export interface BriefEntry {
    /** A requirement's or a decision's ID, or the name of a domain rule. */
    subject: string;
    claim: string;
    /** Each place that implements or proves the claim, as path:line and a name. */
    loci: string[];
    /** What the code branches on there: inputs, states, constants, and comparisons, with their values. */
    conditions: string;
    /** Each way the claim could be false in this code, as a question that names code. */
    questions: string[];
}

/** An audit's verdict on one requirement of the punch list. */
export interface RequirementReview {
    requirement: string;
    /** unproven: the code may be right, but nothing proves it. */
    verdict: 'met' | 'broken' | 'unproven';
    evidence: string;
    /** What the requirement's tests actually prove, against what the requirement says. */
    proves: string;
    /** For broken: the finding's id. */
    finding: string | null;
}

/** One step of the punch list's main story, as an audit walked it through the code. */
export interface WalkStep {
    /** Optional cryptographic step binding: SHA256(canonicalJSON([storyDigest, ordinal, exactText])) (PL-3 R-3). */
    stepId?: string;
    step: string;
    verdict: 'holds' | 'breaks' | 'unproven';
    evidence: string;
    /** For breaks: the finding's id. */
    finding: string | null;
    /** For unproven: explicit statement of what evidence is missing. */
    missingEvidence?: string | null;
    /** Documented negative search supporting an absent implementation (when no locus exists in the tree). */
    negativeSearch?: string | null;
}

export interface TaskResult {
    status: 'done' | 'needs_input' | 'blocked';
    summary: string;
    /** recommended is the index of the recommended option. Results saved before that field existed don't have it. */
    questions: {
        question: string;
        options: string[];
        recommendation: string | null;
        recommended?: number | null;
        findingRefs?: string[];
        dispositionOnly?: boolean;
        kind?: 'rare-critical-disposition' | 'blocking';
    }[];
    /** Results saved before this field existed don't have it. */
    decisions?: AgentDecision[];
    /** Results saved before this field existed don't have it. */
    commits?: AgentCommit[];
    guidanceUsed: { file: string; why: string }[];
    steps: { step: number; status: 'done' | 'skipped'; evidence: string }[];
    findings: ReviewFinding[];
    /** Optional Wave 3 formal subject-bound findings (supporting null v1 location) (PL-3 R-2). */
    formalFindings?: FormalFindingEnvelope[];
    /** Results saved before this field existed don't have it. */
    domainChecks?: DomainCheck[];
    dependenciesAdded: { manager: 'composer' | 'npm'; name: string; version: string; planned: boolean; findings: string }[];
    commitMessage: string | null;
    noChange: string | null;
    notes: string[];
    /** The agent's check of each note the prompt listed. Results saved before this field existed don't have it. */
    noteReview?: NoteReview[];
    /** A remediation's account of each of its audit's findings. Results saved before this field existed don't have it. */
    findingReview?: FindingReview[];
    /** What a review or an audit checked in each changed file. Results saved before this field existed don't have it. */
    coverage?: CoverageEntry[];
    /** An audit brief's entries. Results saved before this field existed don't have it. */
    brief?: BriefEntry[];
    /** An audit brief's main story, one step in each entry. Results saved before this field existed don't have it. */
    story?: string[];
    /** A first audit's verdict on each requirement. Results saved before this field existed don't have it. */
    requirementReview?: RequirementReview[];
    /** A first audit's walk of the main story. Results saved before this field existed don't have it. */
    walk?: WalkStep[];
    /** What later tasks' agents must know. Results saved before this field existed don't have it. */
    handoff?: string | null;
}

/**
 * Checks an agent's task result. The schema stays within what every runtime's
 * structured output accepts, so the rule that needs_input carries questions is checked here.
 *
 * @return The problems found; empty when the result is valid.
 */
export function taskResultProblems(value: unknown): string[] {
    if (!resultShape(value)) {
        return describeSchemaErrors(resultShape.errors, (pointer) => (pointer === '' ? 'result' : `result${pointer}`));
    }

    const result = value as TaskResult;

    if (result.status === 'needs_input' && result.questions.length === 0) {
        return ['result.questions: status needs_input requires at least one question'];
    }

    const misplaced = result.questions.findIndex((question) => question.recommended != null && (question.recommended < 0 || question.recommended >= question.options.length));

    if (misplaced !== -1) {
        return [`result.questions[${misplaced}].recommended: must be the index of one of its options, from 0, or null`];
    }

    const ids = result.findings.map((finding) => finding.id);
    const repeated = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];

    if (repeated.length > 0) {
        return [`result.findings: ${repeated.join(', ')} is used by more than one finding; give each finding its own id`];
    }

    const paths = (result.commits ?? []).flatMap((commit) => commit.paths);
    const shared = [...new Set(paths.filter((path, index) => paths.indexOf(path) !== index))];

    if (shared.length > 0) {
        return [`result.commits: ${shared.join(', ')} is in more than one commit; a path can be in one commit only, so put the fixes that change it in one commit`];
    }

    if ((result.commits ?? []).some((commit) => commit.paths.length === 0)) {
        return ['result.commits: each commit must list at least one path'];
    }

    return [];
}

/**
 * A done result accounts for every numbered step of its playbook, once and in
 * order, each with evidence, so a skipped step is a visible decision rather
 * than a silent one.
 *
 * @return The problems found; empty when the steps are complete.
 */
export function stepProblems(result: TaskResult, playbookSteps: number): string[] {
    const numbers = result.steps.map((entry) => entry.step);
    const expected = Array.from({ length: playbookSteps }, (_, index) => index + 1);
    const problems: string[] = [];

    if (numbers.join() !== expected.join()) {
        problems.push(`result.steps: lists steps ${numbers.join(', ') || 'none'}, but the playbook has steps 1 to ${playbookSteps}; give each one entry, in order`);
    }

    for (const entry of result.steps) {
        if (entry.evidence.trim() === '') {
            problems.push(`result.steps: step ${entry.step} is ${entry.status} without evidence`);
        }
    }

    return problems;
}

/** The words of a question, for finding the same question asked twice: lower case, letters and digits only. */
export function questionKey(text: string): string {
    return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * The IDs in `ids` that `text` names as standalone tokens (AU-44).
 * Uses a single canonical token boundary grammar: letters, digits, `_`, `-`, and internal `.`
 * (e.g. `F-1.extra`, `R-1.2`, while still matching sentence-final periods like `"Fixes F-1."`)
 * belong to the token, and longer matched IDs from `ids` claim their spans so a prefix ID
 * cannot double-match inside a more specific ID (e.g. `F-1` inside `F-1.extra` or `F-1/a`).
 */
export function findingIdsIn(text: string, ids: string[]): string[] {
    const escape = (id: string): string => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patternFor = (id: string): RegExp => new RegExp(
        `(?<![A-Za-z0-9_-])(?<![A-Za-z0-9_-]\\.)${escape(id)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
        'g',
    );

    const uniqueByLength = [...new Set(ids.filter((id) => id !== ''))].sort((a, b) => b.length - a.length);
    const claimed: [number, number][] = [];
    const matched = new Set<string>();

    for (const id of uniqueByLength) {
        for (const m of text.matchAll(patternFor(id))) {
            const start = m.index;
            const end = start + m[0].length;
            const insideLonger = claimed.some(([cStart, cEnd]) => start >= cStart && end <= cEnd);

            if (!insideLonger) {
                matched.add(id);
                claimed.push([start, end]);
            }
        }
    }

    return ids.filter((id) => matched.has(id));
}

// ============================================================================
// Wave 1 Exact Phase Schema Projection & Decoder (PL-1 R-2)
// ============================================================================

const closedObj = (properties: Record<string, unknown>): Schema => ({
    type: 'object',
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
});
const arrOf = (items: unknown, minItems = 0, maxItems = 256, uniqueItems = false): Schema => ({
    type: 'array',
    items,
    minItems,
    maxItems,
    uniqueItems,
});
const enumOf = (...values: string[]): Schema => ({ type: 'string', enum: values });
const intRange = (minimum: number, maximum: number): Schema => ({ type: 'integer', minimum, maximum });
const nonBlankStr: Schema = { type: 'string', minLength: 1, maxLength: 1024, pattern: '\\S' };

const compiledPhaseValidators = new Map<Digest, ValidateFunction>();

export interface ProjectedPhaseWire {
    schema: Schema;
    runtimeSchema: Schema;
    schemaDigest: Digest;
}

/**
 * Projects a closed, phase-specific JSON Schema from canonical `result.schema.json`
 * field definitions so fresh turns only owe applicable fields (PL-1 R-2).
 */
export function phaseWire(contract: PhaseContract): ProjectedPhaseWire {
    const baseProps = (resultSchema['properties'] ?? {}) as Record<string, unknown>;
    const selected: Record<string, unknown> = {};

    for (const field of contract.fields) {
        if (!Object.hasOwn(baseProps, field)) {
            throw new Error(`phaseWire: unknown result field "${field}"`);
        }

        selected[field] = baseProps[field];
    }

    const reserved = new Set<string>(['status', 'summary', 'questions', ...contract.fields]);

    for (const extraKey of Object.keys(contract.extra)) {
        if (reserved.has(extraKey)) {
            throw new Error(`duplicate field "${extraKey}" in phaseWire extra schema`);
        }
    }

    const done = (): Schema => {
        const props: Record<string, unknown> = {
            status: enumOf('done'),
            summary: baseProps['summary'],
            ...selected,
            ...contract.extra,
        };
        const required = Object.keys(props);

        if (contract.fields.includes('findings') && !Object.hasOwn(props, 'formalFindings')) {
            props['formalFindings'] = {
                type: 'array',
                items: standaloneFindingSchema,
            };
        }

        return {
            type: 'object',
            additionalProperties: false,
            required,
            properties: props,
        };
    };
    const ask = closedObj({
        status: enumOf('needs_input'),
        summary: baseProps['summary'],
        questions: baseProps['questions'],
        ...(contract.linkQuestions
            ? {
                subjects: arrOf(closedObj({
                    questionIndex: intRange(0, 255),
                    findingRefs: arrOf(nonBlankStr, 0, 128, true),
                })),
            }
            : {}),
    });
    const blocked = closedObj({
        status: enumOf('blocked'),
        summary: baseProps['summary'],
    });
    const successBuilders: Record<Phase, () => Schema | null> = {
        locate: () => closedObj({ symbolRefs: arrOf(nonBlankStr), missingContext: arrOf(nonBlankStr) }),
        predict: () => closedObj({ predictions: arrOf(closedObj({ caseId: nonBlankStr, expected: nonBlankStr }), 1, 128) }),
        diagnose: () => closedObj({
            causeA: nonBlankStr,
            causeB: nonBlankStr,
            probeId: nonBlankStr,
            predictionA: nonBlankStr,
            predictionB: nonBlankStr,
        }),
        edit: () => (contract.delta !== null ? closedObj({ delta: contract.delta }) : done()),
        ask: () => null,
        audit: () => (contract.cold !== null ? closedObj({ candidates: contract.cold, story: arrOf(nonBlankStr, 1, 128) }) : done()),
        remediate: done,
        notesReview: done,
    };
    const success = successBuilders[contract.phase]();
    const runtimeSchema: Schema = {
        ...closedObj({
            reply: { anyOf: success !== null ? [success, ask, blocked] : [ask, blocked] },
        }),
        ...(contract.fields.includes('findings') ? { $defs: findingSchemaDefs } : {}),
    };
    const schemaDigest = digestOfJson(runtimeSchema);
    const schema: Schema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: `urn:ladstack:schema:phase:${contract.phase}:${schemaDigest.slice(0, 16)}`,
        ...runtimeSchema,
    };

    return { schema, runtimeSchema, schemaDigest };
}

function validatorForPhaseWire(projected: ProjectedPhaseWire): ValidateFunction {
    const cached = compiledPhaseValidators.get(projected.schemaDigest);

    if (cached !== undefined) return cached;
    const compiled = compileSchema(projected.runtimeSchema);

    compiledPhaseValidators.set(projected.schemaDigest, compiled);

    return compiled;
}

/**
 * Builds the canonical `PhaseContract` for a task mode, selecting only the fields applicable
 * to that phase/consumer per Wave 1 Section 3 (PL-1 R-2).
 */
export function phaseContractForTask(input: {
    mode: Mode;
    allowed: Allowed;
    phase?: Phase;
    playbookDigest: Digest;
    expectedStepNumbers: readonly number[];
    hasDomains?: boolean;
    expectedHandles?: readonly string[];
    expectedFindingIds?: readonly string[];
    expectedPaths?: readonly string[];
    isFirstAudit?: boolean;
    hasHandoff?: boolean;
    linkQuestions?: boolean;
    delta?: Schema | null;
    cold?: Schema | null;
    extra?: Readonly<Record<string, Schema>>;
}): PhaseContract {
    const phase: Phase = input.phase ?? (
        input.mode === 'NOTES_REVIEW'
            ? 'notesReview'
            : input.mode === 'REMEDIATION'
                ? 'remediate'
                : (input.mode === 'AUDIT' || input.mode === 'CLOSING_AUDIT' || input.mode === 'AUDIT_BRIEF')
                    ? 'audit'
                    : 'edit'
    );
    const fields = new Set<FreshField>(['steps', 'guidanceUsed']);

    if (input.hasDomains === true) fields.add('domainChecks');
    if ((input.expectedHandles?.length ?? 0) > 0 || input.mode === 'NOTES_REVIEW') fields.add('noteReview');
    if (input.hasHandoff === true) fields.add('handoff');

    if (input.mode === 'AUDIT_BRIEF') {
        fields.add('brief');
        fields.add('story');
    } else if (input.mode === 'AUDIT' || input.mode === 'CLOSING_AUDIT') {
        fields.add('findings');
        fields.add('coverage');
        if (input.isFirstAudit === true) {
            fields.add('requirementReview');
            fields.add('walk');
        }
    } else if (input.mode === 'REMEDIATION') {
        fields.add('findingReview');
        fields.add('findings');
        fields.add('noChange');
        fields.add('dependenciesAdded');
    } else if (input.mode === 'NOTES_REVIEW') {
        fields.add('noteReview');
    } else if (input.allowed !== 'read-only') {
        fields.add('noChange');
        fields.add('decisions');
        fields.add('dependenciesAdded');
        if (input.mode === 'FEATURE_HARDENING' || input.mode === 'REVIEW_AND_FIX' || input.mode === 'POST_REVIEW') {
            fields.add('findings');
        }
        if (input.mode === 'REVIEW_AND_FIX' || input.mode === 'POST_REVIEW') {
            fields.add('coverage');
        }
    } else {
        fields.add('noChange');
    }

    return {
        phase,
        sourceMode: input.mode,
        fields: [...fields],
        delta: input.delta ?? null,
        cold: input.cold ?? null,
        extra: input.extra ?? {},
        linkQuestions: input.linkQuestions ?? false,
        playbookDigest: input.playbookDigest,
        expectedStepNumbers: [...input.expectedStepNumbers],
        expectedHandles: [...(input.expectedHandles ?? [])],
        expectedFindingIds: [...(input.expectedFindingIds ?? [])],
        expectedPaths: [...(input.expectedPaths ?? [])],
    };
}

export interface PhaseQuestionSubject {
    questionIndex: number;
    findingRefs: string[];
}

export type DecodedPhaseReply =
    | {
        ok: true;
        kind: 'progress';
        phase: Phase;
        payload: Record<string, unknown>;
        presentFields: ReadonlySet<string>;
        raw: unknown;
    }
    | {
        ok: true;
        kind: 'proposal';
        phase: Phase;
        result: TaskResult;
        extra: Record<string, unknown>;
        presentFields: ReadonlySet<string>;
        raw: unknown;
    }
    | {
        ok: true;
        kind: 'needs_input';
        phase: Phase;
        summary: string;
        questions: TaskResult['questions'];
        subjects: PhaseQuestionSubject[];
        presentFields: ReadonlySet<string>;
        raw: unknown;
    }
    | {
        ok: true;
        kind: 'blocked';
        phase: Phase;
        summary: string;
        presentFields: ReadonlySet<string>;
        raw: unknown;
    }
    | {
        ok: false;
        problems: string[];
        raw: unknown;
    };

/**
 * Decodes and validates a phase-projected wire payload directly against `phaseWire(contract)`
 * without routing it through the universal 21-field v1 validator. Tracks `presentFields` so
 * display defaults on omitted inapplicable fields can never be mistaken for proof (PL-1 R-2).
 */
export function decodePhase(contract: PhaseContract, wire: unknown): DecodedPhaseReply {
    const projected = phaseWire(contract);
    const validate = validatorForPhaseWire(projected);

    if (!validate(wire)) {
        const problems = describeSchemaErrors(validate.errors, (pointer) => (pointer === '' ? 'wire' : `wire${pointer}`));

        return { ok: false, problems, raw: wire };
    }

    const reply = (wire as { reply: Record<string, unknown> }).reply;
    const presentFields = new Set(Object.keys(reply));
    const status = reply['status'];

    if (status === 'blocked') {
        return {
            ok: true,
            kind: 'blocked',
            phase: contract.phase,
            summary: String(reply['summary'] ?? ''),
            presentFields,
            raw: wire,
        };
    }

    if (status === 'needs_input') {
        const questions = (reply['questions'] ?? []) as TaskResult['questions'];
        const problems: string[] = [];

        if (questions.length === 0) {
            problems.push('reply.questions: status needs_input requires at least one question');
        }

        questions.forEach((q, idx) => {
            if (q.recommended != null && (q.recommended < 0 || q.recommended >= q.options.length)) {
                problems.push(`reply.questions[${idx}].recommended: must be the index of one of its options, from 0, or null`);
            }
        });

        const subjects = (reply['subjects'] ?? []) as PhaseQuestionSubject[];

        if (contract.linkQuestions) {
            if (subjects.length !== questions.length) {
                problems.push(`reply.subjects: expected ${questions.length} subject row(s) matching questions, got ${subjects.length}`);
            } else {
                const seenIdx = new Set<number>();
                const allowedFindingIds = new Set(contract.expectedFindingIds);

                for (const row of subjects) {
                    if (row.questionIndex < 0 || row.questionIndex >= questions.length || seenIdx.has(row.questionIndex)) {
                        problems.push(`reply.subjects: invalid or duplicate questionIndex ${row.questionIndex}`);
                    }
                    seenIdx.add(row.questionIndex);

                    if (allowedFindingIds.size > 0) {
                        for (const ref of row.findingRefs) {
                            if (!allowedFindingIds.has(ref)) {
                                problems.push(`reply.subjects[${row.questionIndex}].findingRefs: unknown finding ref "${ref}"`);
                            }
                        }
                    }
                }
            }
        }

        if (problems.length > 0) {
            return { ok: false, problems, raw: wire };
        }

        return {
            ok: true,
            kind: 'needs_input',
            phase: contract.phase,
            summary: String(reply['summary'] ?? ''),
            questions,
            subjects,
            presentFields,
            raw: wire,
        };
    }

    if (status === 'done') {
        const problems: string[] = [];

        if (presentFields.has('steps') && contract.expectedStepNumbers.length > 0) {
            const steps = (reply['steps'] ?? []) as TaskResult['steps'];
            const actualNums = steps.map((entry) => entry.step);

            if (actualNums.join(',') !== contract.expectedStepNumbers.join(',')) {
                problems.push(`reply.steps: lists steps ${actualNums.join(', ') || 'none'}, expected ${contract.expectedStepNumbers.join(', ')}`);
            }

            for (const entry of steps) {
                if (entry.evidence.trim() === '') {
                    problems.push(`reply.steps: step ${entry.step} is ${entry.status} without evidence`);
                }
            }
        }

        if (presentFields.has('findings')) {
            const findings = (reply['findings'] ?? []) as ReviewFinding[];
            const ids = findings.map((f) => f.id);
            const repeated = [...new Set(ids.filter((id, idx) => id !== undefined && ids.indexOf(id) !== idx))];

            if (repeated.length > 0) {
                problems.push(`reply.findings: duplicate finding id(s) ${repeated.join(', ')}`);
            }
        }

        if (contract.phase === 'remediate' || (presentFields.has('findingReview') && contract.expectedFindingIds.length > 0)) {
            if (contract.expectedFindingIds.length > 0) {
                const findingReview = (reply['findingReview'] ?? []) as FindingReview[];
                const givenIds = findingReview.map((entry) => entry.finding.trim());
                const missing = contract.expectedFindingIds.filter((id) => !givenIds.includes(id));
                const extraIds = givenIds.filter((id) => !contract.expectedFindingIds.includes(id));
                const dupes = [...new Set(givenIds.filter((id, idx) => givenIds.indexOf(id) !== idx))];

                if (missing.length > 0) problems.push(`reply.findingReview: missing routed finding id(s) ${missing.join(', ')}`);
                if (extraIds.length > 0) problems.push(`reply.findingReview: unknown finding id(s) ${extraIds.join(', ')}`);
                if (dupes.length > 0) problems.push(`reply.findingReview: duplicate finding id(s) ${dupes.join(', ')}`);
            }
        }

        if (presentFields.has('coverage') && contract.expectedPaths.length > 0) {
            const coverage = (reply['coverage'] ?? []) as CoverageEntry[];
            const givenPaths = coverage.map((entry) => entry.path.trim());
            const missingPaths = contract.expectedPaths.filter((p) => !givenPaths.includes(p));
            const extraPaths = givenPaths.filter((p) => !contract.expectedPaths.includes(p));
            const dupPaths = [...new Set(givenPaths.filter((p, idx) => givenPaths.indexOf(p) !== idx))];

            if (missingPaths.length > 0) problems.push(`reply.coverage: missing expected path(s) ${missingPaths.join(', ')}`);
            if (extraPaths.length > 0) problems.push(`reply.coverage: unexpected path(s) ${extraPaths.join(', ')}`);
            if (dupPaths.length > 0) problems.push(`reply.coverage: duplicate path(s) ${dupPaths.join(', ')}`);
        }

        if (contract.phase === 'notesReview' || (presentFields.has('noteReview') && contract.expectedHandles.length > 0)) {
            const noteReview = (reply['noteReview'] ?? []) as NoteReview[];
            const givenHandles = noteReview.map((entry) => entry.note.trim());
            const missing = contract.expectedHandles.filter((h) => !givenHandles.includes(h));
            const extraHandles = givenHandles.filter((h) => !contract.expectedHandles.includes(h));
            const dupes = [...new Set(givenHandles.filter((h, idx) => givenHandles.indexOf(h) !== idx))];

            if (missing.length > 0) problems.push(`reply.noteReview: missing required handle(s) ${missing.join(', ')}`);
            if (extraHandles.length > 0) problems.push(`reply.noteReview: unexpected handle(s) ${extraHandles.join(', ')}`);
            if (dupes.length > 0) problems.push(`reply.noteReview: duplicate handle(s) ${dupes.join(', ')}`);
        }

        if (problems.length > 0) {
            return { ok: false, problems, raw: wire };
        }

        const extra: Record<string, unknown> = {};

        for (const extraKey of Object.keys(contract.extra)) {
            if (Object.hasOwn(reply, extraKey)) {
                extra[extraKey] = reply[extraKey];
            }
        }

        const result: TaskResult = {
            status: 'done',
            summary: String(reply['summary'] ?? ''),
            questions: [],
            guidanceUsed: (reply['guidanceUsed'] as TaskResult['guidanceUsed'] | undefined) ?? [],
            steps: (reply['steps'] as TaskResult['steps'] | undefined) ?? [],
            findings: (reply['findings'] as ReviewFinding[] | undefined) ?? [],
            ...(presentFields.has('formalFindings') ? { formalFindings: reply['formalFindings'] as FormalFindingEnvelope[] } : {}),
            dependenciesAdded: (reply['dependenciesAdded'] as TaskResult['dependenciesAdded'] | undefined) ?? [],
            commitMessage: null,
            noChange: (reply['noChange'] as string | null | undefined) ?? null,
            notes: [],
            ...(presentFields.has('decisions') ? { decisions: reply['decisions'] as AgentDecision[] } : {}),
            ...(presentFields.has('domainChecks') ? { domainChecks: reply['domainChecks'] as DomainCheck[] } : {}),
            ...(presentFields.has('noteReview') ? { noteReview: reply['noteReview'] as NoteReview[] } : {}),
            ...(presentFields.has('findingReview') ? { findingReview: reply['findingReview'] as FindingReview[] } : {}),
            ...(presentFields.has('coverage') ? { coverage: reply['coverage'] as CoverageEntry[] } : {}),
            ...(presentFields.has('brief') ? { brief: reply['brief'] as BriefEntry[] } : {}),
            ...(presentFields.has('story') ? { story: reply['story'] as string[] } : {}),
            ...(presentFields.has('requirementReview') ? { requirementReview: reply['requirementReview'] as RequirementReview[] } : {}),
            ...(presentFields.has('walk') ? { walk: reply['walk'] as WalkStep[] } : {}),
            ...(presentFields.has('handoff') ? { handoff: reply['handoff'] as string | null } : {}),
        };

        return {
            ok: true,
            kind: 'proposal',
            phase: contract.phase,
            result,
            extra,
            presentFields,
            raw: wire,
        };
    }

    // Non-terminal progress phase (`locate`, `predict`, `diagnose`, `edit` with `delta`, `audit` with `cold`).
    return {
        ok: true,
        kind: 'progress',
        phase: contract.phase,
        payload: reply,
        presentFields,
        raw: wire,
    };
}
