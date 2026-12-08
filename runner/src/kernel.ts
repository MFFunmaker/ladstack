import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { RepositoryConfig } from './config.ts';
import type { Runtime } from './profiles.ts';
import type { After, Allowed, Mode, PunchList } from './punch-list.ts';
import type { TaskResult } from './result.ts';
import type { Likelihood, Severity } from './risk.ts';

/** Full Git object ID in the repository's actual object format (40 hex for SHA-1, 64 hex for SHA-256). */
export type Oid = string;

/** Lowercase 64-hex SHA-256 digest of bytes or canonical JSON. */
export type Digest = string;

/** Occurrence-scoped task identity: [runId, zero-based listOccurrence, taskId]. */
export type TaskKey = readonly [run: string, listOccurrence: number, task: string];

/** Occurrence- and attempt-scoped identity: [runId, zero-based listOccurrence, taskId, positive attempt]. */
export type AttemptKey = readonly [run: string, listOccurrence: number, task: string, attempt: number];

/** Stable subject identity bound to its originating attempt. */
export type Subject = readonly [origin: AttemptKey, kind: 'finding' | 'obligation', id: string];

export interface ControlVersion {
    list: Digest;
    authority: Digest;
    policy: Digest;
    deployment: Digest;
    inventory: Digest;
    registry: Digest;
    environment: Digest;
    generation: number;
}

export interface GateReceipt {
    candidate: Oid;
    tree: Oid;
    parents: readonly [Oid, Oid];
    controls: ControlVersion;
    oracle: Digest;
    observations: readonly Digest[];
}

export interface PublicationCheckout {
    path: string;
    gitDir: string;
    originalRef: string;
    head: Oid;
}

export type PublicationPhase =
    | 'building'
    | 'testing'
    | 'decision'
    | 'repair'
    | 'authorized'
    | 'installing'
    | 'published'
    | 'no-change'
    | 'external'
    | 'recovery';

export interface Publication {
    id: string;
    revision: number;
    run: string;
    occurrence: number;
    baseRef: string;
    topicRef: string;
    B: Oid;
    H: Oid;
    C: Oid | null;
    controls: ControlVersion;
    gate: GateReceipt | null;
    group: Digest | null;
    authorization: Digest | null;
    skip: readonly TaskKey[];
    deleteTopic: boolean;
    after: After;
    checkout: PublicationCheckout | null;
    phase: PublicationPhase;
    /** Whether publication came from automatic finishPunchList or explicit operator merge. */
    by?: 'runner' | 'operator';
    /** Exact operator message or reason when held, conflicted, or in recovery. */
    reason?: string | null;
    /** Recorded candidate-bound operator reply receipts, keyed by requestId. */
    replies?: Record<string, GroupReplyReceipt>;
    /** Repair jobs already admitted, keyed by `${group}:${subjectKey}` so retries cannot duplicate work. */
    admittedRepairs?: string[];
    /** Active or completed bounded repair job admitted from a Fix decision. */
    repairJob?: {
        id: string;
        group: Digest;
        taskId: string;
        verifyTaskId: string;
        subjects: readonly CriticalSubjectCard[];
        admittedAt: string;
        status: 'pending' | 'completed';
    } | null;
    /** True once post-publish checkout reattach, topic deletion, and pending-ref cleanup have completed. */
    cleanupDone?: boolean;
}

export interface GroupDecision {
    subject: Subject;
    choice: 'Accept' | 'Fix';
    reason?: string;
}

export interface GroupReply {
    requestId: string;
    run: string;
    occurrence: number;
    revision: number;
    group: Digest;
    decisions: readonly GroupDecision[];
    actor?: string;
    at?: string;
}

export interface RecordedGroupDecision {
    subject: Subject;
    subjectKey: string;
    choice: 'Accept' | 'Fix';
    reason: string;
}

export interface GroupReplyReceipt {
    requestId: string;
    group: Digest;
    revision: number;
    actor: string;
    at: string;
    outcome: 'authorized' | 'repair';
    accepted: readonly string[];
    fixed: readonly string[];
    /** Normalized per-subject choices and operator reasons preserved durably on the receipt. */
    decisions: readonly RecordedGroupDecision[];
    replyDigest: Digest;
}

export interface PriorCriticalDecision {
    choice: 'Accept' | 'Fix';
    reason: string;
    candidate: Oid;
    at: string;
    actor: string;
}

export interface CriticalSubjectCard {
    subject: Subject;
    subjectKey: string;
    task: string;
    findingId: string;
    severity: Severity;
    likelihood: Likelihood | null;
    title: string;
    location: string;
    affects: string | null;
    trigger: string | null;
    consequence: string | null;
    evidence: string;
    disputed: boolean;
    status: 'open' | 'disputed';
    choices: readonly ['Accept', 'Fix'];
    /** Most recent operator disposition recorded for this exact subject on an earlier candidate in this run. */
    priorDecision?: PriorCriticalDecision | null;
    /** Optional note supplied by the operator when choosing Fix, forwarded as guidance to the repair agent. */
    operatorNote?: string | null;
}

export interface PendingCriticalGroup {
    run: string;
    occurrence: number;
    revision: number;
    B: Oid;
    H: Oid;
    C: Oid;
    group: Digest;
    controls: ControlVersion;
    subjects: readonly CriticalSubjectCard[];
}

/** Deterministic canonical JSON encoding: object keys sorted lexically, array order preserved. */
export function canonicalJson(value: unknown): string {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }

    if (Array.isArray(value)) {
        return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
    }

    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();

    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

/** Lowercase hex SHA-256 of raw UTF-8 text or bytes. */
export function sha256Hex(input: string | Uint8Array): Digest {
    return createHash('sha256').update(input).digest('hex');
}

/** Lowercase hex SHA-256 of canonical JSON. */
export function digestOfJson(value: unknown): Digest {
    return sha256Hex(canonicalJson(value));
}

/** Stable string encoding for a TaskKey. */
export function taskKeyString(key: TaskKey): string {
    return `${key[0]}/${key[1]}/${key[2]}`;
}

/** Stable string encoding for an AttemptKey. */
export function attemptKeyString(key: AttemptKey): string {
    return `${key[0]}/${key[1]}/${key[2]}#${key[3]}`;
}

/** Stable string encoding for a Subject. */
export function subjectKeyString(subject: Subject): string {
    return `${attemptKeyString(subject[0])}:${subject[1]}:${subject[2]}`;
}

/** Occurrence-scoped identifier for a punch list inside a run. */
export function occurrenceId(occurrence: number, punchListId: string): string {
    return `${occurrence}:${punchListId}`;
}

/** Parses an occurrence-scoped selector of the form `<index>:<id>` or bare `<id>`. */
export function parseOccurrenceSelector(selector: string): { occurrence: number | null; id: string } {
    const match = /^(\d+):(.+)$/.exec(selector);

    if (match !== null) {
        return { occurrence: Number(match[1]), id: match[2]! };
    }

    return { occurrence: null, id: selector };
}

/** Computes the candidate-bound grouped Critical decision digest. */
export function computeGroupDigest(input: {
    run: string;
    occurrence: number;
    B: Oid;
    H: Oid;
    C: Oid;
    controls: ControlVersion;
    subjectKeys: readonly string[];
}): Digest {
    return digestOfJson({
        version: 1,
        run: input.run,
        occurrence: input.occurrence,
        B: input.B,
        H: input.H,
        C: input.C,
        controls: input.controls,
        subjects: [...input.subjectKeys].sort(),
    });
}

// ============================================================================
// Wave 1 Unified Kernel Contracts, Authority Pinning, and Obligation Compiler
// ============================================================================

export type CliRuntime = Exclude<Runtime, 'endpoint'>;
export type Schema = Record<string, unknown>;
export type Phase = 'locate' | 'predict' | 'edit' | 'diagnose' | 'ask' | 'audit' | 'remediate' | 'notesReview';
export type FreshField = Exclude<keyof TaskResult, 'status' | 'summary' | 'questions' | 'notes' | 'commits' | 'commitMessage'>;

export type ExecutionProfile = {
    profileId: string;
    producer: string;
    family: string;
    model: string;
    build: string;
    quantization: string | null;
} & (
    | { tier: 'frontier'; transport: 'desktop'; runtime: CliRuntime; effort: string }
    | {
        tier: '2A' | '2B';
        transport: 'endpoint' | 'qualified-wrapper';
        backendId: string;
        deploymentDigest: Digest;
        effort: { parameter: string; value: string } | null;
    }
);

export type ObligationKind = 'behavior' | 'structure' | 'judgment';
export type ObligationDisposition = 'required' | 'deferred' | 'rejected';

export interface Obligation {
    id: string;
    sourcePointer: string;
    claim: string;
    kind: ObligationKind;
    disposition: ObligationDisposition;
    reason: string | null;
    checkIds: readonly string[];
}

export interface PhaseContract {
    phase: Phase;
    sourceMode: Mode;
    fields: readonly FreshField[];
    delta: Schema | null;
    cold: Schema | null;
    extra: Readonly<Record<string, Schema>>;
    linkQuestions: boolean;
    playbookDigest: Digest;
    expectedStepNumbers: readonly number[];
    expectedHandles: readonly string[];
    expectedFindingIds: readonly string[];
    expectedPaths: readonly string[];
}

export interface CompilationTarget {
    key: AttemptKey;
    baseOid: Oid;
    controls: ControlVersion;
    allowed: Allowed;
    writablePaths: readonly string[];
    immutablePaths: readonly string[];
    reportPath: string | null;
    obligations: readonly Obligation[];
    contract: PhaseContract;
    execution: ExecutionProfile;
}

export interface AssertionObservation {
    caseId: string;
    assertionId: string;
    executions: number;
    status: 'pass' | 'assertionFailure' | 'skipped' | 'error' | 'unknown';
    expectedDigest: Digest;
    actualRef: string | null;
    failureSignature: Digest | null;
}

export type ObservationRole = 'baseline' | 'candidate' | 'neighbor' | 'adverse' | 'sealed' | 'integration';
export type ObservationOutcome = 'pass' | 'assertionFailure' | 'noCases' | 'error' | 'timeout' | 'unavailable' | 'unproven';

export interface Observation {
    key: AttemptKey;
    observationId: string;
    nonce: string;
    obligationId: string;
    checkId: string;
    role: ObservationRole;
    subjectKind: 'tree' | 'commit';
    subjectOid: Oid;
    treeOid: Oid;
    overlayDigest: Digest | null;
    oracleDigest: Digest;
    fixtureDigest: Digest;
    registryDigest: Digest;
    environmentId: Digest;
    selectedCases: readonly string[];
    executed: readonly AssertionObservation[];
    outcome: ObservationOutcome;
    artifactRef: Digest;
}

export interface AuthoritySourceIdentity {
    dev: number;
    ino: number;
    size: number;
    mtimeMs?: number;
}

export interface AuthorityManifestEntry {
    sourcePointer: string;
    logicalPath: string;
    resolvedPath: string;
    present: boolean;
    sourceIdentity: AuthoritySourceIdentity | null;
    governs: string | null;
    version: string | null;
    sections: readonly string[] | null;
    contentHash: Digest | null;
    snapshotPath: string | null;
}

export interface AuthoritySnapshot {
    version: 1;
    listDigest: Digest;
    manifestDigest: Digest;
    entries: readonly AuthorityManifestEntry[];
    decisionsDigest: Digest;
}

export interface AuthorityDriftEntry {
    sourcePointer: string;
    logicalPath: string;
    expectedPresent: boolean;
    actualPresent: boolean;
    expectedHash: Digest | null;
    actualHash: Digest | null;
    expectedIdentity?: AuthoritySourceIdentity | null;
    actualIdentity?: AuthoritySourceIdentity | null;
}

function sameSourceIdentity(left: AuthoritySourceIdentity | null, right: AuthoritySourceIdentity | null): boolean {
    if (left === null || right === null) return left === right;

    return left.dev === right.dev
        && left.ino === right.ino
        && left.size === right.size
        && (left.mtimeMs ?? null) === (right.mtimeMs ?? null);
}

function captureRegularFileBytes(
    resolvedPath: string,
    snapshotDir?: string,
): { present: true; identity: AuthoritySourceIdentity; contentHash: Digest; snapshotPath: string | null } | { present: false } {
    let fd: number;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

    try {
        fd = openSync(resolvedPath, flags);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { present: false };
        }

        if (code === 'ELOOP') {
            throw new Error(`authority source "${resolvedPath}" must be a regular file (symlinks are forbidden)`);
        }

        if (code === 'ENXIO' || code === 'EAGAIN' || code === 'EWOULDBLOCK') {
            throw new Error(`authority source "${resolvedPath}" must be a regular file`);
        }

        throw error;
    }

    try {
        const beforeStat = fstatSync(fd);

        if (!beforeStat.isFile()) {
            throw new Error(`authority source "${resolvedPath}" must be a regular file`);
        }

        const bytes = readFileSync(fd);
        const afterStat = fstatSync(fd);
        const pathStat = lstatSync(resolvedPath);

        if (
            !afterStat.isFile()
            || !pathStat.isFile()
            || beforeStat.dev !== afterStat.dev
            || beforeStat.ino !== afterStat.ino
            || beforeStat.size !== afterStat.size
            || beforeStat.mtimeMs !== afterStat.mtimeMs
            || pathStat.dev !== beforeStat.dev
            || pathStat.ino !== beforeStat.ino
            || pathStat.size !== beforeStat.size
            || pathStat.mtimeMs !== beforeStat.mtimeMs
        ) {
            throw new Error(`authority source "${resolvedPath}" changed identity during capture`);
        }

        const contentHash = sha256Hex(bytes);
        let snapshotPath: string | null = null;

        if (snapshotDir !== undefined) {
            mkdirSync(snapshotDir, { recursive: true });
            const dest = join(snapshotDir, contentHash);

            if (!existsSync(dest)) {
                const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;

                writeFileSync(tmp, bytes);
                chmodSync(tmp, 0o444);
                renameSync(tmp, dest);
            }

            snapshotPath = dest;
        }

        return {
            present: true,
            identity: { dev: beforeStat.dev, ino: beforeStat.ino, size: beforeStat.size, mtimeMs: beforeStat.mtimeMs },
            contentHash,
            snapshotPath,
        };
    } finally {
        closeSync(fd);
    }
}

/**
 * Captures and hashes every authority source, authoritative/task readFirst file,
 * consumed decision source, and owner-answers file (including recorded absence)
 * in deterministic order, optionally persisting immutable content-addressed snapshots (PL-1 R-1).
 */
export function captureAuthoritySnapshot(
    root: string,
    punchList: PunchList,
    config: Pick<RepositoryConfig, 'ownerAnswers'>,
    options: { listDigest?: Digest; snapshotDir?: string; strictMissing?: boolean } = {},
): AuthoritySnapshot {
    const strictMissing = options.strictMissing ?? true;
    const entries: AuthorityManifestEntry[] = [];
    const listDigest = options.listDigest ?? digestOfJson(punchList);
    const captureOne = (spec: {
        sourcePointer: string;
        logicalPath: string;
        governs: string | null;
        version: string | null;
        sections: readonly string[] | null;
        requiredRegularFile: boolean;
    }): void => {
        const resolvedPath = isAbsolute(spec.logicalPath) ? resolve(spec.logicalPath) : resolve(root, spec.logicalPath);
        const captured = captureRegularFileBytes(resolvedPath, options.snapshotDir);

        if (!captured.present && spec.requiredRegularFile && strictMissing) {
            throw new Error(`authority source "${spec.logicalPath}" (${spec.sourcePointer}) is missing at "${resolvedPath}"`);
        }

        entries.push({
            sourcePointer: spec.sourcePointer,
            logicalPath: spec.logicalPath,
            resolvedPath,
            present: captured.present,
            sourceIdentity: captured.present ? captured.identity : null,
            governs: spec.governs,
            version: spec.version,
            sections: spec.sections,
            contentHash: captured.present ? captured.contentHash : null,
            snapshotPath: captured.present ? captured.snapshotPath : null,
        });
    };

    punchList.authority.forEach((source, idx) => {
        captureOne({
            sourcePointer: `/authority/${idx}`,
            logicalPath: source.path,
            governs: source.governs,
            version: source.version ?? null,
            sections: null,
            requiredRegularFile: true,
        });
    });

    (punchList.readFirst ?? []).forEach((source, idx) => {
        captureOne({
            sourcePointer: `/readFirst/${idx}`,
            logicalPath: source.path,
            governs: source.role ?? null,
            version: null,
            sections: source.sections ?? null,
            requiredRegularFile: source.role === 'authoritative',
        });
    });

    punchList.tasks.forEach((task, taskIdx) => {
        (task.readFirst ?? []).forEach((source, idx) => {
            captureOne({
                sourcePointer: `/tasks/${taskIdx}/readFirst/${idx}`,
                logicalPath: source.path,
                governs: source.role ?? null,
                version: null,
                sections: source.sections ?? null,
                requiredRegularFile: source.role === 'authoritative',
            });
        });
    });

    (punchList.decisions ?? []).forEach((decision, idx) => {
        if (decision.source !== undefined && decision.source.trim() !== '') {
            captureOne({
                sourcePointer: `/decisions/${idx}/source`,
                logicalPath: decision.source,
                governs: `decision:${decision.id}`,
                version: decision.date ?? null,
                sections: null,
                requiredRegularFile: false,
            });
        }
    });

    captureOne({
        sourcePointer: '/config/ownerAnswers',
        logicalPath: config.ownerAnswers,
        governs: 'ownerAnswers',
        version: null,
        sections: null,
        requiredRegularFile: false,
    });

    const decisionsDigest = digestOfJson(
        (punchList.decisions ?? []).map((entry) => ({
            id: entry.id,
            decision: entry.decision,
            basis: entry.basis ?? null,
            date: entry.date ?? null,
            source: entry.source ?? null,
        })),
    );

    const manifestDigest = digestOfJson({
        version: 1,
        entries: entries.map((entry) => [
            entry.sourcePointer,
            entry.logicalPath,
            entry.present,
            entry.sourceIdentity === null
                ? null
                : [entry.sourceIdentity.dev, entry.sourceIdentity.ino, entry.sourceIdentity.size, entry.sourceIdentity.mtimeMs ?? null],
            entry.governs,
            entry.version,
            entry.sections,
            entry.contentHash,
        ]),
        decisionsDigest,
    });

    return {
        version: 1,
        listDigest,
        manifestDigest,
        entries,
        decisionsDigest,
    };
}

/**
 * Re-captures live authority files and compares against a pinned snapshot, detecting
 * any byte drift, appearance, or disappearance even when file paths and requirement IDs
 * did not change (PL-1 R-1).
 */
export function verifyAuthoritySnapshot(
    root: string,
    punchList: PunchList,
    config: Pick<RepositoryConfig, 'ownerAnswers'>,
    pinned: AuthoritySnapshot,
): { ok: true; current: AuthoritySnapshot } | { ok: false; current: AuthoritySnapshot | null; drifted: AuthorityDriftEntry[] } {
    let current: AuthoritySnapshot;

    try {
        current = captureAuthoritySnapshot(root, punchList, config, { listDigest: pinned.listDigest, strictMissing: false });
    } catch {
        const drifted: AuthorityDriftEntry[] = pinned.entries.map((entry) => {
            const exists = existsSync(entry.resolvedPath);

            return {
                sourcePointer: entry.sourcePointer,
                logicalPath: entry.logicalPath,
                expectedPresent: entry.present,
                actualPresent: exists,
                expectedHash: entry.contentHash,
                actualHash: null,
            };
        });

        return { ok: false, current: null, drifted };
    }

    if (current.manifestDigest === pinned.manifestDigest) {
        return { ok: true, current };
    }

    const byPointer = new Map(current.entries.map((entry) => [entry.sourcePointer, entry]));
    const drifted: AuthorityDriftEntry[] = [];

    for (const expected of pinned.entries) {
        const actual = byPointer.get(expected.sourcePointer);

        if (
            actual === undefined
            || actual.present !== expected.present
            || actual.contentHash !== expected.contentHash
            || !sameSourceIdentity(actual.sourceIdentity, expected.sourceIdentity)
        ) {
            drifted.push({
                sourcePointer: expected.sourcePointer,
                logicalPath: expected.logicalPath,
                expectedPresent: expected.present,
                actualPresent: actual?.present ?? false,
                expectedHash: expected.contentHash,
                actualHash: actual?.contentHash ?? null,
                expectedIdentity: expected.sourceIdentity,
                actualIdentity: actual?.sourceIdentity ?? null,
            });
        }
    }

    for (const actual of current.entries) {
        if (!pinned.entries.some((entry) => entry.sourcePointer === actual.sourcePointer)) {
            drifted.push({
                sourcePointer: actual.sourcePointer,
                logicalPath: actual.logicalPath,
                expectedPresent: false,
                actualPresent: actual.present,
                expectedHash: null,
                actualHash: actual.contentHash,
            });
        }
    }

    return { ok: false, current, drifted };
}

const STRUCTURAL_OBLIGATION_RE = /\b(?:schema|type|interface|architecture|module|contract|boundary|layer|import|export|phpstan|lint|frozen|dependency|migration|column|index|foreign\s+key|naming|refactor|structure|structural|retire|delete|remove)\b/i;
const JUDGMENT_OBLIGATION_RE = /\b(?:review|audit|judge|evaluate|assess|verify\s+readiness|brief|story|walk|document|explain|clarity|ergonomics)\b/i;

function inferObligationKind(claim: string): ObligationKind {
    if (STRUCTURAL_OBLIGATION_RE.test(claim)) return 'structure';
    if (JUDGMENT_OBLIGATION_RE.test(claim)) return 'judgment';

    return 'behavior';
}

/**
 * Compiles a closed, deterministic Obligation[] inventory from requirements, explicit v2
 * `tasks[].obligations`, nested task `steps` (`text` + `items`), task `outcomes`, material
 * `decisions`, `guardrails`, and `deliverables` (PL-1 R-1).
 */
export function compileObligations(punchList: PunchList, listDigest: Digest): Obligation[] {
    const ns = listDigest.slice(0, 12);
    const obligations: Obligation[] = [];
    const seenIds = new Set<string>();
    const pushUnique = (entry: Obligation): void => {
        if (seenIds.has(entry.id)) return;
        seenIds.add(entry.id);
        obligations.push(entry);
    };

    // 1. Requirements.
    (punchList.requirements ?? []).forEach((req, idx) => {
        pushUnique({
            id: req.id,
            sourcePointer: `/requirements/${idx}`,
            claim: (req.summary ?? req.id).trim(),
            kind: 'behavior',
            disposition: req.status === 'deferred' ? 'deferred' : req.status === 'rejected' ? 'rejected' : 'required',
            reason: req.status === 'deferred' || req.status === 'rejected' ? `requirement marked ${req.status}` : null,
            checkIds: [],
        });
    });

    // 2. Explicit v2 task obligations, nested steps (`text` and `items`), and task outcomes.
    punchList.tasks.forEach((task, taskIdx) => {
        for (const explicit of task.obligations ?? []) {
            pushUnique({
                id: explicit.id,
                sourcePointer: explicit.sourcePointer,
                claim: explicit.claim.trim(),
                kind: explicit.kind,
                disposition: 'required',
                reason: null,
                checkIds: [...explicit.checkIds],
            });
        }

        // Only compile material step/outcome clauses for build/remediation tasks (not read-only brief/audit tails).
        if (task.allowed !== 'read-only') {
            task.steps.forEach((step, stepIdx) => {
                if (typeof step === 'string') {
                    const claim = step.trim();

                    if (claim !== '') {
                        pushUnique({
                            id: `obl:${ns}:${task.id}:step:${stepIdx}`,
                            sourcePointer: `/tasks/${taskIdx}/steps/${stepIdx}`,
                            claim,
                            kind: inferObligationKind(claim),
                            disposition: 'required',
                            reason: null,
                            checkIds: [],
                        });
                    }
                } else {
                    const text = step.text.trim();

                    if (text !== '') {
                        pushUnique({
                            id: `obl:${ns}:${task.id}:step:${stepIdx}`,
                            sourcePointer: `/tasks/${taskIdx}/steps/${stepIdx}/text`,
                            claim: text,
                            kind: inferObligationKind(text),
                            disposition: 'required',
                            reason: null,
                            checkIds: [],
                        });
                    }

                    step.items.forEach((item, itemIdx) => {
                        const itemClaim = item.trim();

                        if (itemClaim !== '') {
                            pushUnique({
                                id: `obl:${ns}:${task.id}:step:${stepIdx}:item:${itemIdx}`,
                                sourcePointer: `/tasks/${taskIdx}/steps/${stepIdx}/items/${itemIdx}`,
                                claim: itemClaim,
                                kind: inferObligationKind(itemClaim),
                                disposition: 'required',
                                reason: null,
                                checkIds: [],
                            });
                        }
                    });
                }
            });

            task.outcomes.forEach((outcome, outIdx) => {
                const claim = outcome.trim();

                if (claim !== '') {
                    pushUnique({
                        id: `obl:${ns}:${task.id}:outcome:${outIdx}`,
                        sourcePointer: `/tasks/${taskIdx}/outcomes/${outIdx}`,
                        claim,
                        kind: inferObligationKind(claim),
                        disposition: 'required',
                        reason: null,
                        checkIds: [],
                    });
                }
            });
        }
    });

    // 3. Material decisions, guardrails, and deliverables.
    (punchList.decisions ?? []).forEach((decision, idx) => {
        const claim = decision.decision.trim();

        if (claim !== '') {
            pushUnique({
                id: `obl:${ns}:decision:${idx}`,
                sourcePointer: `/decisions/${idx}`,
                claim,
                kind: 'judgment',
                disposition: 'required',
                reason: null,
                checkIds: [],
            });
        }
    });

    (punchList.guardrails ?? []).forEach((guardrail, idx) => {
        const claim = guardrail.trim();

        if (claim !== '') {
            pushUnique({
                id: `obl:${ns}:guardrail:${idx}`,
                sourcePointer: `/guardrails/${idx}`,
                claim,
                kind: inferObligationKind(claim),
                disposition: 'required',
                reason: null,
                checkIds: [],
            });
        }
    });

    (punchList.deliverables ?? []).forEach((deliverable, idx) => {
        const claim = deliverable.trim();

        if (claim !== '') {
            pushUnique({
                id: `obl:${ns}:deliverable:${idx}`,
                sourcePointer: `/deliverables/${idx}`,
                claim,
                kind: 'structure',
                disposition: 'required',
                reason: null,
                checkIds: [],
            });
        }
    });

    return obligations;
}

export interface ObligationDischargeEvidence {
    /** Current subject OID being judged; observations must match this subject when supplied. */
    subjectOid?: Oid;
    /** Registered check IDs allowed to discharge observations; when supplied, obs.checkId must be registered. */
    registeredCheckIds?: readonly string[];
    observations?: readonly Observation[];
    judgments?: readonly { obligationId: string; verdict: 'met' | 'broken' | 'unproven'; evidence: string }[];
    /** Included only to prove that marking a numbered playbook step done NEVER discharges an obligation. */
    steps?: readonly { step: number; status: 'done' | 'skipped'; evidence: string }[];
}

/**
 * Evaluates whether an obligation has been genuinely discharged:
 * - Authorized `deferred`/`rejected` disposition requires a non-blank reason.
 * - `behavior` and `structure` obligations require an independent passing `Observation`
 *   bound to the current subject, this obligation, a registered check, and at least one
 *   actually executed passing assertion (never an empty `executed` array or step marked `done`).
 * - `judgment` obligations require either an independent passing observation OR an evidenced
 *   `met` judgment with non-blank evidence.
 */
export function isObligationDischarged(obligation: Obligation, evidence: ObligationDischargeEvidence): boolean {
    if (obligation.disposition === 'deferred' || obligation.disposition === 'rejected') {
        return obligation.reason !== null && obligation.reason.trim() !== '';
    }

    const observations = evidence.observations ?? [];
    const registeredSet = evidence.registeredCheckIds === undefined ? null : new Set(evidence.registeredCheckIds);
    const hasPassingObservation = observations.some((obs) => {
        if (obs.outcome !== 'pass') return false;
        if (obs.obligationId !== obligation.id) return false;
        if (obs.subjectOid.trim() === '') return false;
        if (evidence.subjectOid !== undefined && obs.subjectOid !== evidence.subjectOid) return false;
        if (obligation.checkIds.length > 0 && !obligation.checkIds.includes(obs.checkId)) return false;
        if (registeredSet !== null && !registeredSet.has(obs.checkId)) return false;
        if (!Array.isArray(obs.executed) || obs.executed.length === 0) return false;

        const allValid = obs.executed.every((row) => row.executions > 0 && row.status === 'pass');

        return allValid;
    });

    if (hasPassingObservation) {
        return true;
    }

    if (obligation.kind === 'judgment') {
        const judgments = evidence.judgments ?? [];

        return judgments.some((j) => j.obligationId === obligation.id && j.verdict === 'met' && j.evidence.trim() !== '');
    }

    return false;
}
