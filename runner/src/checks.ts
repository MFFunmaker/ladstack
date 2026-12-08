import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { briefProblems, requirementReviewProblems, walkProblems } from './audit.ts';
import { commitStyleProblem } from './commits.ts';
import type { Caps, RepositoryConfig, RequirementTests } from './config.ts';
import { classifyComposerAudit, dependencyReport } from './dependencies.ts';
import { runShell, tail } from './exec.ts';
import type { ShellOutcome } from './exec.ts';
import type { Git } from './git.ts';
import { playbookStepCount } from './guidance.ts';
import { parseModuleSurfaceWithAst } from './js-ast-surface.ts';
import type { EnclosingSuiteScope, FnAliasDef, ModuleSurface, NamedFnDef, RunnerKind, SourceFileEntry } from './js-ast-surface.ts';
import { decodeXmlBytes, parseStrictXml } from './junit-xml.ts';
import type { XmlElement } from './junit-xml.ts';
import { noteLine } from './notes.ts';
import type { Note } from './notes.ts';
import { taskChecks } from './prompt.ts';
import { provesFirst } from './punch-list.ts';
import type { PunchList, Task } from './punch-list.ts';
import { findingIdsIn, stepProblems } from './result.ts';

export { decodeXmlBytes, findingIdsIn };
import type { CoverageEntry, FindingReview, ReviewFinding, TaskResult } from './result.ts';
import type { Question, TaskRun } from './state.ts';

/** Raised when restoring the repository after a start-commit proof replay fails, forcing recovery. */
export class ProofRestoreError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ProofRestoreError';
    }
}

export interface JUnitTestCase {
    name: string;
    classname: string;
    file: string;
    /** 1-based runtime source line reported by the test runner (e.g. `node-junit-reporter.mjs`), when present. */
    line?: number;
    /** Enclosing `<testsuite name="...">` ancestor chain from outer to inner, when present (AU-12). */
    suites?: string[];
    /** Parallel 1-based runtime `{ file, line }` locations for each enclosing `<testsuite>`, when present. */
    suiteLocs?: { file: string; line: number }[];
    status: 'passed' | 'failed' | 'error' | 'skipped';
    message: string;
    type: string;
    body: string;
}

export interface ParsedJUnitReport {
    valid: boolean;
    reason: string | null;
    cases: JUnitTestCase[];
    executed: number;
    passed: number;
    failed: number;
    errors: number;
    skipped: number;
}

export interface WitnessSpec {
    specDigest: string;
    subject: 'requirement' | 'finding';
    id: string;
    caseId?: string;
    /** Exact case identities observed passing on candidate, frozen before baseline replay (AU-12). */
    witnessedCaseIds?: string[];
    assertionId?: string;
    oracleDigest?: string;
    fixturesDigest?: string;
    adverseSignature?: string | RegExp;
    neighborCase?: string;
    /** Additional neighbor control case identities that must execute and pass on BOTH candidate and baseline (AU-12). */
    neighborCases?: string[];
}

export interface WitnessRunObservation {
    exitCode: number;
    reportXml: string | null;
    /** Set when raw JUnit report bytes failed XML 1.0 character-encoding decoding (AU-13). */
    reportDecodeError?: string | null;
    /** Optional report freshness metadata: mtimeMs must be >= startedAtMs when both are supplied. */
    startedAtMs?: number;
    reportMtimeMs?: number | null;
    /** Optional SHA-256 digest of the test oracle files actually present during this run (AU-12). */
    oracleDigest?: string;
    /** Set when the replay command or checkout threw an exception. */
    replayError?: string | null;
    timedOut?: boolean;
}

export interface WitnessEvaluation {
    credited: boolean;
    outcome: ProofOutcome;
    error?: ProofError;
    reason: string | null;
}

export interface Verdict {
    /** Problems the agent must fix; they go back to its session. */
    failures: string[];
    /** Decisions only the user can make; they pause the run. */
    questions: Question[];
    /** The packages and install-time code the questions ask the user to approve. */
    approvals: string[];
    /** What the runner saw when it reran tests on the task's start commit. Absent when it reran none. */
    proofs?: Proof[];
    /**
     * Set when verification could not complete due to an external/infrastructure hold (e.g. unavailable
     * Composer audit or unconfirmed process cleanup), pausing the run for verifier retry without spending
     * agent repair rounds (AU-29, AU-30).
     */
    unavailableHold?: string;
    /** Controller-owned typed list of frozen paths modified by this turn that must be reverted on retry. */
    frozenTouched?: string[];
}

/**
 * What a test did on the task's start commit, with only the task's test files added.
 * failed: an assertion failed, so the test shows the defect or the missing behavior.
 * error: the test stopped before an assertion, for example on a class that doesn't exist yet. It shows nothing either way.
 * passed: the test doesn't show what the task changes.
 * unclear: the test didn't pass, and the repository names no JUnit report that says why.
 */
export type ProofOutcome = 'failed' | 'error' | 'passed' | 'unclear';

/**
 * Why a test stopped with an error on the start commit, from the first error in the JUnit report.
 * missing-code: it called code that did not exist yet (a class, method, function, constant, column, or argument),
 * so it shows nothing either way. raised: the code under test threw, which shows the defect when that exception
 * is the defect, so a person checks the message.
 */
export interface ProofError {
    kind: 'missing-code' | 'raised';
    /** The exception's type and the first line of its message. */
    message: string;
}

export interface Proof {
    /** The tests tagged with a covered requirement, or the test of a finding marked fixed. */
    subject: 'requirement' | 'finding';
    id: string;
    onStartCommit: ProofOutcome;
    /** Set when onStartCommit is error and the report names the error. */
    error?: ProofError;
}

/** Messages of PHP, JavaScript, Python, and SQL that mean the test reached code that does not exist yet. */
const missingCode: RegExp[] = [
    /\b(class|interface|trait|enum|function)\b.*\bnot found\b/i,
    /call to (an )?undefined (method|function)/i,
    /undefined constant/i,
    /unknown named parameter/i,
    /too few arguments to (function|method)/i,
    /cannot find module/i,
    /is not (a function|a constructor|defined)\b/i,
    /no such (table|column)/i,
    /\b(column|relation|table)\b.*\bdoes not exist\b/i,
    /undefined column/i,
    /has no attribute/i,
    /^(ModuleNotFoundError|ImportError|NameError)\b/,
];

/** Additional setup, import, syntax, service, proxy, parser, IO, or hook errors that must not count as a discriminating assertion failure even inside `<failure>` (AU-12). */
const nonAssertionFailurePatterns: RegExp[] = [
    ...missingCode,
    /\b(SyntaxError|ParseError|CompileError|ERR_MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_UNKNOWN_FILE_EXTENSION)\b/,
    /^\s*(ReferenceError|SyntaxError|ImportError|ModuleNotFoundError|ProxyError|HttpError|FetchError|GatewayError|UpstreamError|SocketError|TransportError)\b/,
    /\b(ProxyError|HttpError|FetchError|BadGatewayError|GatewayError|UpstreamError|SocketError|TransportError|ProtocolError|JsonParseError)\b/,
    /\b(beforeEach|beforeAll|afterEach|afterAll|setUp|tearDown)\b.*\b(failed|error|threw)\b/i,
    /\bfixture\b.*\b(missing|not found|failed to load)\b/i,
    /\b(ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|EACCES|EPERM|ENOENT|ENOSPC|EMFILE|EISDIR|EBUSY|SQLSTATE)\b/,
    /\b(service unavailable|connection refused|connection reset|connection timed out|database unavailable|db unavailable|cannot connect to|failed to connect|network error|upstream timeout|socket hang up|503 service|502 bad gateway|504 gateway|internal server error|expected a json response|unexpected token|unexpected end of json|invalid json|bad gateway|proxy error)\b/i,
];

/** Explicit runtime/service/proxy/IO exception classes that are not assertion failures even when emitted in `<failure type="...">` (AU-12). */
const nonAssertionTypePattern = /\b(ServiceError|ServiceUnavailableException|ConnectionError|ConnectionException|DatabaseException|QueryException|PDOException|IOException|NetworkError|TimeoutError|ProxyError|HttpError|FetchError|RequestError|ResponseError|GatewayError|UpstreamError|TransportError|ProtocolError|SocketError|ParseError|JsonError|DecoderError|RuntimeException|LogicException|BadMethodCallException|TypeError|RangeError|URIError|EvalError|SystemError|ErrorException)\b/i;

/** Recognized assertion failure type names across Node, PHPUnit, Jest, Vitest, Pytest, JUnit, and Chai (AU-12). */
const recognizedAssertionTypePattern = /\b(AssertionError|AssertionFailedError|AssertionFailed|ExpectationFailedException|ComparisonFailure|ChaiAssertionError|JestAssertionError|VitestAssertionError|ERR_ASSERTION)\b|Assertion/i;

/**
 * Structural assertion-oracle evidence required when `<failure>` carries a generic type (`Error`,
 * `Exception`, or empty). Bare English words like `"expected"` alone (e.g. `"ProxyError: expected a
 * JSON response"`) NEVER qualify — an actual assertion class, operator, or paired Expected/Actual
 * comparison is required (AU-12).
 */
const assertionEvidencePattern = /\b(AssertionError|AssertionFailed|ERR_ASSERTION|Failed asserting that|Expected values? to be|strictEqual|deepStrictEqual|deepEqual|notStrictEqual|notEqual|toBe|toEqual|toStrictEqual|toMatch|toContain|toThrow|toHaveLength|toHaveProperty)\b|assert\.[a-zA-Z_]+\(|expect\([^)]*\)\.(?:not\.)?to[A-Z]|\bExpected\b[\s\S]{0,160}\b(?:Actual|Received|Got|but got|to equal|to be|to match|to contain|to throw|instead of)\b|\bActual:\s*[\s\S]{0,160}\bExpected:|!==|===/i;

/**
 * The first error in a JUnit report, sorted by what stopped the test. PHPUnit writes the exception's class in
 * the type attribute and the test's name followed by the message in the text; other tools write a message attribute.
 * Uses the structural XML parser so logged XML / CDATA cannot spoof an error (AU-13).
 */
export function proofError(report: string): ProofError | null {
    const parsed = parseJUnitReport(report);

    if (!parsed.valid) return null;

    const firstError = parsed.cases.find((entry) => entry.status === 'error');

    if (firstError === undefined) return null;

    const type = firstError.type;
    let text = firstError.message || firstError.body;

    if (firstError.name !== '' && text.startsWith(firstError.name)) text = text.slice(firstError.name.length);

    const line = (text.split('\n').find((part) => part.trim() !== '') ?? '').trim().slice(0, 240);
    const message = type === '' ? line : `${type}: ${line}`;

    return { kind: missingCode.some((pattern) => pattern.test(line) || pattern.test(type)) ? 'missing-code' : 'raised', message };
}

export interface VerifyContext {
    git: Git;
    root: string;
    /**
     * For a read-only task that works in a snapshot (git and root): the canonical checkout, how the task found it,
     * and the topic branch. A change there after the baseline is a write outside the snapshot.
     */
    readOnlyCanonical?: { git: Git; baseline: { head: string; dirty: readonly string[] }; branch: string | null };
    config: RepositoryConfig;
    punchList: PunchList;
    task: Task;
    run: TaskRun;
    result: TaskResult;
    log: (line: string) => void;
    /** The task's notes that are still open. A done result closes every note. */
    openNotes?: Note[];
    /** The handles of the ledger notes the prompt listed under "Notes to check". Each needs a status in noteReview. */
    notesToCheck?: string[];
    /** For a remediation: the IDs of its audit's findings. Each needs a status in findingReview. */
    findingsToReview?: string[];
    /** Base finding IDs that appear across multiple attempts/subjects and MUST be attempt-/origin-qualified in both findingReview and findings[].id (AU-8). */
    requireQualifiedFindingIds?: string[];
    /** For a review, a post-review, or an audit: the files that the reviewed commits change. Each needs an entry in coverage. */
    reviewedPaths?: string[];
    /** For an audit brief: the subjects that each need an entry. */
    briefSubjects?: string[];
    /** For a first audit: the requirements that each need a verdict in requirementReview. */
    requirementsToJudge?: string[];
    /** Optional compiled obligation discharge context enforcing observed execution on behavior/structure obligations (PL-1 R-1). */
    obligationDischarge?: {
        obligations: readonly import('./kernel.ts').Obligation[];
        observations: readonly import('./kernel.ts').Observation[];
        subjectOid: string;
        registeredCheckIds: readonly string[];
    };
    /** For a first audit: the story of its brief, which it walks step by step, or null when it has no brief and writes the story. */
    story?: string[] | null;
    /** When true, require cryptographic `stepId`s and pinned-tree locus line-range checks on every walk step (PL-3 R-3). */
    requireWalkStepIds?: boolean;
    /** Optional shell runner override for deterministic tests and spies. */
    runCommand?: (command: string, cwd: string, caps: Caps) => Promise<ShellOutcome>;
}

/**
 * Whether a review's coverage accounts for each file that the reviewed commits change, and whether each entry names
 * what it checked. Without this list, an audit can skip a file, and nothing shows it.
 */
export function coverageProblems(reviewed: string[], coverage: CoverageEntry[]): string[] {
    const listed = new Set(coverage.map((entry) => entry.path));
    const missing = reviewed.filter((path) => !listed.has(path));
    const empty = coverage.filter((entry) => entry.result !== 'no-behavior' && entry.units.length === 0).map((entry) => entry.path);
    const shown = (paths: string[]): string => `${paths.slice(0, 25).join(', ')}${paths.length > 25 ? `, and ${paths.length - 25} more` : ''}`;

    return [
        ...(missing.length === 0 ? [] : [`coverage leaves out ${missing.length === 1 ? 'a file' : `${missing.length} files`} that the reviewed commits change: ${shown(missing)}. Check each one, and add an entry with what you checked and the result, or no-behavior with the reason in checks`]),
        ...(empty.length === 0 ? [] : [`coverage names no function or rule for ${shown(empty)}; list in units what you checked in each, or mark a file that changes no behavior as no-behavior`]),
    ];
}

/** Parses a bare (`F-1`), task-qualified (`audit:F-1`), attempt-qualified (`audit#2:F-1`), or canonical (`run/0/audit#2:finding:F-1`) reference. */
function parseFindingReviewRef(ref: string): { task: string | null; baseId: string; attempt: number | null } {
    const trimmed = ref.trim();
    const canonical = /^[^/\s]+\/\d+\/([^#\s]+)#(\d+):finding:(.+)$/.exec(trimmed);

    if (canonical?.[1] !== undefined && canonical[2] !== undefined && canonical[3] !== undefined) {
        return { task: canonical[1], baseId: canonical[3], attempt: Number(canonical[2]) };
    }

    const attemptQualified = /^([^:\s#]+)#(\d+):(.+)$/.exec(trimmed);

    if (attemptQualified?.[1] !== undefined && attemptQualified[2] !== undefined && attemptQualified[3] !== undefined) {
        return { task: attemptQualified[1], baseId: attemptQualified[3], attempt: Number(attemptQualified[2]) };
    }

    const taskQualified = /^([^:#\s]+):(.+)$/.exec(trimmed);

    if (taskQualified?.[1] !== undefined && taskQualified[2] !== undefined) {
        return { task: taskQualified[1], baseId: taskQualified[2], attempt: null };
    }

    return { task: null, baseId: trimmed, attempt: null };
}

/** Extracts the local finding ID from a bare (`F-1`), attempt-qualified (`audit#2:F-1`), or canonical (`run/0/audit#2:finding:F-1`) reference. */
function localFindingRefId(ref: string): string {
    return parseFindingReviewRef(ref).baseId;
}

/**
 * Whether a remediation accounted for each of its audit's findings: one status for each, and a fixed finding also in
 * findings with fixed true, so that the runner reruns its proof test.
 * Accepts both bare local IDs (`F-1`) and attempt-/origin-qualified references (`audit#2:F-1`,
 * `<run>/<occ>/<task>#<att>:finding:<id>`), distinguishing distinct originating tasks that share a local ID
 * while rejecting duplicate or contradictory aliases pointing to the same `(task, attempt, baseId)` subject (AU-8).
 */
export function findingReviewProblems(
    listed: string[],
    reviews: FindingReview[],
    findings: ReviewFinding[],
    requireQualifiedIds: readonly string[] = [],
): string[] {
    const given = reviews.map((review) => review.finding);
    const parsedRefs = given.map((ref) => parseFindingReviewRef(ref));
    const parsedListed = listed.map((ref) => ({ raw: ref, parsed: parseFindingReviewRef(ref) }));
    const listedBaseCounts = new Map<string, number>();

    for (const item of parsedListed) {
        listedBaseCounts.set(item.parsed.baseId, (listedBaseCounts.get(item.parsed.baseId) ?? 0) + 1);
    }

    const mustQualifyBase = new Set(requireQualifiedIds.map((id) => id.trim()).filter((id) => id !== ''));

    for (const [baseId, count] of listedBaseCounts) {
        if (count > 1) mustQualifyBase.add(baseId);
    }

    const refMatchesListedItem = (
        refRaw: string,
        ref: { task: string | null; baseId: string; attempt: number | null },
        target: { raw: string; parsed: { task: string | null; baseId: string; attempt: number | null } },
    ): boolean => {
        if (refRaw === target.raw) return true;
        if (ref.baseId !== target.parsed.baseId) return false;

        const requiresQualified = mustQualifyBase.has(target.parsed.baseId);

        // If the listed target names a specific originating task, require matching task (or allow bare
        // local ID ONLY when that local ID appears once across all listed subjects and attempts).
        if (target.parsed.task !== null) {
            if (ref.task !== null && ref.task !== target.parsed.task) return false;
            if (ref.task === null && requiresQualified) return false;
        }

        if (target.parsed.attempt !== null) {
            if (ref.attempt !== null && ref.attempt !== target.parsed.attempt) return false;
            if (ref.attempt === null && requiresQualified) return false;
        }

        return true;
    };

    const matchesAnyListed = (refRaw: string): boolean => {
        const ref = parseFindingReviewRef(refRaw);

        return parsedListed.some((target) => refMatchesListedItem(refRaw, ref, target));
    };

    const missing: string[] = [];
    const remainingListedBaseCounts = new Map<string, number>();

    for (const target of parsedListed) {
        const matched = parsedRefs.some((ref, idx) => refMatchesListedItem(given[idx]!, ref, target));

        if (!matched) {
            missing.push(target.raw);
        } else if (target.parsed.task === null) {
            remainingListedBaseCounts.set(target.parsed.baseId, (remainingListedBaseCounts.get(target.parsed.baseId) ?? 0) + 1);
        }
    }

    for (const [baseId, needed] of remainingListedBaseCounts) {
        if (needed <= 1) continue;

        const matchingCount = parsedRefs.filter((ref) => ref.baseId === baseId).length;

        if (matchingCount < needed) {
            missing.push(baseId);
        }
    }

    const unknown = [...new Set(given.filter((ref) => !matchesAnyListed(ref)))];
    const seenExact = new Set<string>();
    const seenSubjectKeys = new Set<string>();
    const seenByBase = new Map<string, { task: string | null; attempt: number | null }[]>();
    const duplicateRefs = new Set<string>();

    for (let i = 0; i < given.length; i += 1) {
        const raw = given[i]!;
        const parsed = parsedRefs[i]!;
        const subjectKey = `${parsed.task ?? '*'}#${parsed.attempt === null ? 'any' : parsed.attempt}:${parsed.baseId}`;
        const priorForBase = seenByBase.get(parsed.baseId) ?? [];

        // Reject:
        // 1. Exact duplicate refs,
        // 2. Distinct aliases resolving to the SAME `(task, attempt, baseId)` (e.g. `audit#1:F-1` + `<run>/0/audit#1:finding:F-1`),
        // 3. Mixing an unqualified bare ref (`F-1`) with ANY other ref for the same `baseId`,
        // 4. Mixing a task-qualified attemptless ref (`audit:F-1`) with an attempt-qualified ref for the SAME task (`audit#1:F-1`),
        // while ACCEPTING distinct originating tasks sharing a local ID (`build#1:F-1` + `other#1:F-1`) (AU-8)!
        const collidesWithPrior = priorForBase.some((prev) => {
            if (parsed.task === null || prev.task === null) return true;
            if (parsed.task !== prev.task) return false;
            if (parsed.attempt === null || prev.attempt === null) return true;

            return parsed.attempt === prev.attempt;
        });

        if (seenExact.has(raw) || seenSubjectKeys.has(subjectKey) || collidesWithPrior) {
            duplicateRefs.add(raw);
        }

        seenExact.add(raw);
        seenSubjectKeys.add(subjectKey);
        priorForBase.push({ task: parsed.task, attempt: parsed.attempt });
        seenByBase.set(parsed.baseId, priorForBase);
    }

    const twice = [...duplicateRefs];
    const fixed = new Set(findings.filter((finding) => finding.fixed).map((finding) => finding.id).filter((id): id is string => id !== undefined));
    const fixedParsed = [...fixed].map((raw) => ({ raw, parsed: parseFindingReviewRef(raw) }));
    const reviewMatchesFixed = (reviewRef: string, fixedItem: { raw: string; parsed: { task: string | null; baseId: string; attempt: number | null } }): boolean => {
        if (reviewRef === fixedItem.raw) return true;

        const r = parseFindingReviewRef(reviewRef);

        if (r.baseId !== fixedItem.parsed.baseId) return false;

        // When multiple attempts/subjects share a bare local ID, `findings[].id` (and therefore its
        // red-on-start proof ID) must be qualified too so settledFindings() can verify each subject (AU-8).
        const requiresQualified = mustQualifyBase.has(r.baseId);

        if (requiresQualified) {
            if (r.task !== null && fixedItem.parsed.task === null) return false;
            if (r.attempt !== null && fixedItem.parsed.attempt === null) return false;
        }

        if (r.task !== null && fixedItem.parsed.task !== null && r.task !== fixedItem.parsed.task) return false;
        if (r.attempt !== null && fixedItem.parsed.attempt !== null && r.attempt !== fixedItem.parsed.attempt) return false;

        return true;
    };
    const unproved = reviews
        .filter((review) => review.status === 'fixed' && !fixedParsed.some((item) => reviewMatchesFixed(review.finding, item)))
        .map((review) => review.finding);
    const unclaimed = [...fixed].filter(
        (id) => matchesAnyListed(id) && !reviews.some((review) => review.status === 'fixed' && reviewMatchesFixed(review.finding, { raw: id, parsed: parseFindingReviewRef(id) })),
    );

    return [
        ...(missing.length === 0 ? [] : [`these findings of the audit have no status in findingReview: ${missing.join(', ')}; give each one fixed, disputed, or open, with the evidence`]),
        ...(unknown.length === 0 ? [] : [`findingReview names ${unknown.join(', ')}, which the audit did not list; use the IDs under "The audit's findings", and list a new defect in findings only`]),
        ...(twice.length === 0 ? [] : [`findingReview gives ${twice.join(', ')} more than one status; give each finding one`]),
        ...(unproved.length === 0 ? [] : [`findingReview marks ${unproved.join(', ')} fixed, but findings doesn't list ${unproved.length === 1 ? 'it' : 'them'} with fixed true; list each fixed finding there, with the same id and its proofTest`]),
        ...(unclaimed.length === 0 ? [] : [`findings marks ${unclaimed.join(', ')} fixed, but findingReview doesn't; give ${unclaimed.length === 1 ? 'it' : 'each'} the status fixed there`]),
    ];
}

/** One failure that names each listed note with no status in noteReview, and each status for a note the prompt did not list. */
export function noteReviewProblems(listed: string[], reviews: { note: string }[]): string[] {
    const given = new Set(reviews.map((review) => review.note));
    const missing = listed.filter((handle) => !given.has(handle));
    const unknown = [...given].filter((handle) => !listed.includes(handle));

    return [
        ...(missing.length === 0 ? [] : [`these notes under "Notes to check" have no status in noteReview: ${missing.join(', ')}; give each one open or resolved, with the evidence`]),
        ...(unknown.length === 0 ? [] : [`noteReview names ${unknown.join(', ')}, which the prompt did not list; use the handles under "Notes to check"`]),
    ];
}

/** One failure that lists the notes still open, and how to close each. */
export function openNoteProblems(notes: Note[]): string[] {
    if (notes.length === 0) return [];

    return [
        `${notes.length === 1 ? 'a note is' : `${notes.length} notes are`} still open: ${notes.map(noteLine).join('; ')}. Close each before you return done, with \`lad note --close <id> --how <how> --reason <text>\`: fixed when you fixed it, finding when it is in findings, moved when it is out of scope and listed in notes, retracted when it does not hold`,
    ];
}

/**
 * Why a review's commits break the rule of one commit per fixed finding, or null when they keep it. Each fixed finding
 * needs a commit whose message names its ID and no other fixed finding's ID, so that each fix can be read, reviewed,
 * and reverted on its own. Commits that name no fixed finding, such as the rest of the work, are allowed.
 */
export function findingCommitProblem(findings: ReviewFinding[], commits: { sha: string; subject: string; body: string }[], start: string): string | null {
    const allFixed = findings.filter((finding) => finding.fixed);
    const blankFixed = allFixed.filter((finding) => (finding.id ?? '').trim() === '');

    if (blankFixed.length > 0) {
        return `each fixed finding must have a nonblank canonical ID (${blankFixed.length} fixed finding${blankFixed.length === 1 ? ' has' : 's have'} an empty ID)`;
    }

    const fixed = allFixed.map((finding) => finding.id!.trim());

    if (fixed.length === 0) {
        return null;
    }

    const named = commits.map((commit) => ({ commit, ids: findingIdsIn(`${commit.subject}\n${commit.body}`, fixed) }));
    const combined = named.filter((entry) => entry.ids.length > 1);
    const alone = new Set(named.filter((entry) => entry.ids.length === 1).map((entry) => entry.ids[0]!));
    const missing = fixed.filter((id) => !alone.has(id));

    if (missing.length === 0 && combined.length === 0) {
        return null;
    }

    return [
        "each fixed finding needs its own commit, whose message names its ID and no other fixed finding's ID, so that each fix can be reviewed and reverted on its own",
        ...combined.map((entry) => `commit ${entry.commit.sha.slice(0, 8)} "${entry.commit.subject}" names ${entry.ids.join(', ')}`),
        ...(missing.length === 0 ? [] : [`${missing.join(', ')} ${missing.length === 1 ? 'has no commit of its own' : 'have no commit of their own'}`]),
        `Split the work: run \`git reset --soft ${start.slice(0, 12)}\`, which undoes only this task's commits and keeps every change staged, then commit each fix with its test on its own, naming its finding, and then the rest of the work. This is the one history change a LAD run allows. When two fixes change the same lines, they share a cause: merge them into one finding`,
    ].join('; ');
}

/**
 * Whether an inScope entry names paths, as opposed to describing a surface in words. An entry with no space
 * is a path when it has a slash, a wildcard, or a dot, or when it names a file or a directory of the repository.
 * The last rule matters for a top-level directory such as `app`: without it the entry would be read as text and
 * dropped, and the scope would become narrower than the punch list says.
 */
export function isPathPattern(entry: string, root: string, knownPaths: readonly string[] = []): boolean {
    if (/\s/.test(entry)) return false;
    if (/[/*?.]/.test(entry) || existsSync(join(root, entry))) return true;

    const prefix = entry.replace(/\/$/, '');

    return knownPaths.some((path) => path === prefix || path.startsWith(`${prefix}/`));
}

export function matchesPathPattern(pattern: string, path: string): boolean {
    if (!/[*?]/.test(pattern)) {
        const prefix = pattern.replace(/\/$/, '');

        return path === prefix || path.startsWith(`${prefix}/`);
    }

    const rawSegments = pattern.split('/');
    const segments: string[] = [];

    for (const seg of rawSegments) {
        if (seg === '**' && segments[segments.length - 1] === '**') continue;
        segments.push(seg);
    }

    if (segments.length > 1 && segments[segments.length - 1] === '' && segments[segments.length - 2] === '**') {
        segments.pop();
    }

    if (segments.length === 1 && segments[0] === '**') {
        return true;
    }

    const escapeSegment = (seg: string): string => seg
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]');

    let expression = '';

    for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i]!;

        if (seg === '**') {
            if (i === 0) {
                expression += '(?:.*/)?';
            } else if (i === segments.length - 1) {
                expression += '/.*';
            } else {
                expression += '(?:/.*)?/';
            }
        } else {
            if (i > 0 && segments[i - 1] !== '**') {
                expression += '/';
            }

            expression += escapeSegment(seg);
        }
    }

    return new RegExp(`^${expression}$`, 's').test(path);
}

function sourceFiles(directory: string): string[] {
    let entries;

    try {
        entries = readdirSync(directory, { withFileTypes: true });
    } catch {
        return [];
    }

    return entries.flatMap((entry) => {
        const path = join(directory, entry.name);

        if (entry.isDirectory()) {
            return entry.name === 'node_modules' || entry.name === 'vendor' ? [] : sourceFiles(path);
        }

        return /\.(php|ts|mts|cts|tsx|js|mjs|cjs|jsx)$/.test(entry.name) ? [path] : [];
    });
}

/** The requirement IDs no test is tagged with. */
export function untaggedRequirements(root: string, ids: string[], settings: RequirementTests): string[] {
    const contents = settings.paths.flatMap((path) => sourceFiles(join(root, path))).map((file) => readFileSync(file, 'utf8'));

    return ids.filter((id) => {
        const tag = new RegExp(settings.tag.replace('{id}', id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

        return !contents.some((text) => tag.test(text));
    });
}

/**
 * Reads a test run from its exit code and its JUnit report.
 *
 * @param report The report's text, '' when the run wrote none, or null when the repository names no report.
 */
export function proofOutcome(exitCode: number, report: string | null): ProofOutcome {
    if (exitCode === 0) return 'passed';
    if (report === null) return 'unclear';

    return /<failure[\s>]/.test(report) ? 'failed' : 'error';
}

/**
 * The command that runs the tests tagged with some requirement IDs. The template names the IDs in one of three ways:
 * `{ids}` (comma-separated), `{idsPattern}` (a regex alternation), or `{ids:<prefix>}`, which repeats the prefix
 * once for each ID. PHPUnit 10 and later read `--group` once for each group, so they need `{ids:--group=}`.
 */
export function requirementCommand(template: string, ids: string[]): string {
    return template
        .replace(/\{ids:([^}]*)\}/g, (_match, prefix: string) => ids.map((id) => `${prefix}${shellQuoted(id)}`).join(' '))
        .replace('{ids}', ids.join(','))
        .replace('{idsPattern}', ids.join('|'));
}

/** A test name as one shell word, so a name can't add a command. */
function shellQuoted(text: string): string {
    return `'${text.replaceAll("'", "'\\''")}'`;
}

function normalizeTestFile(file: string): string {
    return file.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function caseIdentity(entry: JUnitTestCase): string {
    const suitePrefix = entry.suites !== undefined && entry.suites.length > 0 ? `${entry.suites.join(' > ')}::` : '';
    const lineSuffix = entry.line === undefined ? '' : `@L${entry.line}`;
    const suiteLocSuffix = entry.suiteLocs !== undefined && entry.suiteLocs.length > 0
        ? `@S${entry.suiteLocs.map((loc) => `${normalizeTestFile(loc.file)}:${loc.line}`).join('>')}`
        : '';

    return `${normalizeTestFile(entry.file)}${lineSuffix}::${suitePrefix}${suiteLocSuffix}${entry.classname}::${entry.name}`;
}

function parseNonNegIntAttr(attrs: Record<string, string>, name: string): { present: false } | { present: true; valid: true; value: number } | { present: true; valid: false } {
    if (!Object.prototype.hasOwnProperty.call(attrs, name)) return { present: false };
    const raw = attrs[name]!.trim();

    if (!/^\d+$/.test(raw)) return { present: true, valid: false };

    return { present: true, valid: true, value: Number(raw) };
}

/**
 * Parses a JUnit XML report structurally for discriminating proof evaluation (AU-13).
 * Uses `parseStrictXml` so comments, CDATA, and logged XML in `<system-out>`/`<system-err>`
 * can NEVER be mistaken for `<testcase>` or `<failure>` elements, rejects misnested or
 * malformed XML, validates suite counts against actual descendant testcases, and rejects
 * contradictory testcase child outcomes or blank case names.
 */
export function parseJUnitReport(report: string | Uint8Array | null): ParsedJUnitReport {
    const invalid = (reason: string): ParsedJUnitReport => ({
        valid: false,
        reason,
        cases: [],
        executed: 0,
        passed: 0,
        failed: 0,
        errors: 0,
        skipped: 0,
    });

    let reportText: string | null;

    if (report instanceof Uint8Array) {
        const decoded = decodeXmlBytes(report);

        if (!decoded.ok) return invalid(decoded.reason);
        reportText = decoded.text;
    } else {
        reportText = report;
    }

    if (reportText === null || reportText.trim() === '') {
        return invalid('missing JUnit XML report');
    }

    const xml = parseStrictXml(reportText);

    if (!xml.ok) {
        return invalid(xml.reason);
    }

    const { root } = xml;

    if (root.tag !== 'testsuites' && root.tag !== 'testsuite' && root.tag !== 'testcase') {
        return invalid(`malformed JUnit XML report: unsupported root element <${root.tag}>`);
    }

    const cases: JUnitTestCase[] = [];
    let structuralError: string | null = null;

    const parsePosInt = (raw: string | undefined): number | undefined => {
        if (raw === undefined) return undefined;
        const trimmed = raw.trim();

        return /^[1-9]\d*$/.test(trimmed) ? Number(trimmed) : undefined;
    };

    const parseTestCase = (
        node: XmlElement,
        inheritedFile: string,
        suiteChain: readonly string[],
        suiteLocChain: readonly { file: string; line: number }[],
    ): JUnitTestCase | null => {
        const name = (node.attrs['name'] ?? '').trim();

        if (name === '') {
            structuralError = 'malformed JUnit XML report: <testcase> is missing a nonblank name attribute';

            return null;
        }

        const classname = (node.attrs['classname'] ?? '').trim();
        const file = normalizeTestFile(node.attrs['file'] ?? inheritedFile);
        const line = parsePosInt(node.attrs['line']);
        const suites = suiteChain.length > 0 ? [...suiteChain] : undefined;
        const suiteLocs = suiteLocChain.length > 0 ? [...suiteLocChain] : undefined;
        const locMeta = {
            ...(line === undefined ? {} : { line }),
            ...(suites === undefined ? {} : { suites }),
            ...(suiteLocs === undefined ? {} : { suiteLocs }),
        };
        const skippedNodes = node.children.filter((child) => child.tag === 'skipped');
        const errorNodes = node.children.filter((child) => child.tag === 'error');
        const failureNodes = node.children.filter((child) => child.tag === 'failure');

        if (skippedNodes.length > 0 && (errorNodes.length > 0 || failureNodes.length > 0)) {
            structuralError = `malformed JUnit XML report: <testcase name="${name}"> mixes <skipped> with <failure>/<error>`;

            return null;
        }

        if (skippedNodes.length > 0) {
            const first = skippedNodes[0]!;

            return { name, classname, file, ...locMeta, status: 'skipped', type: first.attrs['type'] ?? '', message: first.attrs['message'] ?? '', body: first.text.trim() };
        }

        if (errorNodes.length > 0) {
            const first = errorNodes[0]!;

            return { name, classname, file, ...locMeta, status: 'error', type: first.attrs['type'] ?? '', message: first.attrs['message'] ?? '', body: first.text.trim() };
        }

        if (failureNodes.length > 0) {
            const first = failureNodes[0]!;

            return { name, classname, file, ...locMeta, status: 'failed', type: first.attrs['type'] ?? '', message: first.attrs['message'] ?? '', body: first.text.trim() };
        }

        return { name, classname, file, ...locMeta, status: 'passed', type: '', message: '', body: '' };
    };

    const walkSuite = (
        node: XmlElement,
        inheritedFile = '',
        suiteChain: readonly string[] = [],
        suiteLocChain: readonly { file: string; line: number }[] = [],
    ): JUnitTestCase[] => {
        const owned: JUnitTestCase[] = [];
        const directCases: JUnitTestCase[] = [];
        const childSuiteCases: JUnitTestCase[][] = [];
        const suiteFile = normalizeTestFile(node.attrs['file'] ?? inheritedFile);
        const suiteLine = parsePosInt(node.attrs['line']);
        const suiteName = (node.attrs['name'] ?? '').trim();
        const nextChain = suiteName !== '' ? [...suiteChain, suiteName] : suiteChain;
        const nextLocChain = suiteFile !== '' && suiteLine !== undefined
            ? [...suiteLocChain, { file: suiteFile, line: suiteLine }]
            : suiteLocChain;

        for (const child of node.children) {
            if (structuralError !== null) break;

            if (child.tag === 'testcase') {
                const tc = parseTestCase(child, suiteFile, nextChain, nextLocChain);

                if (tc !== null) {
                    directCases.push(tc);
                    owned.push(tc);
                }
            } else if (child.tag === 'testsuite') {
                const sub = walkSuite(child, suiteFile, nextChain, nextLocChain);

                childSuiteCases.push(sub);
                owned.push(...sub);
            }
            // Ignore <properties>, <system-out>, <system-err>, etc. — NEVER scan them for <testcase> or <failure>!
        }

        if (structuralError === null && node.tag === 'testsuite') {
            const recursiveExpected: Record<string, number> = {
                tests: owned.length,
                failures: owned.filter((c) => c.status === 'failed').length,
                errors: owned.filter((c) => c.status === 'error').length,
                skipped: owned.filter((c) => c.status === 'skipped').length,
            };
            // Node's built-in `--test-reporter=junit` counts direct child `<testsuite>` elements as 1 unit each
            // on outer suites (`tests = directCases + childSuites`, `failures = directFailed + childSuitesWithFailures`).
            const directExpected: Record<string, number> | null = childSuiteCases.length === 0
                ? null
                : {
                    tests: directCases.length + childSuiteCases.length,
                    failures: directCases.filter((c) => c.status === 'failed').length + childSuiteCases.filter((sub) => sub.some((c) => c.status === 'failed')).length,
                    errors: directCases.filter((c) => c.status === 'error').length + childSuiteCases.filter((sub) => sub.some((c) => c.status === 'error')).length,
                    skipped: directCases.filter((c) => c.status === 'skipped').length + childSuiteCases.filter((sub) => sub.length > 0 && sub.every((c) => c.status === 'skipped')).length,
                };
            const attrNames = ['tests', 'failures', 'errors', 'skipped'] as const;
            const parsedAttrs: { attrName: typeof attrNames[number]; value: number }[] = [];

            for (const attrName of attrNames) {
                const declared = parseNonNegIntAttr(node.attrs, attrName);

                if (!declared.present) continue;
                if (!declared.valid) {
                    structuralError = `malformed JUnit XML report: invalid integer "${node.attrs[attrName]}" in <testsuite ${attrName}>`;
                    break;
                }

                parsedAttrs.push({ attrName, value: declared.value });
            }

            if (structuralError === null && parsedAttrs.length > 0) {
                const matchesRecursive = parsedAttrs.every(({ attrName, value }) => value === recursiveExpected[attrName]);
                const matchesDirect = directExpected !== null && parsedAttrs.every(({ attrName, value }) => value === directExpected[attrName]);

                if (!matchesRecursive && !matchesDirect) {
                    const mismatch = parsedAttrs.find(({ attrName, value }) => value !== recursiveExpected[attrName])!;

                    structuralError = `inconsistent JUnit XML report: <testsuite ${mismatch.attrName}="${mismatch.value}"> disagrees with actual ${recursiveExpected[mismatch.attrName]} case(s)`;
                }
            }
        }

        return owned;
    };

    if (root.tag === 'testcase') {
        const tc = parseTestCase(root, '', [], []);

        if (tc !== null) cases.push(tc);
    } else if (root.tag === 'testsuite') {
        cases.push(...walkSuite(root, '', [], []));
    } else {
        // <testsuites>
        const rootFile = normalizeTestFile(root.attrs['file'] ?? '');

        for (const child of root.children) {
            if (structuralError !== null) break;
            if (child.tag === 'testsuite') {
                cases.push(...walkSuite(child, rootFile, [], []));
            } else if (child.tag === 'testcase') {
                const tc = parseTestCase(child, rootFile, [], []);

                if (tc !== null) cases.push(tc);
            }
        }

        if (structuralError === null) {
            const checks: [string, number][] = [
                ['tests', cases.length],
                ['failures', cases.filter((c) => c.status === 'failed').length],
                ['errors', cases.filter((c) => c.status === 'error').length],
                ['skipped', cases.filter((c) => c.status === 'skipped').length],
            ];

            for (const [attrName, actual] of checks) {
                const declared = parseNonNegIntAttr(root.attrs, attrName);

                if (!declared.present) continue;
                if (!declared.valid) {
                    structuralError = `malformed JUnit XML report: invalid integer "${root.attrs[attrName]}" in <testsuites ${attrName}>`;
                    break;
                }

                if (declared.value !== actual) {
                    structuralError = `inconsistent JUnit XML report: <testsuites ${attrName}="${declared.value}"> disagrees with actual ${actual} case(s)`;
                    break;
                }
            }
        }
    }

    if (structuralError !== null) {
        return invalid(structuralError);
    }

    const passed = cases.filter((c) => c.status === 'passed').length;
    const failed = cases.filter((c) => c.status === 'failed').length;
    const errors = cases.filter((c) => c.status === 'error').length;
    const skipped = cases.filter((c) => c.status === 'skipped').length;
    const executed = passed + failed + errors;

    return { valid: true, reason: null, cases, executed, passed, failed, errors, skipped };
}

function matchesCase(entry: JUnitTestCase, expected: string): boolean {
    if (caseIdentity(entry) === expected) return true;
    const classAndName = entry.classname === '' ? entry.name : `${entry.classname}::${entry.name}`;

    return classAndName === expected || entry.name === expected;
}

function classifyFailureAsNonAssertionError(entry: JUnitTestCase): ProofError | null {
    const combined = `${entry.type} ${entry.message} ${entry.body}`.trim();
    const firstLine = (entry.message || entry.body).split('\n').find((part) => part.trim() !== '')?.trim() ?? '';
    const msg = (entry.type === '' ? firstLine : `${entry.type}: ${firstLine}`).slice(0, 240);

    if (nonAssertionFailurePatterns.some((pattern) => pattern.test(combined) || pattern.test(entry.type) || pattern.test(firstLine))) {
        const isMissing = missingCode.some((pattern) => pattern.test(combined) || pattern.test(entry.type));

        return { kind: isMissing ? 'missing-code' : 'raised', message: msg };
    }

    if (entry.type !== '' && nonAssertionTypePattern.test(entry.type)) {
        return { kind: 'raised', message: msg };
    }

    // When <failure> carries a generic type (`Error`, `Exception`, or empty) rather than a recognized assertion class,
    // require explicit assertion-oracle phrasing so generic runtime/service failures cannot masquerade as assertions (AU-12).
    if (!recognizedAssertionTypePattern.test(entry.type)) {
        const detail = `${entry.message} ${entry.body}`.trim();

        if (!assertionEvidencePattern.test(detail)) {
            return { kind: 'raised', message: msg || 'generic non-assertion failure' };
        }
    }

    return null;
}

/**
 * Evaluates a frozen discriminating proof witness across baseline (start commit) and candidate (HEAD).
 * Only an independently observed red assertion on baseline (with consistent nonzero exit code,
 * non-setup/non-import assertion failure, and exact matching case identity that also executed and
 * passed on candidate, plus any declared assertion/signature/neighbor bindings) earns credit (AU-12).
 */
export function evaluateProofWitness(
    spec: WitnessSpec,
    baseline: WitnessRunObservation,
    candidate: WitnessRunObservation,
    options: { adapterConfigured?: boolean; selector?: string | null } = {},
): WitnessEvaluation {
    const reject = (outcome: ProofOutcome, reason: string, error?: ProofError): WitnessEvaluation => ({
        credited: false,
        outcome,
        reason,
        ...(error === undefined ? {} : { error }),
    });

    if (options.adapterConfigured === false) {
        return reject('unclear', `${spec.subject} ${spec.id}: missing proof test adapter`);
    }

    if (options.selector !== undefined && (options.selector === null || options.selector.trim() === '')) {
        return reject('unclear', `${spec.subject} ${spec.id}: proof test selector is null or blank`);
    }

    if (candidate.replayError != null) {
        return reject('error', `${spec.subject} ${spec.id}: candidate proof replay threw: ${candidate.replayError}`);
    }

    if (candidate.timedOut === true) {
        return reject('error', `${spec.subject} ${spec.id}: candidate proof timed out`);
    }

    if (candidate.startedAtMs !== undefined && (candidate.reportMtimeMs == null || candidate.reportMtimeMs < candidate.startedAtMs)) {
        return reject('unclear', `${spec.subject} ${spec.id}: candidate JUnit report is missing or stale`);
    }

    if (candidate.reportDecodeError != null) {
        return reject('unclear', `${spec.subject} ${spec.id}: candidate ${candidate.reportDecodeError}`);
    }

    const parsedCandidate = parseJUnitReport(candidate.reportXml);

    if (!parsedCandidate.valid) {
        return reject('unclear', `${spec.subject} ${spec.id}: candidate ${parsedCandidate.reason}`);
    }

    if (candidate.exitCode !== 0 || parsedCandidate.failed > 0 || parsedCandidate.errors > 0) {
        return reject('error', `${spec.subject} ${spec.id}: candidate proof did not pass cleanly (exit ${candidate.exitCode}, failed ${parsedCandidate.failed}, errors ${parsedCandidate.errors})`);
    }

    if (parsedCandidate.executed === 0) {
        return reject('unclear', `${spec.subject} ${spec.id}: candidate proof executed 0 test cases (skipped: ${parsedCandidate.skipped})`);
    }

    const passedCandidateCases = parsedCandidate.cases.filter((c) => c.status === 'passed');
    const passedCandidateIds = new Set(passedCandidateCases.map(caseIdentity));
    let boundTargetId: string | null = null;
    const boundNeighborIds: { label: string; id: string }[] = [];

    if (spec.oracleDigest !== undefined) {
        if (candidate.oracleDigest !== undefined && candidate.oracleDigest !== spec.oracleDigest) {
            return reject('unclear', `${spec.subject} ${spec.id}: candidate test oracle digest diverged from frozen witness spec`);
        }

        if (baseline.oracleDigest !== undefined && baseline.oracleDigest !== spec.oracleDigest) {
            return reject('unclear', `${spec.subject} ${spec.id}: start-commit test oracle digest diverged from frozen witness spec`);
        }
    }

    if (spec.caseId !== undefined) {
        const targetOnCandidate = passedCandidateCases.find((c) => matchesCase(c, spec.caseId!));

        if (targetOnCandidate === undefined) {
            return reject('unclear', `${spec.subject} ${spec.id}: target case "${spec.caseId}" did not execute and pass on candidate`);
        }

        boundTargetId = caseIdentity(targetOnCandidate);
    }

    const declaredNeighbors = [
        ...(spec.neighborCase === undefined ? [] : [spec.neighborCase]),
        ...(spec.neighborCases ?? []),
    ];

    for (const neighborLabel of declaredNeighbors) {
        const neighbor = passedCandidateCases.find((c) => matchesCase(c, neighborLabel));

        if (neighbor === undefined) {
            return reject('unclear', `${spec.subject} ${spec.id}: neighbor control "${neighborLabel}" did not execute and pass on candidate`);
        }

        boundNeighborIds.push({ label: neighborLabel, id: caseIdentity(neighbor) });
    }

    if (baseline.replayError != null) {
        return reject('error', `${spec.subject} ${spec.id}: start-commit replay failed: ${baseline.replayError}`);
    }

    if (baseline.timedOut === true) {
        return reject('error', `${spec.subject} ${spec.id}: start-commit proof timed out`);
    }

    if (baseline.startedAtMs !== undefined && (baseline.reportMtimeMs == null || baseline.reportMtimeMs < baseline.startedAtMs)) {
        return reject('unclear', `${spec.subject} ${spec.id}: start-commit JUnit report is missing or stale`);
    }

    if (baseline.reportDecodeError != null) {
        return reject('unclear', `${spec.subject} ${spec.id}: start-commit ${baseline.reportDecodeError}`);
    }

    const parsedBaseline = parseJUnitReport(baseline.reportXml);

    if (!parsedBaseline.valid) {
        return reject('unclear', `${spec.subject} ${spec.id}: start-commit ${parsedBaseline.reason}`);
    }

    if (parsedBaseline.executed === 0) {
        return reject('unclear', `${spec.subject} ${spec.id}: start-commit proof executed 0 test cases (skipped: ${parsedBaseline.skipped})`);
    }

    // AU-12: Reject contradictory exit codes vs. parsed JUnit outcomes!
    if (baseline.exitCode === 0 && (parsedBaseline.failed > 0 || parsedBaseline.errors > 0)) {
        return reject('unclear', `${spec.subject} ${spec.id}: contradictory start-commit exit code 0 while JUnit report recorded ${parsedBaseline.failed} failure(s) and ${parsedBaseline.errors} error(s)`);
    }

    if (baseline.exitCode === 0 && parsedBaseline.failed === 0 && parsedBaseline.errors === 0) {
        return reject('passed', `${spec.subject} ${spec.id}: proof passed on the start commit without the change`);
    }

    if (baseline.exitCode !== 0 && parsedBaseline.failed === 0 && parsedBaseline.errors === 0) {
        return reject('error', `${spec.subject} ${spec.id}: start-commit run exited ${baseline.exitCode} without recording any failing assertion in JUnit XML`);
    }

    if (spec.witnessedCaseIds !== undefined && spec.witnessedCaseIds.length === 0) {
        return reject('unclear', `${spec.subject} ${spec.id}: requirement tag attribution was ambiguous across equally specific test declarations`);
    }

    const allowedCaseIds = spec.witnessedCaseIds !== undefined
        ? new Set(spec.witnessedCaseIds.filter((id) => passedCandidateIds.has(id)))
        : passedCandidateIds;

    const targetCases = boundTargetId !== null
        ? parsedBaseline.cases.filter((c) => caseIdentity(c) === boundTargetId)
        : parsedBaseline.cases.filter((c) => allowedCaseIds.has(caseIdentity(c)));

    if (targetCases.length === 0) {
        if (parsedBaseline.errors > 0) {
            const err = baseline.reportXml === null ? null : proofError(baseline.reportXml);

            return reject('error', `${spec.subject} ${spec.id}: start-commit test stopped with an error instead of an assertion failure${err === null ? '' : ` (${err.kind}: ${err.message})`}`, err ?? undefined);
        }

        return reject(
            'unclear',
            spec.caseId !== undefined
                ? `${spec.subject} ${spec.id}: target case "${spec.caseId}" did not execute on the start commit`
                : `${spec.subject} ${spec.id}: no baseline failing case matched an executed passing case on candidate (unrelated baseline failure earns zero credit)`,
        );
    }

    const failedTargets = targetCases.filter((c) => c.status === 'failed' && passedCandidateIds.has(caseIdentity(c)));

    if (failedTargets.length === 0) {
        const err = baseline.reportXml === null ? null : proofError(baseline.reportXml);

        if (targetCases.some((c) => c.status === 'error') || parsedBaseline.errors > 0) {
            return reject('error', `${spec.subject} ${spec.id}: start-commit test stopped with an error instead of an assertion failure${err === null ? '' : ` (${err.kind}: ${err.message})`}`, err ?? undefined);
        }

        if (targetCases.some((c) => c.status === 'passed')) {
            return reject('passed', `${spec.subject} ${spec.id}: target case passed on the start commit without the change`);
        }

        return reject('unclear', `${spec.subject} ${spec.id}: target case was skipped or did not produce a matching assertion failure on the start commit`);
    }

    // AU-12: Setup, import, syntax, or missing-code exceptions reported inside <failure> must NOT earn assertion credit.
    const realAssertionFailures: JUnitTestCase[] = [];
    let firstDisguisedError: ProofError | null = null;

    for (const entry of failedTargets) {
        const disguised = classifyFailureAsNonAssertionError(entry);

        if (disguised !== null) {
            firstDisguisedError ??= disguised;
        } else {
            realAssertionFailures.push(entry);
        }
    }

    if (realAssertionFailures.length === 0) {
        return reject(
            'error',
            `${spec.subject} ${spec.id}: start-commit failure was a setup/import/missing-code error rather than an assertion failure${firstDisguisedError === null ? '' : ` (${firstDisguisedError.kind}: ${firstDisguisedError.message})`}`,
            firstDisguisedError ?? undefined,
        );
    }

    const failureText = (entry: JUnitTestCase): string => `${entry.type} ${entry.message} ${entry.body}`;

    if (spec.assertionId !== undefined) {
        const matchedAssertion = realAssertionFailures.some((entry) => failureText(entry).includes(spec.assertionId!));

        if (!matchedAssertion) {
            return reject('unclear', `${spec.subject} ${spec.id}: baseline failure did not match declared assertion "${spec.assertionId}"`);
        }
    }

    if (spec.adverseSignature !== undefined) {
        const sig = spec.adverseSignature;
        const matchedSig = realAssertionFailures.some((entry) => (typeof sig === 'string' ? failureText(entry).includes(sig) : sig.test(failureText(entry))));

        if (!matchedSig) {
            return reject('unclear', `${spec.subject} ${spec.id}: baseline failure did not match declared adverse signature`);
        }
    }

    // AU-12: Every declared neighbor control must also execute and PASS on baseline so broken environments cannot earn credit.
    for (const neighbor of boundNeighborIds) {
        const neighborOnBaseline = parsedBaseline.cases.find((c) => caseIdentity(c) === neighbor.id && c.status === 'passed');

        if (neighborOnBaseline === undefined) {
            return reject('unclear', `${spec.subject} ${spec.id}: neighbor control "${neighbor.label}" did not execute and pass on the start commit`);
        }
    }

    return { credited: true, outcome: 'failed', reason: null };
}

/**
 * Separates candidate passing JUnit test cases into intended target cases vs. sibling neighbor
 * controls so production `proofChecks` NEVER credits a baseline where the target passed and only a
 * neighbor failed, OR where a neighbor also failed on baseline (AU-12).
 */
function partitionCandidateWitnessCases(
    passedCases: readonly JUnitTestCase[],
    options: {
        root: string;
        testPaths: readonly string[];
        tagTemplate: string;
        subject: 'requirement' | 'finding';
        id: string;
        selector?: string | null;
    },
): { targetIds: string[]; neighborIds: string[] } {
    const allIds = passedCases.map(caseIdentity);

    if (passedCases.length <= 1) {
        return { targetIds: allIds, neighborIds: [] };
    }

    const splitByPredicate = (predicate: (entry: JUnitTestCase) => boolean): { targetIds: string[]; neighborIds: string[] } | null => {
        const targets: string[] = [];
        const neighbors: string[] = [];

        for (const entry of passedCases) {
            if (predicate(entry)) targets.push(caseIdentity(entry));
            else neighbors.push(caseIdentity(entry));
        }

        return targets.length > 0 && neighbors.length > 0 ? { targetIds: targets, neighborIds: neighbors } : null;
    };

    // Tier 1 (finding): match explicit proofTest selector (exact identity, regex, or substring) or finding ID.
    if (options.subject === 'finding') {
        const sel = (options.selector ?? '').trim();

        if (sel !== '') {
            let selRe: RegExp | null = null;

            try {
                selRe = new RegExp(sel, 'i');
            } catch {
                selRe = null;
            }

            const bySelector = splitByPredicate((entry) => {
                const idText = caseIdentity(entry);
                const full = `${entry.classname}::${entry.name}`;

                if (entry.name === sel || idText === sel || full === sel) return true;
                if (entry.name.includes(sel) || full.includes(sel)) return true;

                return selRe !== null && (selRe.test(entry.name) || selRe.test(full));
            });

            if (bySelector !== null) return bySelector;
        }
    }

    // Tier 2: explicit subject ID token in `<testcase name="...">` (e.g. `[R-1] rejects bad input`).
    const byNameId = splitByPredicate((entry) => findingIdsIn(entry.name, [options.id]).length > 0);

    if (byNameId !== null) return byNameId;

    // Tier 3: explicit subject ID token in `classname` or `file` (e.g. `test/R-1.mjs` vs `test/other.mjs`).
    const byOriginId = splitByPredicate((entry) => findingIdsIn(`${entry.classname} ${entry.file}`, [options.id]).length > 0);

    if (byOriginId !== null) return byOriginId;

    // Tier 4: source-file tag proximity (`tagTemplate` e.g. `\[{id}\]` on the case's line or line immediately above it),
    // scoped by source file path, enclosing `describe`/`suite`/`context`/`test`/`class` hierarchy, and block-local loop bindings (AU-12).
    if (options.subject === 'requirement' && options.testPaths.length > 0) {
        const escapedId = options.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const tagRe = new RegExp(options.tagTemplate.replaceAll('{id}', escapedId));
        const sourceFiles: SourceFileEntry[] = [];

        for (const rel of options.testPaths) {
            const full = join(options.root, rel);

            if (!existsSync(full)) continue;

            try {
                sourceFiles.push({
                    relPath: normalizeTestFile(rel),
                    absPath: normalizeTestFile(full),
                    lines: readFileSync(full, 'utf8').split('\n'),
                });
            } catch {
                // Skip unreadable path.
            }
        }

        if (sourceFiles.length > 0) {
            const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const stripDatasetSuffix = (raw: string): string => {
                let current = raw.trim();

                while (current !== '') {
                    const next = current
                        .replace(/\s+with data set\b.*$/i, '')
                        .replace(/\s*\([^()]*\)\s*$/, '')
                        .replace(/\s*\[[^[\]]*\]\s*$/, '')
                        .replace(/\s+#\d+\s*$/, '')
                        .trim();

                    if (next === current) break;
                    current = next;
                }

                return current;
            };
            const extractLiterals = (line: string): { value: string; isTemplate: boolean; start: number; end: number }[] => {
                const literals: { value: string; isTemplate: boolean; start: number; end: number }[] = [];
                const re = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
                let match: RegExpExecArray | null;

                while ((match = re.exec(line)) !== null) {
                    const isTemplate = match[3] !== undefined;
                    const raw = match[1] ?? match[2] ?? match[3] ?? '';

                    literals.push({ value: raw, isTemplate, start: match.index, end: re.lastIndex });
                }

                return literals;
            };
            const extractStringList = (arrayBody: string): string[] | null => {
                const items: string[] = [];
                const itemRe = /^\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")\s*(?:,|$)/;
                let rest = arrayBody.trim();

                while (rest !== '') {
                    const m = itemRe.exec(rest);

                    if (m === null) return null;
                    items.push(m[1] ?? m[2] ?? '');
                    rest = rest.slice(m[0].length).trim();
                }

                return items.length > 0 ? items : null;
            };
            const extractFirstCallArg = (
                lines: readonly string[],
                startIdx: number,
                callRe: RegExp,
            ): { titleArg: string; consumedUntilLine: number } | null => {
                const firstLine = lines[startIdx]!;
                const callMatch = callRe.exec(firstLine);

                if (callMatch === null) return null;

                const maxEnd = Math.min(lines.length, startIdx + 8);
                const chunk = lines.slice(startIdx, maxEnd).join('\n');
                const argStart = callMatch.index + callMatch[0].length;
                let depth = 0;
                let quote: string | null = null;
                let lineOffset = 0;

                for (let idx = argStart; idx < chunk.length; idx += 1) {
                    const ch = chunk[idx]!;
                    const next = chunk[idx + 1];

                    if (ch === '\n') {
                        lineOffset += 1;
                    }

                    if (quote !== null) {
                        if (ch === '\\') {
                            if (next === '\n') lineOffset += 1;
                            idx += 1;
                            continue;
                        }

                        if (ch === quote) quote = null;
                        continue;
                    }

                    if (ch === '/' && next === '/') {
                        while (idx + 1 < chunk.length && chunk[idx + 1] !== '\n') idx += 1;
                        continue;
                    }

                    if (ch === '/' && next === '*') {
                        idx += 2;
                        while (idx + 1 < chunk.length && !(chunk[idx] === '*' && chunk[idx + 1] === '/')) {
                            if (chunk[idx] === '\n') lineOffset += 1;
                            idx += 1;
                        }
                        idx += 1;
                        continue;
                    }

                    if (ch === "'" || ch === '"' || ch === '`') {
                        quote = ch;
                        continue;
                    }

                    if (ch === '(' || ch === '[' || ch === '{') {
                        depth += 1;
                        continue;
                    }

                    if (ch === ')' || ch === ']' || ch === '}') {
                        if (depth === 0) {
                            return {
                                titleArg: chunk.slice(argStart, idx).trim(),
                                consumedUntilLine: startIdx + lineOffset,
                            };
                        }

                        depth -= 1;
                        continue;
                    }

                    if (depth === 0 && ch === ',') {
                        return {
                            titleArg: chunk.slice(argStart, idx).trim(),
                            consumedUntilLine: startIdx + lineOffset,
                        };
                    }
                }

                return null;
            };
            const TEST_DECL_CALL_RE = /\b(?:it|test)(?:\.(?:only|skip|todo|concurrent|sequential))?\s*\(/;
            const SUITE_DECL_CALL_RE = /\b(?:(?:test\.)?describe|suite|context)(?:\.(?:only|skip|todo|concurrent|sequential))?\s*\(/;
            const extractTestDeclarationTitleArg = (lines: readonly string[], startIdx: number): { titleArg: string; consumedUntilLine: number } | null => {
                if (SUITE_DECL_CALL_RE.test(lines[startIdx]!)) {
                    return null;
                }

                return extractFirstCallArg(lines, startIdx, TEST_DECL_CALL_RE);
            };

            interface TagLineRef {
                sf: SourceFileEntry;
                lineIdx: number;
            }
            interface ResolvedTestDecl {
                sf: SourceFileEntry;
                titleArg: string;
                lineIdx: number;
                enclosingSuites: EnclosingSuiteScope[];
                bindings: Map<string, string[]>;
                extraTagRefs: TagLineRef[];
            }
            interface FileScopeAnalysis {
                baseBindings: Map<string, string[]>;
                lineBindings: Map<string, string[]>[];
                enclosingSuites: EnclosingSuiteScope[][];
                hasExplicitSuites: boolean;
                resolvedTestDecls: ResolvedTestDecl[];
                coveredJsCallLines: Set<number>;
                namedFnLineRanges: { startLine: number; endLine: number }[];
            }

            // AU-12: Build the cross-module surface + import graph across `sourceFiles` AND any
            // transitively imported relative helper modules inside `options.root` (bounded so large
            // repositories remain fast and never read outside the repository).
            const moduleSurfacesByAbs = new Map<string, ModuleSurface>();
            // Every test file gets a surface. The limit applies only to imported helper modules,
            // because a repository can hold many more test files than the limit.
            const importedModuleLimit = 128;
            let importedModuleCount = 0;
            const parseQueue: { sf: SourceFileEntry; depth: number }[] = sourceFiles.map((sf) => ({ sf, depth: 0 }));

            while (parseQueue.length > 0) {
                const item = parseQueue.shift()!;

                if (moduleSurfacesByAbs.has(item.sf.absPath)) continue;

                if (item.depth > 0) {
                    if (importedModuleCount >= importedModuleLimit) continue;

                    importedModuleCount += 1;
                }

                const surface = parseModuleSurfaceWithAst(item.sf, options.root);

                moduleSurfacesByAbs.set(item.sf.absPath, surface);

                if (item.depth >= 8) continue;

                for (const targetAbs of surface.importedTargets) {
                    if (moduleSurfacesByAbs.has(targetAbs)) continue;

                    try {
                        const targetLines = readFileSync(targetAbs, 'utf8').split('\n');
                        const targetEntry: SourceFileEntry = {
                            relPath: normalizeTestFile(relative(options.root, targetAbs)),
                            absPath: targetAbs,
                            lines: targetLines,
                        };

                        parseQueue.push({ sf: targetEntry, depth: item.depth + 1 });
                    } catch {
                        // Skip unreadable imported module.
                    }
                }
            }

            // Build transitive reverse-import index: targetAbs -> every test `SourceFileEntry` that
            // directly or transitively imports it (so JUnit `file=".../test/suites.mjs"` or
            // `file=".../helpers/suites.mjs"` always includes its importing test suite file!).
            const importersByTargetAbs = new Map<string, Set<SourceFileEntry>>();

            for (const sf of sourceFiles) {
                const visited = new Set<string>();
                const walkQueue: string[] = [sf.absPath];

                while (walkQueue.length > 0) {
                    const curAbs = walkQueue.shift()!;
                    const curSurface = moduleSurfacesByAbs.get(curAbs);

                    if (curSurface === undefined) continue;

                    for (const depAbs of curSurface.importedTargets) {
                        if (visited.has(depAbs)) continue;
                        visited.add(depAbs);

                        let set = importersByTargetAbs.get(depAbs);

                        if (set === undefined) {
                            set = new Set<SourceFileEntry>();
                            importersByTargetAbs.set(depAbs, set);
                        }

                        set.add(sf);
                        walkQueue.push(depAbs);
                    }
                }
            }

            const bindingsAtOffset = (
                surface: ModuleSurface,
                pos: number,
                inherited?: Map<string, string[]>,
            ): Map<string, string[]> => {
                const merged = new Map<string, string[]>(inherited ?? surface.baseBindings);

                for (const lb of surface.loopSpans) {
                    if (lb.bodyStart <= pos && pos < lb.bodyEnd) {
                        merged.set(lb.name, lb.items);
                    }
                }

                return merged;
            };

            const isDirectChildOf = (
                surface: ModuleSurface,
                pos: number,
                regionStart: number,
                regionEnd: number,
                strictStart: boolean,
            ): boolean => {
                if (strictStart ? !(regionStart < pos && pos < regionEnd) : !(regionStart <= pos && pos < regionEnd)) {
                    return false;
                }

                for (const inner of surface.allScopeRegions) {
                    if (inner.bodyStart === regionStart && inner.bodyEnd === regionEnd) continue;

                    const innerInsideRegion = inner.bodyStart >= regionStart && inner.bodyEnd <= regionEnd;

                    if (!innerInsideRegion) continue;

                    const innerStrict = surface.sourceText[inner.bodyStart] === '{';

                    if (innerStrict ? (inner.bodyStart < pos && pos < inner.bodyEnd) : (inner.bodyStart <= pos && pos < inner.bodyEnd)) {
                        return false;
                    }
                }

                return true;
            };

            const resolveDirectNamedFnAt = (surface: ModuleSurface, name: string, callPos: number): NamedFnDef | null => {
                const defs = surface.namedFns.get(name);

                if (defs === undefined || defs.length === 0) return null;
                if (defs.length === 1) return defs[0]!;

                let bestBefore: NamedFnDef | null = null;

                for (const def of defs) {
                    if (def.declPos <= callPos && (bestBefore === null || def.declPos > bestBefore.declPos)) {
                        bestBefore = def;
                    }
                }

                return bestBefore ?? defs[0]!;
            };

            const resolveAliasAt = (surface: ModuleSurface, name: string, callPos: number): FnAliasDef | null => {
                const aliases = surface.fnAliases.get(name);

                if (aliases === undefined || aliases.length === 0) return null;
                if (aliases.length === 1) return aliases[0]!;

                let bestBefore: FnAliasDef | null = null;

                for (const alias of aliases) {
                    if (alias.declPos <= callPos && (bestBefore === null || alias.declPos > bestBefore.declPos)) {
                        bestBefore = alias;
                    }
                }

                return bestBefore ?? aliases[0]!;
            };

            interface ResolvedSymbol {
                surface: ModuleSurface;
                def: NamedFnDef;
                tagRefs: TagLineRef[];
            }

            const resolveExportedSymbol = (
                surface: ModuleSurface,
                exportName: string,
                visited: Set<string>,
            ): ResolvedSymbol | null => {
                const key = `${surface.sf.absPath}::${exportName}`;

                if (visited.has(key)) return null;
                visited.add(key);

                // 1. Direct or locally aliased export in this module.
                const localTarget = surface.localExportAliases.get(exportName) ?? exportName;
                const localResolved = resolveSymbolInSurface(surface, localTarget, surface.sourceLen, visited);

                if (localResolved !== null) return localResolved;

                // 2. If exportName is dotted (e.g. `ns.tax` or `default.tax`), check `reExports` on its prefix.
                const dotIdx = exportName.indexOf('.');
                const prefix = dotIdx === -1 ? exportName : exportName.slice(0, dotIdx);
                const suffix = dotIdx === -1 ? '' : exportName.slice(dotIdx + 1);
                const reExp = surface.reExports.get(prefix);

                if (reExp !== undefined) {
                    const targetSurface = moduleSurfacesByAbs.get(reExp.targetAbs);

                    if (targetSurface !== undefined) {
                        const nextName = reExp.sourceName === '*'
                            ? (suffix === '' ? 'default' : suffix)
                            : (suffix === '' ? reExp.sourceName : `${reExp.sourceName}.${suffix}`);
                        const resolved = resolveExportedSymbol(targetSurface, nextName, visited);

                        if (resolved !== null) return resolved;
                    }
                }

                // 3. `export * from './other'` barrel re-exports.
                for (const starAbs of surface.starReExports) {
                    const targetSurface = moduleSurfacesByAbs.get(starAbs);

                    if (targetSurface === undefined) continue;

                    const resolved = resolveExportedSymbol(targetSurface, exportName, visited);

                    if (resolved !== null) return resolved;
                }

                return null;
            };

            const resolveSymbolInSurface = (
                surface: ModuleSurface,
                name: string,
                callPos: number,
                visited: Set<string> = new Set(),
            ): ResolvedSymbol | null => {
                const seenLocal = new Set<string>();
                const tagRefs: TagLineRef[] = [];
                let current = name;
                let curPos = callPos;

                for (let hops = 0; hops < 16; hops += 1) {
                    if (seenLocal.has(current)) return null;
                    seenLocal.add(current);

                    const direct = resolveDirectNamedFnAt(surface, current, curPos);

                    if (direct !== null) {
                        return { surface, def: direct, tagRefs };
                    }

                    const alias = resolveAliasAt(surface, current, curPos);

                    if (alias !== null) {
                        tagRefs.push({ sf: surface.sf, lineIdx: alias.declLineIdx });
                        current = alias.target;
                        curPos = alias.declPos;
                        continue;
                    }

                    // Check cross-module import bindings (`import { tax }`, `import * as s`, `import def`, `require`).
                    const dotIdx = current.indexOf('.');
                    const head = dotIdx === -1 ? current : current.slice(0, dotIdx);
                    const tailProp = dotIdx === -1 ? '' : current.slice(dotIdx + 1);

                    // Also follow local aliases on the head of a dotted member access (`const s2 = s; s2.tax`).
                    if (dotIdx !== -1) {
                        const headAlias = resolveAliasAt(surface, head, curPos);

                        if (headAlias !== null) {
                            tagRefs.push({ sf: surface.sf, lineIdx: headAlias.declLineIdx });
                            current = `${headAlias.target}.${tailProp}`;
                            curPos = headAlias.declPos;
                            continue;
                        }
                    }

                    const imp = surface.importBindings.get(head);

                    if (imp !== undefined) {
                        const targetSurface = moduleSurfacesByAbs.get(imp.targetAbs);

                        if (targetSurface !== undefined) {
                            const nextExport = imp.exportedName === '*'
                                ? (tailProp === '' ? 'default' : tailProp)
                                : (tailProp === '' ? imp.exportedName : `${imp.exportedName}.${tailProp}`);
                            const resolved = resolveExportedSymbol(targetSurface, nextExport, visited);

                            if (resolved !== null) {
                                return {
                                    surface: resolved.surface,
                                    def: resolved.def,
                                    tagRefs: [
                                        ...tagRefs,
                                        ...(imp.singleBinding ? [{ sf: surface.sf, lineIdx: imp.importLineIdx }] : []),
                                        ...resolved.tagRefs,
                                    ],
                                };
                            }
                        }
                    }

                    return null;
                }

                return null;
            };

            const runnerMemberKind = (prop: string): RunnerKind | null => {
                if (prop === 'describe' || prop === 'suite' || prop === 'context' || prop === 'test.describe') return 'suite';
                if (prop === 'it') return 'test';
                if (prop === 'test') return 'test-namespace';

                return null;
            };
            const isNamespaceKind = (kind: RunnerKind | null | undefined): boolean => kind === 'namespace' || kind === 'test-namespace';
            const callableRunnerKind = (kind: RunnerKind | null | undefined): 'suite' | 'test' | null => {
                if (kind === 'suite') return 'suite';
                if (kind === 'test' || kind === 'test-namespace') return 'test';

                return null;
            };
            const BUILTIN_RUNNER_NAMES = new Set(['describe', 'test.describe', 'suite', 'context', 'it', 'test']);
            const extractGetterReturnExpr = (surface: ModuleSurface, def: NamedFnDef): string | null => {
                const rawBody = surface.sourceText.slice(def.bodyStart, def.bodyEnd).trim();
                let expr = rawBody;

                if (expr.startsWith('{')) {
                    const inner = expr.slice(1).trim().replace(/;$/, '').trim();
                    const retMatch = /^return\s+([\s\S]+)$/.exec(inner);

                    if (retMatch === null) return null;
                    expr = retMatch[1]!.trim().replace(/;$/, '').trim();
                }

                if (expr === '' || expr.includes('\n') && !/^[A-Za-z0-9_$.[\]'"()\s]+$/.test(expr)) return null;

                const reqExpr = /^(?:require\s*\(\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)")\s*\)|\(?\s*await\s+import\s*\(\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)")\s*\)\s*\)?)(?:\s*(?:\.\s*([A-Za-z_$][A-Za-z0-9_$]*)|\[\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)")\s*\]))?$/.exec(expr);

                if (reqExpr !== null) {
                    const spec = reqExpr[1] ?? reqExpr[2] ?? reqExpr[3] ?? reqExpr[4] ?? '';
                    const prop = reqExpr[5] ?? reqExpr[6] ?? reqExpr[7] ?? '*';

                    if (new Set(['node:test', 'vitest', '@jest/globals', 'bun:test', 'mocha']).has(spec)) {
                        return `__runner_spec__:${prop}`;
                    }
                }

                const cleaned = expr.replace(/\s+/g, '').replace(/\[\s*['"]([A-Za-z_$][A-Za-z0-9_$]*)['"]\s*\]/g, '.$1');

                return /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(cleaned) ? cleaned : null;
            };

            const resolveExportedRunnerKind = (
                surface: ModuleSurface,
                exportName: string,
                visited: Set<string>,
            ): RunnerKind | null => {
                const visitKey = `rk:${surface.sf.absPath}:${exportName}`;

                if (visited.has(visitKey)) return null;
                visited.add(visitKey);

                const directExported = surface.exportedRunnerKinds.get(exportName);

                if (directExported !== undefined) return directExported;

                // Peel dotted prefixes (`dsl.runner.describe`, `runner.group`, `default.describe`).
                for (let dotIdx = exportName.indexOf('.'); dotIdx !== -1; dotIdx = exportName.indexOf('.', dotIdx + 1)) {
                    const prefix = exportName.slice(0, dotIdx);
                    const suffix = exportName.slice(dotIdx + 1);
                    const prefixReExp = surface.reExports.get(prefix);

                    if (prefixReExp !== undefined) {
                        const targetSurface = moduleSurfacesByAbs.get(prefixReExp.targetAbs);

                        if (targetSurface !== undefined) {
                            const nextName = prefixReExp.sourceName === '*'
                                ? suffix
                                : `${prefixReExp.sourceName}.${suffix}`;
                            const viaPrefixRe = resolveExportedRunnerKind(targetSurface, nextName, visited);

                            if (viaPrefixRe !== null) return viaPrefixRe;
                        }
                    }

                    const prefixKind = resolveExportedRunnerKind(surface, prefix, visited);

                    if (isNamespaceKind(prefixKind)) {
                        const mk = runnerMemberKind(suffix);

                        if (mk !== null) return mk;
                    }
                }

                if (exportName !== 'default') {
                    if (!BUILTIN_RUNNER_NAMES.has(exportName)) {
                        if (surface.suiteCallNames.has(exportName)) return 'suite';
                        if (surface.testCallNames.has(exportName) && surface.testRunnerNamespaces.has(exportName)) return 'test-namespace';
                        if (surface.testCallNames.has(exportName)) return 'test';
                        if (surface.testRunnerNamespaces.has(exportName)) return 'namespace';
                    }

                    // CommonJS `module.exports = require('node:test')` or ESM `export default nt`.
                    const defaultKind = surface.exportedRunnerKinds.get('default');

                    if (isNamespaceKind(defaultKind)) {
                        const mk = runnerMemberKind(exportName);

                        if (mk !== null) return mk;
                    }
                }

                const localAlias = surface.localExportAliases.get(exportName);

                if (localAlias !== undefined && localAlias !== exportName) {
                    const viaLocal = resolveRunnerKindInSurface(surface, localAlias, surface.sourceLen, visited);

                    if (viaLocal !== null) return viaLocal;
                }

                const reExp = surface.reExports.get(exportName);

                if (reExp !== undefined) {
                    const targetSurface = moduleSurfacesByAbs.get(reExp.targetAbs);

                    if (targetSurface !== undefined) {
                        if (reExp.sourceName === '*') {
                            if (targetSurface.starRunnerReExport || isNamespaceKind(targetSurface.exportedRunnerKinds.get('default'))) {
                                return 'namespace';
                            }

                            const targetDef = resolveExportedRunnerKind(targetSurface, 'default', visited);

                            if (isNamespaceKind(targetDef)) return 'namespace';
                        } else {
                            const viaRe = resolveExportedRunnerKind(targetSurface, reExp.sourceName, visited);

                            if (viaRe !== null) return viaRe;
                        }
                    }
                }

                if (surface.starRunnerReExport) {
                    const mk = runnerMemberKind(exportName);

                    if (mk !== null) return mk;
                }

                for (const starTarget of surface.starReExports) {
                    const targetSurface = moduleSurfacesByAbs.get(starTarget);

                    if (targetSurface !== undefined) {
                        const viaStar = resolveExportedRunnerKind(targetSurface, exportName, visited);

                        if (viaStar !== null) return viaStar;
                    }
                }

                const aliasDef = resolveAliasAt(surface, exportName, surface.sourceLen);

                if (aliasDef !== null) {
                    return resolveRunnerKindInSurface(surface, aliasDef.target, aliasDef.declPos, visited);
                }

                // Exported getter returning a runner/namespace (`export const getRunner = () => nt`).
                const getterDef = resolveDirectNamedFnAt(surface, exportName, surface.sourceLen);

                if (getterDef !== null) {
                    const retExpr = extractGetterReturnExpr(surface, getterDef);

                    if (retExpr !== null) {
                        if (retExpr.startsWith('__runner_spec__:')) {
                            const prop = retExpr.slice('__runner_spec__:'.length);

                            return prop === '*' ? 'namespace' : runnerMemberKind(prop);
                        }

                        const viaGetter = resolveRunnerKindInSurface(surface, retExpr, getterDef.declPos, visited);

                        if (viaGetter !== null) return viaGetter;
                    }
                }

                return null;
            };

            const resolveRunnerKindInSurface = (
                surface: ModuleSurface,
                rawName: string,
                callPos: number,
                visited: Set<string> = new Set(),
                paramRunnerKinds?: ReadonlyMap<string, RunnerKind>,
            ): RunnerKind | null => {
                const seenLocal = new Set<string>();
                let current = rawName.replace(/\.(?:only|skip|todo|concurrent|sequential)$/, '');
                let curPos = callPos;

                for (let hops = 0; hops < 16; hops += 1) {
                    if (seenLocal.has(current)) return null;
                    seenLocal.add(current);

                    const paramKind = paramRunnerKinds?.get(current);

                    if (paramKind !== undefined) return paramKind;

                    const directLocalKind = surface.exportedRunnerKinds.get(current);

                    if (directLocalKind !== undefined) return directLocalKind;

                    if (surface.suiteCallNames.has(current)) return 'suite';
                    if (surface.testCallNames.has(current) && surface.testRunnerNamespaces.has(current)) return 'test-namespace';
                    if (surface.testCallNames.has(current)) return 'test';
                    if (surface.testRunnerNamespaces.has(current)) return 'namespace';

                    const alias = resolveAliasAt(surface, current, curPos);

                    if (alias !== null) {
                        current = alias.target.replace(/\.(?:only|skip|todo|concurrent|sequential)$/, '');
                        curPos = alias.declPos;
                        continue;
                    }

                    // Check simple local getter (`const getRunner = () => nt; const r = getRunner()`).
                    const directFn = resolveDirectNamedFnAt(surface, current, curPos);

                    if (directFn !== null) {
                        const retExpr = extractGetterReturnExpr(surface, directFn);

                        if (retExpr !== null) {
                            if (retExpr.startsWith('__runner_spec__:')) {
                                const prop = retExpr.slice('__runner_spec__:'.length);

                                return prop === '*' ? 'namespace' : runnerMemberKind(prop);
                            }

                            current = retExpr.replace(/\.(?:only|skip|todo|concurrent|sequential)$/, '');
                            curPos = directFn.declPos;
                            continue;
                        }
                    }

                    // Check ALL dotted prefixes (`box.runner.describe`, `dsl.runner.it`, `getRunner().describe`).
                    let rewrotePrefix = false;

                    for (let dIdx = current.indexOf('.'); dIdx !== -1; dIdx = current.indexOf('.', dIdx + 1)) {
                        const prefix = current.slice(0, dIdx);
                        const suffix = current.slice(dIdx + 1);
                        const paramPrefixKind = paramRunnerKinds?.get(prefix);

                        if (isNamespaceKind(paramPrefixKind)
                            || surface.testRunnerNamespaces.has(prefix)
                            || isNamespaceKind(surface.exportedRunnerKinds.get(prefix))) {
                            const mk = runnerMemberKind(suffix);

                            if (mk !== null) return mk;
                        }

                        const prefixAlias = resolveAliasAt(surface, prefix, curPos);

                        if (prefixAlias !== null) {
                            current = `${prefixAlias.target}.${suffix}`.replace(/\.(?:only|skip|todo|concurrent|sequential)$/, '');
                            curPos = prefixAlias.declPos;
                            rewrotePrefix = true;
                            break;
                        }

                        const prefixFn = resolveDirectNamedFnAt(surface, prefix, curPos);

                        if (prefixFn !== null) {
                            const retExpr = extractGetterReturnExpr(surface, prefixFn);

                            if (retExpr !== null) {
                                if (retExpr.startsWith('__runner_spec__:')) {
                                    const prop = retExpr.slice('__runner_spec__:'.length);

                                    if (prop === '*' || prop === 'default' || prop === 'test') {
                                        const mk = runnerMemberKind(suffix);

                                        if (mk !== null) return mk;
                                    }
                                } else {
                                    current = `${retExpr}.${suffix}`.replace(/\.(?:only|skip|todo|concurrent|sequential)$/, '');
                                    curPos = prefixFn.declPos;
                                    rewrotePrefix = true;
                                    break;
                                }
                            }
                        }
                    }

                    if (rewrotePrefix) continue;

                    const dotIdx = current.indexOf('.');
                    const head = dotIdx === -1 ? current : current.slice(0, dotIdx);
                    const tailProp = dotIdx === -1 ? '' : current.slice(dotIdx + 1);
                    const imp = surface.importBindings.get(head);

                    if (imp !== undefined) {
                        const targetSurface = moduleSurfacesByAbs.get(imp.targetAbs);

                        if (targetSurface !== undefined) {
                            const nextExport = imp.exportedName === '*'
                                ? (tailProp === '' ? 'default' : tailProp)
                                : (tailProp === '' ? imp.exportedName : `${imp.exportedName}.${tailProp}`);
                            const resolvedKind = resolveExportedRunnerKind(targetSurface, nextExport, visited);

                            if (resolvedKind !== null) {
                                return resolvedKind;
                            }

                            if (tailProp !== '') {
                                const headExport = imp.exportedName === '*' ? 'default' : imp.exportedName;
                                const headKind = resolveExportedRunnerKind(targetSurface, headExport, visited);

                                if (isNamespaceKind(headKind)) {
                                    const mk = runnerMemberKind(tailProp);

                                    if (mk !== null) return mk;
                                }
                            }
                        }
                    }

                    return null;
                }

                return null;
            };

            const analyzeModule = (surface: ModuleSurface): FileScopeAnalysis => {
                const { sf, isPhp, sourceText, sourceLen, lineStarts, baseBindings, suiteSpans, loopSpans, callDecls, allNamedFnBodies, offsetToLine } = surface;
                let hasExplicitSuites = surface.hasExplicitSuites;
                const resolvedTestDecls: ResolvedTestDecl[] = [];
                const coveredJsCallLines = new Set<number>();

                for (const c of callDecls) {
                    for (let ln = c.lineIdx; ln <= c.titleEndLineIdx; ln += 1) {
                        coveredJsCallLines.add(ln);
                    }
                }

                for (const h of surface.helperCalls) {
                    const rk = callableRunnerKind(resolveRunnerKindInSurface(surface, h.name, h.callPos));

                    if (rk === 'suite' || rk === 'test') {
                        for (let ln = h.callLineIdx; ln <= h.titleEndLineIdx; ln += 1) {
                            coveredJsCallLines.add(ln);
                        }
                    }
                }

                interface BoundParamCallback {
                    surface: ModuleSurface;
                    inlineBody?: { bodyStart: number; bodyEnd: number };
                    refName?: string;
                    callPos?: number;
                    bindings: Map<string, string[]>;
                    tagRefs: TagLineRef[];
                    parentParamCallbacks: Map<string, BoundParamCallback>;
                    parentParamRunnerKinds: Map<string, RunnerKind>;
                }

                const evalSimpleStringArg = (rawExpr: string, bindings: Map<string, string[]>): string[] | undefined => {
                    const expr = rawExpr.trim();

                    if (expr === '') return undefined;

                    const direct = bindings.get(expr);

                    if (direct !== undefined && direct.length > 0) return direct;

                    const lit = /^(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")$/.exec(expr);

                    if (lit !== null) return [lit[1] ?? lit[2] ?? ''];

                    const tpl = /^`((?:[^`\\]|\\.)*)`$/.exec(expr);

                    if (tpl !== null) {
                        const body = tpl[1]!;

                        if (!body.includes('${')) return [body];

                        let variants = [''];
                        let cursor = 0;

                        for (const m of body.matchAll(/\$\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\}/g)) {
                            const idx = m.index ?? 0;
                            const prefix = body.slice(cursor, idx);
                            const vals = bindings.get(m[1]!);

                            if (vals === undefined || vals.length === 0) return undefined;

                            variants = variants.flatMap((v) => vals.map((val) => `${v}${prefix}${val}`));
                            cursor = idx + m[0].length;
                        }

                        const tail = body.slice(cursor);

                        return variants.map((v) => `${v}${tail}`);
                    }

                    return undefined;
                };

                const expandRegion = (
                    curSurface: ModuleSurface,
                    regionStart: number,
                    regionEnd: number,
                    strictStart: boolean,
                    suiteStack: EnclosingSuiteScope[],
                    inheritedBindings: Map<string, string[]>,
                    extraTagRefs: TagLineRef[],
                    visitedFns: Set<NamedFnDef>,
                    depth: number,
                    paramCallbacks: Map<string, BoundParamCallback> = new Map(),
                    paramRunnerKinds: Map<string, RunnerKind> = new Map(),
                ): boolean => {
                    if (depth > 16) return false;

                    let producedNested = false;
                    const directCalls = curSurface.callDecls.filter((c) => isDirectChildOf(curSurface, c.callPos, regionStart, regionEnd, strictStart));

                    for (const c of directCalls) {
                        producedNested = true;
                        const callBindings = bindingsAtOffset(curSurface, c.callPos, inheritedBindings);
                        const nextSuiteFrame: EnclosingSuiteScope = {
                            sf: curSurface.sf,
                            titleArg: c.titleArg,
                            lineIdx: c.lineIdx,
                            explicitSuite: c.kind === 'suite',
                            bindings: callBindings,
                        };
                        let childProduced = false;
                        const ownCallbackTagRefs: TagLineRef[] = [];

                        if (c.inlineBody !== null) {
                            const bodyStrict = curSurface.sourceText[c.inlineBody.bodyStart] === '{';

                            childProduced = expandRegion(
                                curSurface,
                                c.inlineBody.bodyStart,
                                c.inlineBody.bodyEnd,
                                bodyStrict,
                                [...suiteStack, nextSuiteFrame],
                                callBindings,
                                extraTagRefs,
                                visitedFns,
                                depth + 1,
                                paramCallbacks,
                                paramRunnerKinds,
                            );
                        } else if (c.candidateCallbackRefs.length > 0) {
                            // 1. Check formal parameter callback bindings first (e.g. `registerSuite(title, cb)` calling `describe(title, cb)`).
                            const boundParam = c.candidateCallbackRefs
                                .map((refName) => paramCallbacks.get(refName))
                                .find((entry) => entry !== undefined);

                            if (boundParam !== undefined) {
                                if (boundParam.inlineBody !== undefined) {
                                    const bodyStrict = boundParam.surface.sourceText[boundParam.inlineBody.bodyStart] === '{';

                                    childProduced = expandRegion(
                                        boundParam.surface,
                                        boundParam.inlineBody.bodyStart,
                                        boundParam.inlineBody.bodyEnd,
                                        bodyStrict,
                                        [...suiteStack, nextSuiteFrame],
                                        boundParam.bindings,
                                        [...extraTagRefs, ...boundParam.tagRefs],
                                        visitedFns,
                                        depth + 1,
                                        boundParam.parentParamCallbacks,
                                        boundParam.parentParamRunnerKinds,
                                    );
                                } else if (boundParam.refName !== undefined) {
                                    const resolvedParamFn = resolveSymbolInSurface(boundParam.surface, boundParam.refName, boundParam.callPos ?? 0);

                                    if (resolvedParamFn !== null && !visitedFns.has(resolvedParamFn.def)) {
                                        ownCallbackTagRefs.push(...boundParam.tagRefs, ...resolvedParamFn.tagRefs, { sf: resolvedParamFn.surface.sf, lineIdx: resolvedParamFn.def.declLineIdx });
                                        const nextVisited = new Set(visitedFns);

                                        nextVisited.add(resolvedParamFn.def);
                                        const bodyStrict = resolvedParamFn.surface.sourceText[resolvedParamFn.def.bodyStart] === '{';
                                        const targetBindings = resolvedParamFn.surface === boundParam.surface
                                            ? boundParam.bindings
                                            : resolvedParamFn.surface.baseBindings;

                                        childProduced = expandRegion(
                                            resolvedParamFn.surface,
                                            resolvedParamFn.def.bodyStart,
                                            resolvedParamFn.def.bodyEnd,
                                            bodyStrict,
                                            [...suiteStack, nextSuiteFrame],
                                            targetBindings,
                                            [...extraTagRefs, ...ownCallbackTagRefs],
                                            nextVisited,
                                            depth + 1,
                                            boundParam.parentParamCallbacks,
                                            boundParam.parentParamRunnerKinds,
                                        );
                                    }
                                }
                            } else {
                                const resolved = c.candidateCallbackRefs
                                    .map((refName) => resolveSymbolInSurface(curSurface, refName, c.callPos))
                                    .find((entry) => entry !== null) ?? null;

                                if (resolved !== null && !visitedFns.has(resolved.def)) {
                                    ownCallbackTagRefs.push(...resolved.tagRefs, { sf: resolved.surface.sf, lineIdx: resolved.def.declLineIdx });
                                    const nextVisited = new Set(visitedFns);

                                    nextVisited.add(resolved.def);
                                    const bodyStrict = resolved.surface.sourceText[resolved.def.bodyStart] === '{';
                                    const targetBindings = resolved.surface === curSurface ? callBindings : resolved.surface.baseBindings;

                                    childProduced = expandRegion(
                                        resolved.surface,
                                        resolved.def.bodyStart,
                                        resolved.def.bodyEnd,
                                        bodyStrict,
                                        [...suiteStack, nextSuiteFrame],
                                        targetBindings,
                                        [...extraTagRefs, ...ownCallbackTagRefs],
                                        nextVisited,
                                        depth + 1,
                                    );
                                }
                            }
                        }

                        // AU-12 fail-closed invariant: when a `describe`/`suite`/`context` has a callback
                        // expression (or non-empty body calling an external/opaque helper) that could NOT
                        // be statically expanded, emit a synthetic opaque member declaration under that
                        // suite so an untagged opaque sibling suite ALWAYS claims its own runtime cases
                        // and can NEVER let a tagged suite steal credit via fallback!
                        const hasNonEmptyInline = c.inlineBody !== null
                            && curSurface.sourceText.slice(
                                curSurface.sourceText[c.inlineBody.bodyStart] === '{' ? c.inlineBody.bodyStart + 1 : c.inlineBody.bodyStart,
                                c.inlineBody.bodyEnd,
                            ).trim() !== '';

                        if (c.kind === 'suite' && !childProduced && ((c.inlineBody === null && c.hasCallbackArg) || hasNonEmptyInline)) {
                            resolvedTestDecls.push({
                                sf: curSurface.sf,
                                titleArg: '__lad_opaque_suite_member__',
                                lineIdx: c.lineIdx,
                                enclosingSuites: [...suiteStack, nextSuiteFrame],
                                bindings: callBindings,
                                extraTagRefs: [...extraTagRefs, ...ownCallbackTagRefs],
                            });
                        }

                        if (childProduced) {
                            hasExplicitSuites = true;
                        }

                        if (c.kind === 'test') {
                            resolvedTestDecls.push({
                                sf: curSurface.sf,
                                titleArg: c.titleArg,
                                lineIdx: c.lineIdx,
                                enclosingSuites: suiteStack,
                                bindings: callBindings,
                                extraTagRefs: [...extraTagRefs, ...ownCallbackTagRefs],
                            });
                        }
                    }

                    // Expand helper function calls (both same-file and cross-module imported helpers,
                    // binding formal title/callback parameters such as `registerSuite('Tax', tax)`) (AU-12)!
                    {
                        const directHelpers = curSurface.helperCalls.filter((h) => isDirectChildOf(curSurface, h.callPos, regionStart, regionEnd, strictStart));

                        for (const h of directHelpers) {
                            let resolvedRunnerKind = callableRunnerKind(
                                resolveRunnerKindInSurface(curSurface, h.name, h.callPos, new Set(), paramRunnerKinds),
                            );

                            // Recognize Node subtests (`t.test('rounds', () => ...)`) inside an enclosing test/suite!
                            if (resolvedRunnerKind === null
                                && suiteStack.length > 0
                                && /\.test(?:\.(?:only|skip|todo|concurrent|sequential))?$/.test(h.name)
                                && h.args.length >= 2) {
                                resolvedRunnerKind = 'test';
                            }

                            if ((resolvedRunnerKind === 'suite' || resolvedRunnerKind === 'test') && h.args.length >= 1) {
                                if (curSurface === surface) {
                                    for (let ln = h.callLineIdx; ln <= h.titleEndLineIdx; ln += 1) {
                                        coveredJsCallLines.add(ln);
                                    }
                                }

                                const titleArg = h.args[0]!.text;

                                if (titleArg !== '') {
                                    producedNested = true;
                                    const callBindings = bindingsAtOffset(curSurface, h.callPos, inheritedBindings);
                                    const nextSuiteFrame: EnclosingSuiteScope = {
                                        sf: curSurface.sf,
                                        titleArg,
                                        lineIdx: h.callLineIdx,
                                        explicitSuite: resolvedRunnerKind === 'suite',
                                        bindings: callBindings,
                                    };
                                    let inlineBody: { bodyStart: number; bodyEnd: number } | null = null;
                                    const candidateCallbackRefs: string[] = [];

                                    for (let a = 1; a < h.args.length; a += 1) {
                                        const arg = h.args[a]!;

                                        if (arg.inlineBody !== null) {
                                            inlineBody = arg.inlineBody;
                                            break;
                                        }
                                    }

                                    if (inlineBody === null) {
                                        for (let a = 1; a < h.args.length; a += 1) {
                                            const arg = h.args[a]!;

                                            if (arg.callbackRef !== null) {
                                                candidateCallbackRefs.push(arg.callbackRef);
                                            }
                                        }
                                    }

                                    let childProduced = false;
                                    const ownCallbackTagRefs: TagLineRef[] = [];

                                    if (inlineBody !== null) {
                                        const bodyStrict = curSurface.sourceText[inlineBody.bodyStart] === '{';

                                        childProduced = expandRegion(
                                            curSurface,
                                            inlineBody.bodyStart,
                                            inlineBody.bodyEnd,
                                            bodyStrict,
                                            [...suiteStack, nextSuiteFrame],
                                            callBindings,
                                            extraTagRefs,
                                            visitedFns,
                                            depth + 1,
                                            paramCallbacks,
                                            paramRunnerKinds,
                                        );
                                    } else if (candidateCallbackRefs.length > 0) {
                                        const boundParam = candidateCallbackRefs
                                            .map((refName) => paramCallbacks.get(refName))
                                            .find((entry) => entry !== undefined);

                                        if (boundParam !== undefined) {
                                            if (boundParam.inlineBody !== undefined) {
                                                const bodyStrict = boundParam.surface.sourceText[boundParam.inlineBody.bodyStart] === '{';

                                                childProduced = expandRegion(
                                                    boundParam.surface,
                                                    boundParam.inlineBody.bodyStart,
                                                    boundParam.inlineBody.bodyEnd,
                                                    bodyStrict,
                                                    [...suiteStack, nextSuiteFrame],
                                                    boundParam.bindings,
                                                    [...extraTagRefs, ...boundParam.tagRefs],
                                                    visitedFns,
                                                    depth + 1,
                                                    boundParam.parentParamCallbacks,
                                                    boundParam.parentParamRunnerKinds,
                                                );
                                            } else if (boundParam.refName !== undefined) {
                                                const resolvedParamFn = resolveSymbolInSurface(boundParam.surface, boundParam.refName, boundParam.callPos ?? 0);

                                                if (resolvedParamFn !== null && !visitedFns.has(resolvedParamFn.def)) {
                                                    ownCallbackTagRefs.push(...boundParam.tagRefs, ...resolvedParamFn.tagRefs, { sf: resolvedParamFn.surface.sf, lineIdx: resolvedParamFn.def.declLineIdx });
                                                    const nextVisited = new Set(visitedFns);

                                                    nextVisited.add(resolvedParamFn.def);
                                                    const bodyStrict = resolvedParamFn.surface.sourceText[resolvedParamFn.def.bodyStart] === '{';
                                                    const targetBindings = resolvedParamFn.surface === boundParam.surface
                                                        ? boundParam.bindings
                                                        : resolvedParamFn.surface.baseBindings;

                                                    childProduced = expandRegion(
                                                        resolvedParamFn.surface,
                                                        resolvedParamFn.def.bodyStart,
                                                        resolvedParamFn.def.bodyEnd,
                                                        bodyStrict,
                                                        [...suiteStack, nextSuiteFrame],
                                                        targetBindings,
                                                        [...extraTagRefs, ...ownCallbackTagRefs],
                                                        nextVisited,
                                                        depth + 1,
                                                        boundParam.parentParamCallbacks,
                                                        boundParam.parentParamRunnerKinds,
                                                    );
                                                }
                                            }
                                        } else {
                                            const resolvedCb = candidateCallbackRefs
                                                .map((refName) => resolveSymbolInSurface(curSurface, refName, h.callPos))
                                                .find((entry) => entry !== null) ?? null;

                                            if (resolvedCb !== null && !visitedFns.has(resolvedCb.def)) {
                                                ownCallbackTagRefs.push(...resolvedCb.tagRefs, { sf: resolvedCb.surface.sf, lineIdx: resolvedCb.def.declLineIdx });
                                                const nextVisited = new Set(visitedFns);

                                                nextVisited.add(resolvedCb.def);
                                                const bodyStrict = resolvedCb.surface.sourceText[resolvedCb.def.bodyStart] === '{';
                                                const targetBindings = resolvedCb.surface === curSurface ? callBindings : resolvedCb.surface.baseBindings;

                                                childProduced = expandRegion(
                                                    resolvedCb.surface,
                                                    resolvedCb.def.bodyStart,
                                                    resolvedCb.def.bodyEnd,
                                                    bodyStrict,
                                                    [...suiteStack, nextSuiteFrame],
                                                    targetBindings,
                                                    [...extraTagRefs, ...ownCallbackTagRefs],
                                                    nextVisited,
                                                    depth + 1,
                                                );
                                            }
                                        }
                                    }

                                    const hasNonEmptyInline = inlineBody !== null
                                        && curSurface.sourceText.slice(
                                            curSurface.sourceText[inlineBody.bodyStart] === '{' ? inlineBody.bodyStart + 1 : inlineBody.bodyStart,
                                            inlineBody.bodyEnd,
                                        ).trim() !== '';

                                    if (resolvedRunnerKind === 'suite' && !childProduced && ((inlineBody === null && h.args.length > 1) || hasNonEmptyInline)) {
                                        resolvedTestDecls.push({
                                            sf: curSurface.sf,
                                            titleArg: '__lad_opaque_suite_member__',
                                            lineIdx: h.callLineIdx,
                                            enclosingSuites: [...suiteStack, nextSuiteFrame],
                                            bindings: callBindings,
                                            extraTagRefs: [...extraTagRefs, ...ownCallbackTagRefs],
                                        });
                                    }

                                    if (resolvedRunnerKind === 'suite' || childProduced) {
                                        hasExplicitSuites = true;
                                    }

                                    if (resolvedRunnerKind === 'test') {
                                        resolvedTestDecls.push({
                                            sf: curSurface.sf,
                                            titleArg,
                                            lineIdx: h.callLineIdx,
                                            enclosingSuites: suiteStack,
                                            bindings: callBindings,
                                            extraTagRefs: [...extraTagRefs, ...ownCallbackTagRefs],
                                        });
                                    }

                                    continue;
                                }
                            }

                            const boundParam = paramCallbacks.get(h.name);

                            if (boundParam !== undefined) {
                                if (boundParam.inlineBody !== undefined) {
                                    const bodyStrict = boundParam.surface.sourceText[boundParam.inlineBody.bodyStart] === '{';

                                    if (expandRegion(
                                        boundParam.surface,
                                        boundParam.inlineBody.bodyStart,
                                        boundParam.inlineBody.bodyEnd,
                                        bodyStrict,
                                        suiteStack,
                                        boundParam.bindings,
                                        [...extraTagRefs, { sf: curSurface.sf, lineIdx: h.callLineIdx }, ...boundParam.tagRefs],
                                        visitedFns,
                                        depth + 1,
                                        boundParam.parentParamCallbacks,
                                        boundParam.parentParamRunnerKinds,
                                    )) {
                                        producedNested = true;
                                    }
                                } else if (boundParam.refName !== undefined) {
                                    const resolvedParamFn = resolveSymbolInSurface(boundParam.surface, boundParam.refName, boundParam.callPos ?? 0);

                                    if (resolvedParamFn !== null && !visitedFns.has(resolvedParamFn.def)) {
                                        const nextVisited = new Set(visitedFns);

                                        nextVisited.add(resolvedParamFn.def);
                                        const bodyStrict = resolvedParamFn.surface.sourceText[resolvedParamFn.def.bodyStart] === '{';
                                        const targetBindings = resolvedParamFn.surface === boundParam.surface
                                            ? boundParam.bindings
                                            : resolvedParamFn.surface.baseBindings;

                                        if (expandRegion(
                                            resolvedParamFn.surface,
                                            resolvedParamFn.def.bodyStart,
                                            resolvedParamFn.def.bodyEnd,
                                            bodyStrict,
                                            suiteStack,
                                            targetBindings,
                                            [...extraTagRefs, { sf: curSurface.sf, lineIdx: h.callLineIdx }, ...boundParam.tagRefs, ...resolvedParamFn.tagRefs, { sf: resolvedParamFn.surface.sf, lineIdx: resolvedParamFn.def.declLineIdx }],
                                            nextVisited,
                                            depth + 1,
                                            boundParam.parentParamCallbacks,
                                            boundParam.parentParamRunnerKinds,
                                        )) {
                                            producedNested = true;
                                        }
                                    }
                                }

                                continue;
                            }

                            const resolved = resolveSymbolInSurface(curSurface, h.name, h.callPos);

                            if (resolved === null || visitedFns.has(resolved.def)) continue;

                            const nextVisited = new Set(visitedFns);

                            nextVisited.add(resolved.def);
                            const bodyStrict = resolved.surface.sourceText[resolved.def.bodyStart] === '{';
                            const callerBindings = bindingsAtOffset(curSurface, h.callPos, inheritedBindings);
                            const calleeBindings = new Map<string, string[]>(
                                resolved.surface === curSurface ? callerBindings : resolved.surface.baseBindings,
                            );
                            const nextParamCallbacks = new Map<string, BoundParamCallback>();
                            const nextParamRunnerKinds = new Map<string, RunnerKind>();
                            const formalParams = resolved.def.params ?? [];

                            for (let pIdx = 0; pIdx < formalParams.length && pIdx < h.args.length; pIdx += 1) {
                                const paramName = formalParams[pIdx]!;
                                const callArg = h.args[pIdx]!;

                                if (paramName === '') continue;

                                const strVals = evalSimpleStringArg(callArg.text, callerBindings);

                                if (strVals !== undefined && strVals.length > 0) {
                                    calleeBindings.set(paramName, strVals);
                                }

                                const trimmedArg = callArg.text.trim();
                                const argRunnerKind = trimmedArg !== ''
                                    ? resolveRunnerKindInSurface(curSurface, trimmedArg, h.callPos, new Set(), paramRunnerKinds)
                                    : null;

                                if (argRunnerKind !== null) {
                                    nextParamRunnerKinds.set(paramName, argRunnerKind);
                                }

                                if (callArg.inlineBody !== null) {
                                    nextParamCallbacks.set(paramName, {
                                        surface: curSurface,
                                        inlineBody: callArg.inlineBody,
                                        bindings: callerBindings,
                                        tagRefs: extraTagRefs,
                                        parentParamCallbacks: paramCallbacks,
                                        parentParamRunnerKinds: paramRunnerKinds,
                                    });
                                } else if (callArg.callbackRef !== null) {
                                    const inheritedCb = paramCallbacks.get(callArg.callbackRef);

                                    nextParamCallbacks.set(paramName, inheritedCb ?? {
                                        surface: curSurface,
                                        refName: callArg.callbackRef,
                                        callPos: h.callPos,
                                        bindings: callerBindings,
                                        tagRefs: extraTagRefs,
                                        parentParamCallbacks: paramCallbacks,
                                        parentParamRunnerKinds: paramRunnerKinds,
                                    });
                                }
                            }

                            if (expandRegion(
                                resolved.surface,
                                resolved.def.bodyStart,
                                resolved.def.bodyEnd,
                                bodyStrict,
                                suiteStack,
                                calleeBindings,
                                [...extraTagRefs, { sf: curSurface.sf, lineIdx: h.callLineIdx }, ...resolved.tagRefs, { sf: resolved.surface.sf, lineIdx: resolved.def.declLineIdx }],
                                nextVisited,
                                depth + 1,
                                nextParamCallbacks,
                                nextParamRunnerKinds,
                            )) {
                                producedNested = true;
                            }
                        }
                    }

                    return producedNested;
                };

                if (!isPhp) {
                    expandRegion(surface, 0, sourceLen, false, [], baseBindings, [], new Set(), 0);
                }

                // If a `test(...)` block encloses nested subtests (`t.test(...)`), treat the file as having suites.
                if (!hasExplicitSuites && suiteSpans.some((s) => callDecls.some((c) => c.kind === 'test' && s.bodyStart <= c.callPos && c.callPos < s.bodyEnd && c.inlineBody !== s))) {
                    hasExplicitSuites = true;
                }

                suiteSpans.sort((a, b) => a.bodyStart - b.bodyStart || b.bodyEnd - a.bodyEnd);

                const enclosingSuites: EnclosingSuiteScope[][] = [];
                const lineBindings: Map<string, string[]>[] = [];

                for (let idx = 0; idx < sf.lines.length; idx += 1) {
                    const line = sf.lines[idx]!;
                    const firstNonWs = line.search(/\S/);
                    const probeOffset = lineStarts[idx]! + (firstNonWs === -1 ? 0 : firstNonWs);
                    const activeSuites = suiteSpans
                        .filter((span) => span.bodyStart < probeOffset && probeOffset < span.bodyEnd)
                        .map(({ sf: spanSf, titleArg, lineIdx, explicitSuite }) => ({ sf: spanSf, titleArg, lineIdx, explicitSuite }));
                    const merged = new Map<string, string[]>(baseBindings);

                    for (const lb of loopSpans) {
                        if (lb.bodyStart < probeOffset && probeOffset < lb.bodyEnd) {
                            merged.set(lb.name, lb.items);
                        }
                    }

                    enclosingSuites.push(activeSuites);
                    lineBindings.push(merged);
                }

                const namedFnLineRanges = allNamedFnBodies.map((b) => ({
                    startLine: offsetToLine(b.bodyStart),
                    endLine: offsetToLine(b.bodyEnd),
                }));

                return { baseBindings, lineBindings, enclosingSuites, hasExplicitSuites, resolvedTestDecls, coveredJsCallLines, namedFnLineRanges };
            };

            const fileAnalyses = new Map<SourceFileEntry, FileScopeAnalysis>();

            for (const surface of moduleSurfacesByAbs.values()) {
                fileAnalyses.set(surface.sf, analyzeModule(surface));
            }

            // Two test paths can name the same file; the second entry uses the first entry's analysis.
            for (const sf of sourceFiles) {
                if (fileAnalyses.has(sf)) continue;

                const surface = moduleSurfacesByAbs.get(sf.absPath);
                const analysis = surface === undefined ? undefined : fileAnalyses.get(surface.sf);

                if (analysis !== undefined) fileAnalyses.set(sf, analysis);
            }

            const splitTopLevelConcat = (expr: string): string[] | null => {
                const parts: string[] = [];
                let depth = 0;
                let quote: string | null = null;
                let start = 0;

                for (let idx = 0; idx < expr.length; idx += 1) {
                    const ch = expr[idx]!;

                    if (quote !== null) {
                        if (ch === '\\') {
                            idx += 1;
                            continue;
                        }

                        if (ch === quote) quote = null;
                        continue;
                    }

                    if (ch === "'" || ch === '"' || ch === '`') {
                        quote = ch;
                        continue;
                    }

                    if (ch === '(' || ch === '[' || ch === '{') {
                        depth += 1;
                        continue;
                    }

                    if (ch === ')' || ch === ']' || ch === '}') {
                        depth = Math.max(0, depth - 1);
                        continue;
                    }

                    if (depth === 0 && ch === '+') {
                        parts.push(expr.slice(start, idx).trim());
                        start = idx + 1;
                    }
                }

                if (parts.length === 0) return null;
                parts.push(expr.slice(start).trim());

                return parts.every((part) => part !== '') ? parts : null;
            };
            const stripOuterParens = (expr: string): string | null => {
                if (!expr.startsWith('(') || !expr.endsWith(')')) return null;
                let depth = 0;
                let quote: string | null = null;

                for (let idx = 0; idx < expr.length; idx += 1) {
                    const ch = expr[idx]!;

                    if (quote !== null) {
                        if (ch === '\\') {
                            idx += 1;
                            continue;
                        }

                        if (ch === quote) quote = null;
                        continue;
                    }

                    if (ch === "'" || ch === '"' || ch === '`') {
                        quote = ch;
                        continue;
                    }

                    if (ch === '(') depth += 1;
                    else if (ch === ')') {
                        depth -= 1;
                        if (depth === 0 && idx < expr.length - 1) return null;
                    }
                }

                return depth === 0 ? expr.slice(1, -1).trim() : null;
            };
            const evalBindingExpr = (
                rawExpr: string,
                bindings: ReadonlyMap<string, string[]> | undefined,
                depth = 0,
            ): string[] | undefined => {
                if (bindings === undefined || depth > 8) return undefined;

                const expr = rawExpr.trim();

                if (expr === '') return undefined;

                const direct = bindings.get(expr);

                if (direct !== undefined && direct.length > 0) return direct;

                const strLit = /^(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")$/.exec(expr);

                if (strLit !== null) return [strLit[1] ?? strLit[2] ?? ''];

                const unwrapped = stripOuterParens(expr);

                if (unwrapped !== null) return evalBindingExpr(unwrapped, bindings, depth + 1);

                const concatParts = splitTopLevelConcat(expr);

                if (concatParts !== null) {
                    let acc: string[] = [''];

                    for (const part of concatParts) {
                        const vals = evalBindingExpr(part, bindings, depth + 1);

                        if (vals === undefined || vals.length === 0) return undefined;

                        const next: string[] = [];

                        for (const prefix of acc) {
                            for (const val of vals) {
                                next.push(`${prefix}${val}`);
                                if (next.length > 64) return undefined;
                            }
                        }

                        acc = next;
                    }

                    return acc;
                }

                const methodMatch = /^([\s\S]+)\.(toLowerCase|toUpperCase|trim|trimStart|trimEnd)\s*\(\s*\)$/.exec(expr);

                if (methodMatch !== null) {
                    const recv = evalBindingExpr(methodMatch[1]!, bindings, depth + 1);

                    if (recv === undefined) return undefined;

                    const method = methodMatch[2]!;

                    return recv.map((v) => (
                        method === 'toLowerCase' ? v.toLowerCase()
                            : method === 'toUpperCase' ? v.toUpperCase()
                                : method === 'trim' ? v.trim()
                                    : method === 'trimStart' ? v.trimStart()
                                        : v.trimEnd()
                    ));
                }

                const phpFn = /^(strtolower|strtoupper|trim)\s*\(([\s\S]+)\)$/.exec(expr);

                if (phpFn !== null) {
                    const arg = evalBindingExpr(phpFn[2]!, bindings, depth + 1);

                    if (arg === undefined) return undefined;

                    const fn = phpFn[1]!;

                    return arg.map((v) => (
                        fn === 'strtolower' ? v.toLowerCase() : fn === 'strtoupper' ? v.toUpperCase() : v.trim()
                    ));
                }

                return undefined;
            };
            interface DeclMatchResult {
                score: number;
                exact: boolean;
            }
            const ZERO_MATCH: DeclMatchResult = { score: 0, exact: false };
            const betterMatch = (a: DeclMatchResult, b: DeclMatchResult): DeclMatchResult => {
                if (b.score === 0) return a;
                if (a.score === 0) return b;
                if (a.exact !== b.exact) return b.exact ? b : a;

                return b.score > a.score ? b : a;
            };
            const matchPartsPattern = (
                parts: readonly string[],
                holes: readonly string[],
                caseName: string,
                bindings?: ReadonlyMap<string, string[]>,
                allowOpaqueWildcard = false,
            ): DeclMatchResult => {
                let specificityChars = parts.reduce((sum, part) => sum + part.trim().length, 0);
                let resolvedBonus = 0;
                let hasUnresolvedHole = false;

                // Match each interpolated/concatenated segment conservatively; fold known single-assignment
                // string constants, literal loop bindings, and pure string expressions (concat/case/trim)
                // so computed shared-prefix templates discriminate cleanly (AU-12)!
                let pattern = '^';

                for (let i = 0; i < parts.length; i += 1) {
                    pattern += escapeRegExp(parts[i]!);

                    if (i < parts.length - 1) {
                        const expr = (holes[i] ?? '').trim();
                        const known = expr !== '' ? evalBindingExpr(expr, bindings) : undefined;

                        if (known !== undefined && known.length > 0) {
                            pattern += `(?:${known.map(escapeRegExp).join('|')})`;
                            specificityChars += Math.min(...known.map((v) => v.trim().length));
                            resolvedBonus += 20;
                        } else {
                            hasUnresolvedHole = true;
                            const prev = parts[i]!;
                            const next = parts[i + 1]!;
                            const bounded = (prev.endsWith('(') && next.startsWith(')'))
                                || (prev.endsWith('[') && next.startsWith(']'));

                            pattern += bounded ? '[^()\\[\\]\\r\\n]+' : '[^\\r\\n]+';
                        }
                    }
                }

                pattern += '$';

                if (specificityChars < 2) {
                    if (!allowOpaqueWildcard || !hasUnresolvedHole) return ZERO_MATCH;

                    try {
                        return new RegExp(pattern).test(caseName) ? { score: 1, exact: false } : ZERO_MATCH;
                    } catch {
                        return ZERO_MATCH;
                    }
                }

                try {
                    return new RegExp(pattern).test(caseName)
                        ? { score: 100 + specificityChars + resolvedBonus, exact: !hasUnresolvedHole }
                        : ZERO_MATCH;
                } catch {
                    return ZERO_MATCH;
                }
            };
            const splitTemplatePartsAndHoles = (template: string): { parts: string[]; holes: string[] } => {
                const parts: string[] = [];
                const holes: string[] = [];
                const re = /\$\{([^}]+)\}/g;
                let last = 0;
                let match: RegExpExecArray | null;

                while ((match = re.exec(template)) !== null) {
                    parts.push(template.slice(last, match.index));
                    holes.push(match[1]!);
                    last = re.lastIndex;
                }

                parts.push(template.slice(last));

                return { parts, holes };
            };
            const extractConcatPartGroups = (line: string, literals: readonly { value: string; isTemplate: boolean; start: number; end: number }[]): { parts: string[]; holes: string[] }[] => {
                const groups: { parts: string[]; holes: string[] }[] = [];
                let i = 0;

                while (i < literals.length) {
                    if (literals[i]!.isTemplate) {
                        i += 1;
                        continue;
                    }

                    const parts: string[] = [literals[i]!.value];
                    const holes: string[] = [];
                    let hasDynamicHole = false;
                    let j = i;

                    while (j + 1 < literals.length) {
                        const between = line.slice(literals[j]!.end, literals[j + 1]!.start);

                        // Pure string concatenation (`'a' + 'b'` or `'a' . 'b'`) merges adjacent static text.
                        if (/^\s*[+.]\s*$/.test(between)) {
                            parts[parts.length - 1] += literals[j + 1]!.value;
                            j += 1;
                            continue;
                        }

                        // Dynamic concatenation (`'a (' + expr + ')'` or `'a (' . $expr . ')'`) adds one hole.
                        const dynBetween = /^\s*[+.]\s*([^,;{}()]+?)\s*[+.]\s*$/.exec(between);

                        if (dynBetween !== null) {
                            parts.push(literals[j + 1]!.value);
                            holes.push(dynBetween[1]!.trim());
                            hasDynamicHole = true;
                            j += 1;
                            continue;
                        }

                        break;
                    }

                    // Trailing dynamic operand(s) (`'rounds amounts ' + qualifier + currency`).
                    const afterLast = line.slice(literals[j]!.end);
                    const trailingMatch = /^((?:\s*[+.]\s*[A-Za-z_$][A-Za-z0-9_$.[\]]*)+)/.exec(afterLast);

                    if (trailingMatch !== null) {
                        const exprs = trailingMatch[1]!.split(/[+.]/).map((s) => s.trim()).filter((s) => s !== '');

                        for (const expr of exprs) {
                            parts.push('');
                            holes.push(expr);
                            hasDynamicHole = true;
                        }
                    }

                    if (hasDynamicHole) {
                        groups.push({ parts, holes });
                    }

                    i = j + 1;
                }

                return groups;
            };
            const unwrapOuterParens = (raw: string): string => {
                let expr = raw.trim();

                while (expr.startsWith('(') && expr.endsWith(')')) {
                    let depth = 0;
                    let quote: string | null = null;
                    let wrapsWhole = true;

                    for (let i = 0; i < expr.length; i += 1) {
                        const ch = expr[i]!;

                        if (quote !== null) {
                            if (ch === '\\') {
                                i += 1;
                                continue;
                            }

                            if (ch === quote) quote = null;
                            continue;
                        }

                        if (ch === "'" || ch === '"' || ch === '`') {
                            quote = ch;
                            continue;
                        }

                        if (ch === '(') depth += 1;
                        else if (ch === ')') {
                            depth -= 1;
                            if (depth === 0 && i < expr.length - 1) {
                                wrapsWhole = false;
                                break;
                            }
                        }
                    }

                    if (!wrapsWhole || depth !== 0) break;
                    expr = expr.slice(1, -1).trim();
                }

                return expr;
            };
            const splitTopLevelConcatOperands = (expr: string): string[] => {
                const operands: string[] = [];
                let start = 0;
                let depth = 0;
                let quote: string | null = null;

                for (let i = 0; i < expr.length; i += 1) {
                    const ch = expr[i]!;

                    if (quote !== null) {
                        if (ch === '\\') {
                            i += 1;
                            continue;
                        }

                        if (ch === quote) quote = null;
                        continue;
                    }

                    if (ch === "'" || ch === '"' || ch === '`') {
                        quote = ch;
                        continue;
                    }

                    if (ch === '(' || ch === '[' || ch === '{') {
                        depth += 1;
                        continue;
                    }

                    if (ch === ')' || ch === ']' || ch === '}') {
                        depth = Math.max(0, depth - 1);
                        continue;
                    }

                    if (depth === 0 && ch === '+' && expr[i - 1] !== '+' && expr[i + 1] !== '+') {
                        operands.push(expr.slice(start, i).trim());
                        start = i + 1;
                        continue;
                    }

                    if (depth === 0 && ch === '.' && /\s/.test(expr[i - 1] ?? '') && /\s/.test(expr[i + 1] ?? '')) {
                        operands.push(expr.slice(start, i).trim());
                        start = i + 1;
                    }
                }

                operands.push(expr.slice(start).trim());

                return operands.filter((op) => op !== '');
            };
            const parseSingleStringOperand = (operand: string): { kind: 'static'; value: string } | { kind: 'template'; raw: string } | null => {
                const trimmed = unwrapOuterParens(operand);

                if (trimmed.length < 2) return null;

                const first = trimmed[0]!;
                const last = trimmed[trimmed.length - 1]!;

                if ((first !== "'" && first !== '"' && first !== '`') || last !== first) {
                    return null;
                }

                // Ensure the opening quote is not closed prematurely inside `trimmed`.
                for (let i = 1; i < trimmed.length - 1; i += 1) {
                    if (trimmed[i] === '\\') {
                        i += 1;
                        continue;
                    }

                    if (trimmed[i] === first) return null;
                }

                const inner = trimmed.slice(1, -1);

                if (first === '`' && inner.includes('${')) {
                    return { kind: 'template', raw: inner };
                }

                return { kind: 'static', value: inner.replace(/\\(['"`\\])/g, '$1') };
            };
            const splitParameterizedTitlePartsAndHoles = (value: string): { parts: string[]; holes: string[] } | null => {
                const tokenRe = /(%[sdifjoOp#%]|\$(?:[A-Za-z_][A-Za-z0-9_.]*|\d+))/g;
                const parts: string[] = [''];
                const holes: string[] = [];
                let lastIdx = 0;
                let hasPlaceholder = false;

                for (const match of value.matchAll(tokenRe)) {
                    const idx = match.index ?? 0;
                    const token = match[0];

                    parts[parts.length - 1] += value.slice(lastIdx, idx);
                    lastIdx = idx + token.length;

                    if (token === '%%') {
                        parts[parts.length - 1] += '%';
                        continue;
                    }

                    hasPlaceholder = true;
                    holes.push(token);
                    parts.push('');
                }

                if (!hasPlaceholder) return null;

                parts[parts.length - 1] += value.slice(lastIdx);

                return { parts, holes };
            };
            const scoreTitleExpression = (titleArg: string, caseName: string, stripped: string, bindings?: ReadonlyMap<string, string[]>): DeclMatchResult => {
                const expr = unwrapOuterParens(titleArg);

                if (expr === '') return ZERO_MATCH;

                const resolvedTitle = evalBindingExpr(expr, bindings);

                if (resolvedTitle !== undefined && resolvedTitle.length > 0) {
                    if (resolvedTitle.includes(caseName)) return { score: 1000 + caseName.length, exact: true };
                    if (stripped !== '' && resolvedTitle.includes(stripped)) return { score: 500 + stripped.length, exact: true };

                    let bestParam: DeclMatchResult = ZERO_MATCH;

                    for (const val of resolvedTitle) {
                        const paramPattern = splitParameterizedTitlePartsAndHoles(val);

                        if (paramPattern !== null) {
                            bestParam = betterMatch(bestParam, matchPartsPattern(paramPattern.parts, paramPattern.holes, caseName, bindings, true));
                        }
                    }

                    return bestParam;
                }

                const operands = splitTopLevelConcatOperands(expr);
                const parsedOperands = operands.map((op) => ({ op, parsed: parseSingleStringOperand(op) }));
                const hasTopLevelLiteral = parsedOperands.some((entry) => entry.parsed !== null);

                // AU-12: Only inspect top-level string/template literals and top-level concatenations;
                // never harvest nested string arguments inside helper calls such as `withMarker(unit, 'ledger')`.
                // Any opaque call/ternary/identifier expression gets non-exact wildcard score `1` so it
                // competes cleanly with both other opaque siblings and non-exact partial wildcards!
                if (!hasTopLevelLiteral) {
                    return caseName.trim() !== '' ? { score: 1, exact: false } : ZERO_MATCH;
                }

                if (parsedOperands.length === 1 && parsedOperands[0]!.parsed?.kind === 'static') {
                    const value = parsedOperands[0]!.parsed.value;

                    if (value.length < 2) return ZERO_MATCH;
                    if (value === caseName) return { score: 1000 + value.length, exact: true };
                    if (stripped !== '' && value === stripped) return { score: 500 + value.length, exact: true };

                    const paramPattern = splitParameterizedTitlePartsAndHoles(value);

                    if (paramPattern !== null) {
                        return matchPartsPattern(paramPattern.parts, paramPattern.holes, caseName, bindings, true);
                    }

                    return ZERO_MATCH;
                }

                const parts: string[] = [''];
                const holes: string[] = [];

                for (const { op, parsed } of parsedOperands) {
                    if (parsed?.kind === 'static') {
                        parts[parts.length - 1] += parsed.value;
                    } else if (parsed?.kind === 'template') {
                        const tpl = splitTemplatePartsAndHoles(parsed.raw);

                        parts[parts.length - 1] += tpl.parts[0] ?? '';

                        for (let i = 0; i < tpl.holes.length; i += 1) {
                            holes.push(tpl.holes[i]!);
                            parts.push(tpl.parts[i + 1] ?? '');
                        }
                    } else {
                        holes.push(op);
                        parts.push('');
                    }
                }

                if (holes.length === 0) {
                    const combined = parts[0] ?? '';

                    if (combined.length < 2) return ZERO_MATCH;
                    if (combined === caseName) return { score: 1000 + combined.length, exact: true };
                    if (stripped !== '' && combined === stripped) return { score: 500 + combined.length, exact: true };

                    return ZERO_MATCH;
                }

                return matchPartsPattern(parts, holes, caseName, bindings, true);
            };
            // Returns `{ score, exact }` when `lines[idx]` declares/names `caseName` (AU-12):
            // exact matches (static literals, fully folded templates/concats, word-bounded identifiers)
            // outrank untagged wildcards; non-exact wildcard patterns (`exact: false`) CANNOT outrank
            // an untagged opaque/wildcard declaration that also matches `caseName`!
            const lineMatchDetail = (lines: readonly string[], idx: number, caseName: string, bindings?: ReadonlyMap<string, string[]>): DeclMatchResult => {
                const line = lines[idx]!;
                const stripped = stripDatasetSuffix(caseName);
                const extracted = extractTestDeclarationTitleArg(lines, idx);

                if (extracted !== null && extracted.titleArg !== '') {
                    return scoreTitleExpression(extracted.titleArg, caseName, stripped, bindings);
                }

                // Never treat a bare suite header (`describe('Tax', ...)`) as a leaf test declaration.
                if (SUITE_DECL_CALL_RE.test(line)) {
                    return ZERO_MATCH;
                }

                const literals = extractLiterals(line);

                if (literals.length > 0) {
                    let best: DeclMatchResult = ZERO_MATCH;

                    for (const { value, isTemplate } of literals) {
                        if (isTemplate && value.includes('${')) {
                            const { parts, holes } = splitTemplatePartsAndHoles(value);

                            best = betterMatch(best, matchPartsPattern(parts, holes, caseName, bindings));
                            continue;
                        }

                        if (value.length < 2) continue;
                        if (value === caseName) best = betterMatch(best, { score: 1000 + value.length, exact: true });
                        else if (stripped !== '' && value === stripped) best = betterMatch(best, { score: 500 + value.length, exact: true });
                    }

                    for (const { parts, holes } of extractConcatPartGroups(line, literals)) {
                        best = betterMatch(best, matchPartsPattern(parts, holes, caseName, bindings));
                    }

                    return best;
                }

                // Non-quoted source declarations (e.g. PHPUnit `function testRoundsAmounts()`):
                // require full identifier/word boundaries rather than loose substring overlap.
                const candidates = stripped !== '' && stripped !== caseName ? [caseName, stripped] : [caseName];
                let best: DeclMatchResult = ZERO_MATCH;

                for (const candidate of candidates) {
                    if (candidate.length < 4) continue;

                    if (new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(candidate)}(?:[^A-Za-z0-9_-]|$)`).test(line)) {
                        best = betterMatch(best, { score: candidate.length, exact: true });
                    }
                }

                return best;
            };
            const GENERIC_SUITE_NAMES = new Set(['test', 'tests', 'suite', 'suites', 'root', 'default']);
            const isFileLikeSuiteName = (suiteName: string): boolean => /\.(?:[cm]?[jt]sx?|php|py)$/i.test(suiteName);
            const runtimeSuitesOf = (entry: JUnitTestCase): string[] => {
                const rawSuites = (entry.suites ?? [])
                    .map((s) => s.trim())
                    .filter((s) => s !== '' && !isFileLikeSuiteName(s) && !GENERIC_SUITE_NAMES.has(s.toLowerCase()));

                if (rawSuites.length > 0) return rawSuites;

                const cn = entry.classname.trim();

                if (cn !== '' && !isFileLikeSuiteName(cn) && !GENERIC_SUITE_NAMES.has(cn.toLowerCase())) {
                    return [cn];
                }

                return [];
            };
            const anyCaseHasRuntimeSuite = passedCases.some((c) => runtimeSuitesOf(c).length > 0);
            const matchEnclosingSuites = (
                declSuites: readonly EnclosingSuiteScope[],
                entrySuites: readonly string[],
                fileHasExplicitSuites: boolean,
                analysis: FileScopeAnalysis,
            ): { compatible: boolean; suiteScore: number; suiteExact: boolean } => {
                if (declSuites.length === 0) {
                    if (entrySuites.length > 0 && fileHasExplicitSuites) {
                        return { compatible: false, suiteScore: 0, suiteExact: false };
                    }

                    return { compatible: true, suiteScore: 0, suiteExact: true };
                }

                if (entrySuites.length === 0) {
                    if (anyCaseHasRuntimeSuite) {
                        return { compatible: false, suiteScore: 0, suiteExact: false };
                    }

                    return { compatible: true, suiteScore: 0, suiteExact: false };
                }

                let alignedRuntime = entrySuites;

                if (alignedRuntime.length < declSuites.length && alignedRuntime.length === 1) {
                    const splitSegments = alignedRuntime[0]!.split(/\s*(?:>|::|\/|\\)\s*/).filter((s) => s !== '');

                    if (splitSegments.length >= declSuites.length) {
                        alignedRuntime = splitSegments;
                    }
                }

                if (alignedRuntime.length < declSuites.length) {
                    return { compatible: false, suiteScore: 0, suiteExact: false };
                }

                const tailRuntime = alignedRuntime.slice(alignedRuntime.length - declSuites.length);
                let suiteScore = 0;
                let suiteExact = true;

                for (let i = 0; i < declSuites.length; i += 1) {
                    const declSuite = declSuites[i]!;
                    const runtimeName = tailRuntime[i]!;
                    const suiteBindings = declSuite.bindings ?? analysis.lineBindings[declSuite.lineIdx] ?? analysis.baseBindings;
                    const scored = scoreTitleExpression(declSuite.titleArg, runtimeName, stripDatasetSuffix(runtimeName), suiteBindings);

                    if (scored.score === 0) {
                        return { compatible: false, suiteScore: 0, suiteExact: false };
                    }

                    suiteScore += scored.score;
                    if (!scored.exact) suiteExact = false;
                }

                return { compatible: true, suiteScore, suiteExact };
            };
            const allNames = passedCases.map((c) => c.name.trim()).filter((n) => n !== '');
            const lineCommentTaggedAt = (lines: readonly string[], idx: number, name: string, analysis: FileScopeAnalysis): boolean => {
                if (tagRe.test(lines[idx]!)) return true;

                for (let back = idx - 1; back >= Math.max(0, idx - 3); back -= 1) {
                    const prevLine = lines[back]!;
                    const prevBindings = analysis.lineBindings[back] ?? analysis.baseBindings;

                    if (allNames.some((other) => other !== name && lineMatchDetail(lines, back, other, prevBindings).score > 0)) {
                        break;
                    }

                    if (tagRe.test(prevLine)) return true;

                    const trimmed = prevLine.trim();

                    if (trimmed !== '' && !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*') && !trimmed.startsWith('#') && !trimmed.startsWith('@') && !trimmed.startsWith('[')) {
                        break;
                    }
                }

                return false;
            };
            const declIsTaggedFor = (
                sf: SourceFileEntry,
                idx: number,
                name: string,
                analysis: FileScopeAnalysis,
                enclosing: readonly EnclosingSuiteScope[],
                extraTagRefs: readonly TagLineRef[] = [],
            ): boolean => {
                if (lineCommentTaggedAt(sf.lines, idx, name, analysis)) return true;

                // Suite-level tagging (`// [R-17]` on an enclosing `describe`/`suite`/`class`/outer `test` header) tags declarations inside that scope.
                for (const suiteScope of enclosing) {
                    const suiteAnalysis = fileAnalyses.get(suiteScope.sf) ?? analysis;

                    if (lineCommentTaggedAt(suiteScope.sf.lines, suiteScope.lineIdx, name, suiteAnalysis)) {
                        return true;
                    }
                }

                // Named-callback, helper-call, and cross-module tagging (`// [R-17]` on `function taxSuite()`, `registerTax()`, etc.).
                for (const ref of extraTagRefs) {
                    const refAnalysis = fileAnalyses.get(ref.sf) ?? analysis;

                    if (lineCommentTaggedAt(ref.sf.lines, ref.lineIdx, name, refAnalysis)) {
                        return true;
                    }
                }

                return false;
            };
            const matchingSourceFilesFor = (entry: JUnitTestCase): SourceFileEntry[] => {
                // Pest writes file="tests/FooTest.php::<test name>"; only the part before :: names the file.
                const entryFile = normalizeTestFile(entry.file).replace(/::.*$/, '');

                if (entryFile === '' || sourceFiles.length <= 1) return sourceFiles;

                const matched = sourceFiles.filter((sf) => (
                    entryFile === sf.absPath
                    || entryFile === sf.relPath
                    || entryFile.endsWith(`/${sf.relPath}`)
                    || sf.relPath.endsWith(`/${entryFile}`)
                ));
                const combined = new Set<SourceFileEntry>(matched);

                // AU-12: Node's JUnit reporter stamps `file` with the module containing `it(...)`
                // (e.g. `test/suites.mjs` or `helpers/suites.mjs`), NOT the importing file that calls
                // `describe('Tax', opts, tax)`. Include every test file that directly or transitively
                // imports the reported file so cross-module suites and tags are never dropped!
                for (const [targetAbs, importers] of importersByTargetAbs.entries()) {
                    const targetRel = normalizeTestFile(relative(options.root, targetAbs));

                    if (entryFile === targetAbs
                        || entryFile === targetRel
                        || entryFile.endsWith(`/${targetRel}`)
                        || targetRel.endsWith(`/${entryFile}`)) {
                        for (const importer of importers) {
                            combined.add(importer);
                        }
                    }
                }

                return combined.size > 0 ? [...combined] : sourceFiles;
            };
            let sawAmbiguousTagTie = false;
            let matchedTaggedCount = 0;
            const resolveRuntimeLoc = (rawFile: string): SourceFileEntry | undefined => {
                const norm = normalizeTestFile(rawFile);

                if (norm === '') return undefined;

                for (const surface of moduleSurfacesByAbs.values()) {
                    const sf = surface.sf;

                    if (norm === sf.absPath || norm === sf.relPath || norm.endsWith(`/${sf.relPath}`) || sf.relPath.endsWith(`/${norm}`)) {
                        return sf;
                    }
                }

                return undefined;
            };
            const bySourceTag = splitByPredicate((entry) => {
                const name = entry.name.trim();

                if (name === '') return false;

                // AU-12 runtime fast path: when the JUnit report provides exact runtime `file:line`
                // metadata (e.g. via `runner/src/node-junit-reporter.mjs`), attribute directly by
                // runtime line and enclosing runtime suite lines — immune to arbitrary JS indirection!
                if (entry.line !== undefined || (entry.suiteLocs !== undefined && entry.suiteLocs.length > 0)) {
                    const runtimePoints: { sf: SourceFileEntry; lineIdx: number }[] = [];

                    if (entry.line !== undefined) {
                        const leafSf = resolveRuntimeLoc(entry.file);

                        if (leafSf !== undefined && entry.line - 1 >= 0 && entry.line - 1 < leafSf.lines.length) {
                            runtimePoints.push({ sf: leafSf, lineIdx: entry.line - 1 });
                        }
                    }

                    for (const loc of entry.suiteLocs ?? []) {
                        const suiteSf = resolveRuntimeLoc(loc.file);

                        if (suiteSf !== undefined && loc.line - 1 >= 0 && loc.line - 1 < suiteSf.lines.length) {
                            runtimePoints.push({ sf: suiteSf, lineIdx: loc.line - 1 });
                        }
                    }

                    if (runtimePoints.length > 0) {
                        const taggedByRuntime = runtimePoints.some(({ sf, lineIdx }) => {
                            const analysis = fileAnalyses.get(sf);

                            return analysis !== undefined && lineCommentTaggedAt(sf.lines, lineIdx, name, analysis);
                        });

                        if (taggedByRuntime) {
                            matchedTaggedCount += 1;

                            return true;
                        }

                        // AU-12: When the runtime `file:line` sits inside a reusable helper function
                        // or an imported helper module, the requirement tag may live at the caller site
                        // in the importing test file; fall through to static call-graph attribution.
                        const mayInheritCallerTag = runtimePoints.some(({ sf, lineIdx }) => {
                            if (importersByTargetAbs.has(sf.absPath)) return true;

                            const surface = moduleSurfacesByAbs.get(sf.absPath);

                            if (surface === undefined) return false;
                            const pos = surface.lineStarts[lineIdx] ?? 0;

                            return surface.allNamedFnBodies.some((fn) => pos >= fn.bodyStart && pos <= fn.bodyEnd);
                        });

                        if (!mayInheritCallerTag) {
                            return false;
                        }
                    }
                }

                const rawEntrySuites = runtimeSuitesOf(entry);
                const candidateFiles = matchingSourceFilesFor(entry);
                const anyCandidateHasExplicitSuites = candidateFiles.some((sf) => fileAnalyses.get(sf)?.hasExplicitSuites === true);
                // Vitest JUnit emits `<testcase classname="file.test.ts" name="Suite > Sub > test name">`.
                const vitestParts = rawEntrySuites.length === 0 && anyCandidateHasExplicitSuites && name.includes(' > ')
                    ? name.split(/\s+>\s+/).map((s) => s.trim()).filter((s) => s !== '')
                    : [];
                const effectiveName = vitestParts.length >= 2 ? vitestParts[vitestParts.length - 1]! : name;
                const stripped = stripDatasetSuffix(effectiveName);
                const entrySuites = vitestParts.length >= 2 ? vitestParts.slice(0, -1) : rawEntrySuites;
                interface CandidateDeclMatch {
                    sf: SourceFileEntry;
                    analysis: FileScopeAnalysis;
                    idx: number;
                    enclosing: readonly EnclosingSuiteScope[];
                    extraTagRefs: readonly TagLineRef[];
                    detail: DeclMatchResult;
                }
                let bestMatch: DeclMatchResult = ZERO_MATCH;
                let bestMatches: CandidateDeclMatch[] = [];
                const allMatches: CandidateDeclMatch[] = [];
                const recordMatch = (candidate: CandidateDeclMatch): void => {
                    allMatches.push(candidate);

                    if (bestMatch.score === 0
                        || (candidate.detail.exact && !bestMatch.exact)
                        || (candidate.detail.exact === bestMatch.exact && candidate.detail.score > bestMatch.score)) {
                        bestMatch = candidate.detail;
                        bestMatches = [candidate];
                    } else if (candidate.detail.exact === bestMatch.exact && candidate.detail.score === bestMatch.score) {
                        bestMatches.push(candidate);
                    }
                };

                for (const sf of candidateFiles) {
                    const analysis = fileAnalyses.get(sf);

                    // A file without an analysis earns no tag credit.
                    if (analysis === undefined) continue;

                    const lines = sf.lines;

                    // 1. Score exact call-graph + lexical JS/TS test declarations (handling single-line
                    //    concise arrow callbacks, regex literals, options objects, and cross-module named callbacks).
                    for (const decl of analysis.resolvedTestDecls) {
                        const leafDetail = scoreTitleExpression(decl.titleArg, effectiveName, stripped, decl.bindings);

                        if (leafDetail.score === 0) continue;

                        const suiteMatch = matchEnclosingSuites(
                            decl.enclosingSuites,
                            entrySuites,
                            analysis.hasExplicitSuites || anyCandidateHasExplicitSuites,
                            analysis,
                        );

                        if (!suiteMatch.compatible) continue;

                        recordMatch({
                            sf: decl.sf,
                            analysis: fileAnalyses.get(decl.sf) ?? analysis,
                            idx: decl.lineIdx,
                            enclosing: decl.enclosingSuites,
                            extraTagRefs: decl.extraTagRefs,
                            detail: {
                                score: leafDetail.score + suiteMatch.suiteScore,
                                exact: leafDetail.exact && suiteMatch.suiteExact,
                            },
                        });
                    }

                    // 2. Line-based fallback for PHPUnit / non-JS declarations and lines not already
                    //    covered by JS/TS `callDecls` or expanded named callback bodies.
                    const consumedLines = new Set<number>();

                    for (let idx = 0; idx < lines.length; idx += 1) {
                        if (consumedLines.has(idx)) continue;

                        if (analysis.coveredJsCallLines.has(idx)) continue;

                        if (!sf.relPath.endsWith('.php') && analysis.resolvedTestDecls.length > 0
                            && analysis.namedFnLineRanges.some((r) => r.startLine <= idx && idx <= r.endLine)) {
                            continue;
                        }

                        const extracted = extractTestDeclarationTitleArg(lines, idx);

                        if (extracted !== null && extracted.consumedUntilLine > idx) {
                            for (let c = idx + 1; c <= extracted.consumedUntilLine; c += 1) {
                                consumedLines.add(c);
                            }
                        }

                        const bindings = analysis.lineBindings[idx] ?? analysis.baseBindings;
                        const leafDetail = lineMatchDetail(lines, idx, effectiveName, bindings);

                        if (leafDetail.score === 0) continue;

                        const enclosing = analysis.enclosingSuites[idx] ?? [];
                        const suiteMatch = matchEnclosingSuites(
                            enclosing,
                            entrySuites,
                            analysis.hasExplicitSuites || anyCandidateHasExplicitSuites,
                            analysis,
                        );

                        if (!suiteMatch.compatible) continue;

                        recordMatch({
                            sf,
                            analysis,
                            idx,
                            enclosing,
                            extraTagRefs: [],
                            detail: {
                                score: leafDetail.score + suiteMatch.suiteScore,
                                exact: leafDetail.exact && suiteMatch.suiteExact,
                            },
                        });
                    }
                }

                if (bestMatches.length === 0) return false;

                const isMatchTagged = (m: CandidateDeclMatch): boolean => declIsTaggedFor(m.sf, m.idx, name, m.analysis, m.enclosing, m.extraTagRefs);
                const someTagged = bestMatches.some(isMatchTagged);
                const allTagged = bestMatches.every(isMatchTagged);

                if (someTagged && !allTagged) {
                    sawAmbiguousTagTie = true;

                    return false;
                }

                // AU-12: When the winning match is non-exact (contains an unresolved dynamic/wildcard
                // hole in either the leaf title OR an enclosing suite title), it CANNOT outrank an
                // untagged opaque or wildcard neighbor that also matches `entry` in a compatible scope!
                if (allTagged && !bestMatch.exact) {
                    const hasUntaggedWildcardCompetitor = allMatches.some((m) => !isMatchTagged(m));

                    if (hasUntaggedWildcardCompetitor) {
                        sawAmbiguousTagTie = true;

                        return false;
                    }
                }

                if (allTagged) {
                    matchedTaggedCount += 1;
                }

                return allTagged;
            });

            if (bySourceTag !== null) return bySourceTag;

            // AU-12: When every candidate matching a tagged declaration tied at equal specificity
            // with an untagged declaration, NEVER fall through to treating all cases as targets!
            if (sawAmbiguousTagTie) {
                return { targetIds: [], neighborIds: allIds };
            }

            // AU-12: When a multi-case test file contains an explicit scoped requirement tag
            // (a tag appearing after executable/import code, rather than a file-top header comment)
            // yet ZERO cases resolved as tagged, fail closed instead of crediting untagged siblings!
            if (matchedTaggedCount === 0 && passedCases.length > 1) {
                const hasScopedSourceTag = sourceFiles.some((sf) => {
                    let sawCodeLine = false;

                    for (const line of sf.lines) {
                        const trimmed = line.trim();

                        if (tagRe.test(line) && sawCodeLine) {
                            return true;
                        }

                        if (trimmed !== '' && !trimmed.startsWith('//') && !trimmed.startsWith('/*') && !trimmed.startsWith('*') && !trimmed.startsWith('#') && !trimmed.startsWith('<?php')) {
                            sawCodeLine = true;
                        }
                    }

                    return false;
                });

                if (hasScopedSourceTag) {
                    return { targetIds: [], neighborIds: allIds };
                }
            }
        }
    }

    // Tier 5: explicit neighbor/control case naming vs. target case.
    const neighborNameRe = /\b(neighbor|neighbour|control|unrelated|unaffected|healthy|baseline|smoke)\b/i;
    const byNeighborName = splitByPredicate((entry) => !neighborNameRe.test(entry.name));

    if (byNeighborName !== null) return byNeighborName;

    return { targetIds: allIds, neighborIds: [] };
}

/** Validates a finding's proofTest selector syntax before dependency prompts or command execution (AU-31). */
export function validateProofSelector(selector: string | null | undefined, runOneTemplate: string | undefined): string | null {
    const trimmed = (selector ?? '').trim();

    if (trimmed === '') {
        return 'proofTest must name a concrete test selector';
    }

    if (/[\r\n\0]/.test(trimmed)) {
        return 'proofTest must not contain newlines or control characters';
    }

    if (runOneTemplate !== undefined && /--test-name-pattern|--filter\b/.test(runOneTemplate)) {
        try {
            new RegExp(trimmed);
        } catch (error) {
            return `proofTest "${trimmed}" is not a valid regular expression for the configured test adapter: ${(error as Error).message}`;
        }
    }

    return null;
}

/**
 * Reruns tests on the task's start commit with only the task's test files added, where the exact
 * witnessed case(s) that pass on HEAD must fail on an executed assertion on the start commit (AU-12, AU-14).
 * Fails closed when `requirementTests` is absent for any required requirement or fixed finding.
 */
export async function proofChecks(context: VerifyContext, start: string): Promise<{ failures: string[]; proofs: Proof[]; unavailableHold?: string }> {
    const { git, config, task, result, root, log } = context;
    const execCmd = context.runCommand ?? runShell;
    const settings = config.requirementTests;
    const requirements = provesFirst(task) ? (task.covers ?? []) : [];
    const claimedFixed = result.findings.filter((finding) => finding.fixed);

    if (requirements.length === 0 && claimedFixed.length === 0) {
        return { failures: [], proofs: [] };
    }

    // AU-14: Fail closed when required witnesses exist but no requirementTests adapter is configured!
    if (settings === null) {
        const missingParts: string[] = [];

        if (requirements.length > 0) {
            missingParts.push(`covered requirement(s) ${requirements.join(', ')}`);
        }

        if (claimedFixed.length > 0) {
            missingParts.push(`fixed finding(s) ${claimedFixed.map((f) => f.id || '?').join(', ')}`);
        }

        return {
            failures: [`ladstack.json has no requirementTests adapter to verify ${missingParts.join(' and ')}; configure requirementTests with report (and runOne for fixed findings)`],
            proofs: [],
        };
    }

    const failures: string[] = [];

    // Validate required adapters and selectors BEFORE executing anything.
    for (const finding of claimedFixed) {
        const selectorError = validateProofSelector(finding.proofTest, settings.runOne);

        if (selectorError !== null) {
            failures.push(`finding ${finding.id || '?'} is marked fixed, but ${selectorError}`);
        }
    }

    if (claimedFixed.length > 0 && settings.runOne === undefined) {
        failures.push(`ladstack.json has no requirementTests.runOne adapter to run proofTest for fixed finding(s) ${claimedFixed.map((f) => f.id ?? '?').join(', ')}`);
    }

    if (settings.report === undefined) {
        failures.push('ladstack.json requirementTests.report must name a JUnit XML report path so proof runs cannot earn credit from unclear non-zero exits');
    }

    if (failures.length > 0) {
        return { failures, proofs: [] };
    }

    const reportPath = join(root, settings.report!);
    let unconfirmedCleanupCommand: string | null = null;
    const runObserved = async (command: string, execRoot = root): Promise<{ outcome: ShellOutcome; observation: WitnessRunObservation }> => {
        const execReportPath = join(execRoot, settings.report!);

        rmSync(execReportPath, { force: true });

        // Allow 1000ms slack for coarse Linux filesystem mtime ticks (CLOCK_REALTIME_COARSE) after unlinking prior report.
        const startedAtMs = Date.now() - 1000;
        const outcome = await execCmd(command, execRoot, config.caps);

        // AU-62: Short-circuit IMMEDIATELY when descendant cleanup is unconfirmed BEFORE touching
        // `reportPath` so an unreadable/directory report path (e.g. EISDIR) can NEVER throw past
        // the detached-checkout hold!
        if (outcome.cleanupConfirmed === false) {
            unconfirmedCleanupCommand ??= command;

            return {
                outcome,
                observation: {
                    exitCode: outcome.exitCode,
                    reportXml: null,
                    startedAtMs,
                    reportMtimeMs: null,
                    timedOut: outcome.timedOut,
                },
            };
        }

        const exists = existsSync(execReportPath);
        let reportXml: string | null = null;
        let reportDecodeError: string | null = null;

        if (exists) {
            const decoded = decodeXmlBytes(readFileSync(execReportPath));

            if (decoded.ok) {
                // PL-1 R-3: Normalize execRoot prefixes to relative paths so isolated baseline checkouts
                // match candidate JUnit file="..." attributes identically!
                const prefixes = new Set<string>([`${execRoot.replace(/\/+$/, '')}/`]);

                try {
                    prefixes.add(`${realpathSync(execRoot).replace(/\/+$/, '')}/`);
                } catch {
                    // Ignore realpath failure.
                }

                let normalizedXml = decoded.text;

                for (const prefix of prefixes) {
                    if (prefix.length > 1) {
                        normalizedXml = normalizedXml.replaceAll(prefix, '');
                    }
                }

                reportXml = normalizedXml;
            } else {
                reportDecodeError = decoded.reason;
            }
        }

        const reportMtimeMs = exists ? statSync(execReportPath).mtimeMs : null;

        return {
            outcome,
            observation: {
                exitCode: outcome.exitCode,
                reportXml,
                ...(reportDecodeError === null ? {} : { reportDecodeError }),
                startedAtMs,
                reportMtimeMs,
                timedOut: outcome.timedOut,
            },
        };
    };
    const runOne = (finding: TaskResult['findings'][number]): string => (settings.runOne ?? '').replace('{test}', shellQuoted((finding.proofTest ?? '').trim()));

    // Observe candidate (HEAD) runs first and freeze witnessed target + neighbor case identities + test fixture digest (AU-12).
    const testPaths = git.keptPaths(start).filter((path) => settings.paths.some((directory) => matchesPathPattern(directory, path)));
    // AU-12: Scan ALL configured test files under `settings.paths` (including unchanged files committed
    // before `start`) for requirement-tag source proximity so ordinary JUnit titles never misattribute
    // a failing neighbor to a passing tagged target.
    const configuredTestPaths = settings.paths.flatMap((directory) =>
        sourceFiles(join(root, directory)).map((file) => relative(root, file)),
    );
    const witnessSourcePaths = [...new Set([...testPaths, ...configuredTestPaths])];
    const candidateObs = new Map<string, { observation: WitnessRunObservation; targetCaseIds: string[]; neighborCaseIds: string[] }>();

    for (const id of requirements) {
        const command = requirementCommand(settings.run, [id]);

        log(`proof: ${command}`);
        const { outcome, observation } = await runObserved(command);

        if (unconfirmedCleanupCommand !== null) {
            return { failures: [], proofs: [], unavailableHold: `\`${unconfirmedCleanupCommand}\` left unconfirmed descendant processes after termination; workspace held for operator inspection` };
        }

        const parsed = observation.reportDecodeError != null
            ? { valid: false as const, reason: observation.reportDecodeError, cases: [], executed: 0, passed: 0, failed: 0, errors: 0, skipped: 0 }
            : parseJUnitReport(observation.reportXml);

        if (outcome.exitCode !== 0 || !parsed.valid || parsed.executed === 0 || parsed.failed > 0 || parsed.errors > 0) {
            failures.push(
                !parsed.valid
                    ? `requirement ${id} proof on HEAD produced an invalid JUnit report (${parsed.reason})`
                    : parsed.executed === 0
                        ? `requirement ${id} proof on HEAD executed 0 test cases (skipped: ${parsed.skipped}); zero or skipped cases earn zero credit`
                        : `requirement ${id} proof \`${command}\` failed at HEAD (exit ${outcome.exitCode}):\n${tail(outcome.output, 30)}`,
            );
        } else {
            const passedCases = parsed.cases.filter((c) => c.status === 'passed');
            const { targetIds, neighborIds } = partitionCandidateWitnessCases(passedCases, {
                root,
                testPaths: witnessSourcePaths,
                tagTemplate: settings.tag,
                subject: 'requirement',
                id,
            });

            candidateObs.set(`requirement:${id}`, {
                observation,
                targetCaseIds: targetIds,
                neighborCaseIds: neighborIds,
            });
        }
    }

    for (const finding of claimedFixed) {
        const id = finding.id ?? '?';
        const command = runOne(finding);

        log(`proof: ${command}`);
        const { outcome, observation } = await runObserved(command);

        if (unconfirmedCleanupCommand !== null) {
            return { failures: [], proofs: [], unavailableHold: `\`${unconfirmedCleanupCommand}\` left unconfirmed descendant processes after termination; workspace held for operator inspection` };
        }

        const parsed = observation.reportDecodeError != null
            ? { valid: false as const, reason: observation.reportDecodeError, cases: [], executed: 0, passed: 0, failed: 0, errors: 0, skipped: 0 }
            : parseJUnitReport(observation.reportXml);

        if (outcome.exitCode !== 0 || !parsed.valid || parsed.executed === 0 || parsed.failed > 0 || parsed.errors > 0) {
            failures.push(
                !parsed.valid
                    ? `finding ${id} is marked fixed, but \`${command}\` produced an invalid JUnit report (${parsed.reason})`
                    : parsed.executed === 0
                        ? `finding ${id} is marked fixed, but \`${command}\` executed 0 test cases (skipped: ${parsed.skipped}); zero or skipped cases earn zero credit`
                        : `finding ${id} is marked fixed, but \`${command}\` exited ${outcome.exitCode} at your last commit; proofTest must name a test that passes there:\n${tail(outcome.output, 30)}`,
            );
        } else {
            const passedCases = parsed.cases.filter((c) => c.status === 'passed');
            const { targetIds, neighborIds } = partitionCandidateWitnessCases(passedCases, {
                root,
                testPaths: witnessSourcePaths,
                tagTemplate: settings.tag,
                subject: 'finding',
                id,
                selector: finding.proofTest,
            });

            candidateObs.set(`finding:${id}`, {
                observation,
                targetCaseIds: targetIds,
                neighborCaseIds: neighborIds,
            });
        }
    }

    if (failures.length > 0) {
        return { failures, proofs: [] };
    }

    const hashTestPaths = (baseDir = root): string => createHash('sha256')
        .update(testPaths.map((p) => `${p}\0${existsSync(join(baseDir, p)) ? readFileSync(join(baseDir, p), 'utf8') : ''}`).join('\0'))
        .digest('hex');
    const fixturesDigest = hashTestPaths(root);
    const oracleDigest = fixturesDigest;
    const proofs: Proof[] = [];
    const short = start.slice(0, 8);
    const branchBefore = git.currentBranch();

    class UnconfirmedProofCleanupError extends Error {
        readonly command: string;

        constructor(command: string) {
            super(`\`${command}\` left unconfirmed descendant processes after termination`);
            this.name = 'UnconfirmedProofCleanupError';
            this.command = command;
        }
    }

    try {
        // Remove the candidate JUnit report before running baseline proof in isolated checkout.
        rmSync(reportPath, { force: true });
        await git.atCommitWithPaths(start, testPaths, async (isolatedDir = root) => {
            const baselineOracleDigest = hashTestPaths(isolatedDir);

            for (const id of requirements) {
                const command = requirementCommand(settings.run, [id]);
                const frozen = candidateObs.get(`requirement:${id}`)!;

                log(`proof on ${short}: ${command}`);
                const { observation } = await runObserved(command, isolatedDir);

                // AU-62: Stop baseline proof dispatch IMMEDIATELY when cleanup becomes unobservable so
                // no subsequent command runs and no branch switch happens underneath live descendants!
                if (unconfirmedCleanupCommand !== null) {
                    throw new UnconfirmedProofCleanupError(unconfirmedCleanupCommand);
                }

                const evalResult = evaluateProofWitness(
                    {
                        specDigest: start,
                        subject: 'requirement',
                        id,
                        oracleDigest,
                        fixturesDigest,
                        witnessedCaseIds: frozen.targetCaseIds,
                        ...(frozen.targetCaseIds.length === 1 ? { caseId: frozen.targetCaseIds[0] } : {}),
                        ...(frozen.neighborCaseIds.length > 0 ? { neighborCases: frozen.neighborCaseIds } : {}),
                    },
                    { ...observation, oracleDigest: baselineOracleDigest },
                    { ...frozen.observation, oracleDigest },
                    { adapterConfigured: true },
                );

                proofs.push({ subject: 'requirement', id, onStartCommit: evalResult.outcome, ...(evalResult.error === undefined ? {} : { error: evalResult.error }) });
                log(`proof on ${short}: requirement ${id} ${evalResult.outcome}${evalResult.error === undefined ? '' : ` (${evalResult.error.kind}: ${evalResult.error.message})`}`);

                if (!evalResult.credited) {
                    failures.push(
                        evalResult.outcome === 'passed'
                            ? `the tests tagged ${id} pass on the task's start commit (${short}) with your test files added, so they don't show what the task changes; make at least one of them fail there for the reason the task gives, or return needs_input if no test can`
                            : `the tests tagged ${id} did not prove the defect on the task's start commit (${short}): ${evalResult.reason}`,
                    );
                }
            }

            for (const finding of claimedFixed) {
                const id = finding.id ?? '?';
                const command = runOne(finding);
                const frozen = candidateObs.get(`finding:${id}`)!;

                log(`proof on ${short}: ${command}`);
                const { observation } = await runObserved(command, isolatedDir);

                if (unconfirmedCleanupCommand !== null) {
                    throw new UnconfirmedProofCleanupError(unconfirmedCleanupCommand);
                }

                const evalResult = evaluateProofWitness(
                    {
                        specDigest: start,
                        subject: 'finding',
                        id,
                        oracleDigest,
                        fixturesDigest,
                        witnessedCaseIds: frozen.targetCaseIds,
                        ...(frozen.targetCaseIds.length === 1 ? { caseId: frozen.targetCaseIds[0] } : {}),
                        ...(frozen.neighborCaseIds.length > 0 ? { neighborCases: frozen.neighborCaseIds } : {}),
                    },
                    { ...observation, oracleDigest: baselineOracleDigest },
                    { ...frozen.observation, oracleDigest },
                    { adapterConfigured: true, selector: finding.proofTest },
                );

                proofs.push({ subject: 'finding', id, onStartCommit: evalResult.outcome, ...(evalResult.error === undefined ? {} : { error: evalResult.error }) });
                log(`proof on ${short}: finding ${id} ${evalResult.outcome}${evalResult.error === undefined ? '' : ` (${evalResult.error.kind}: ${evalResult.error.message})`}`);

                if (!evalResult.credited) {
                    failures.push(
                        evalResult.outcome === 'passed'
                            ? `finding ${id} is marked fixed, but its test passes on the task's start commit (${short}) with your test files added, so the test doesn't show the defect; make it fail without the fix, or set fixed to false`
                            : `finding ${id} is marked fixed, but its test did not prove the defect on the task's start commit (${short}): ${evalResult.reason}`,
                    );
                }
            }
        }, {
            retainDetachedOnError: (error) => unconfirmedCleanupCommand !== null || error instanceof UnconfirmedProofCleanupError,
        });
    } catch (error) {
        if (error instanceof UnconfirmedProofCleanupError || unconfirmedCleanupCommand !== null) {
            const cmd = error instanceof UnconfirmedProofCleanupError ? error.command : unconfirmedCleanupCommand!;

            return {
                failures: [],
                proofs,
                unavailableHold: `\`${cmd}\` left unconfirmed descendant processes after termination; detached baseline checkout retained at ${short} without switching back to ${branchBefore || 'HEAD'} for operator inspection`,
            };
        }

        const afterBranch = git.currentBranch();
        const afterDirty = git.dirtyPaths();

        if (afterBranch === '' || (branchBefore !== '' && afterBranch !== branchBefore) || afterDirty.length > 0) {
            throw new ProofRestoreError(`the repository failed to restore cleanly after the start-commit check (branch: "${afterBranch}", dirty: ${afterDirty.length}): ${(error as Error).message}`);
        }

        // Caught start-commit checkout/replay exceptions earn ZERO credit (never return empty failures!).
        const message = `start-commit proof replay failed on ${short}: ${(error as Error).message}`;

        log(`proof: failed, ${(error as Error).message}`);

        return { failures: [message], proofs };
    } finally {
        if (unconfirmedCleanupCommand === null) {
            rmSync(reportPath, { force: true });
        }
    }

    if (unconfirmedCleanupCommand !== null) {
        return { failures, proofs, unavailableHold: `\`${unconfirmedCleanupCommand}\` left unconfirmed descendant processes after termination; workspace held for operator inspection` };
    }

    return { failures, proofs };
}

/**
 * The runner's own checks after an agent returns done.
 * R-5 fast-fail ordering: EVERY conclusive structural and cheap check returns immediately
 * (`{ failures, questions: [], approvals: [] }`) BEFORE dependency approval prompts, audit
 * commands, or the expensive repository gate. Required witnesses are checked BEFORE no-change
 * shortcuts, and focused checks run before the full gate.
 */
export async function verifyTask(context: VerifyContext): Promise<Verdict> {
    const { git, config, punchList, task, run, result, log } = context;
    const execCmd = context.runCommand ?? runShell;
    const start = run.startCommit ?? git.head();
    const claimedFixed = result.findings.filter((finding) => finding.fixed);
    const covers = task.covers ?? [];
    const requiresRequirementProof = provesFirst(task) && covers.length > 0;
    const allResultFindings = [
        ...result.findings,
        ...(result.formalFindings ?? []).map((f) => ({ id: f.findingId })),
    ];
    const failures = [
        ...stepProblems(result, playbookStepCount(task.mode)),
        ...openNoteProblems(context.openNotes ?? []),
        ...noteReviewProblems(context.notesToCheck ?? [], result.noteReview ?? []),
        ...(task.mode === 'REMEDIATION' ? findingReviewProblems(context.findingsToReview ?? [], result.findingReview ?? [], result.findings, context.requireQualifiedFindingIds) : []),
        ...(context.reviewedPaths === undefined ? [] : coverageProblems(context.reviewedPaths, result.coverage ?? [])),
        ...(context.briefSubjects === undefined ? [] : briefProblems(context.briefSubjects, result, context.root)),
        ...(context.requirementsToJudge === undefined ? [] : requirementReviewProblems(context.requirementsToJudge, result.requirementReview ?? [], allResultFindings, context.obligationDischarge)),
        ...(context.story === undefined ? [] : walkProblems(context.story, result.walk ?? [], allResultFindings, {
            ...(context.requireWalkStepIds === true ? { requireStepIds: true, root: context.root } : {}),
        })),
        // AU-14: ANY read-only task (not only CLOSING_AUDIT) is forbidden from marking findings fixed.
        ...(task.allowed === 'read-only' && claimedFixed.length > 0
            ? [task.mode === 'CLOSING_AUDIT'
                ? `an audit fixes nothing, but findings marks ${claimedFixed.map((finding) => finding.id || '?').join(', ')} fixed; set fixed to false, and leave the fix to the remediation`
                : `this task is read-only and fixes nothing, but findings marks ${claimedFixed.map((finding) => finding.id || '?').join(', ')} fixed; set fixed to false`]
            : []),
    ];
    const dirty = git.dirtyPaths();

    if (dirty.length > 0) {
        failures.push(`the tree has uncommitted changes (${dirty.slice(0, 12).map((line) => line.slice(3)).join(', ')}); commit your work, or remove what you created`);

        return { failures, questions: [], approvals: [] };
    }

    const commits = git.commitsSince(start);

    if (task.allowed === 'read-only' && commits.length > 0) {
        failures.push(`this task is read-only, but it made ${commits.length} commit(s); undo them with \`git reset --soft ${start}\`, which keeps the changes staged, then put the changes aside with \`git stash push --include-untracked\`, so the tree is clean and the code is as it was`);

        return { failures, questions: [], approvals: [] };
    }

    // A read-only task in a snapshot must not write to the canonical checkout either. The operator's own commits and
    // edits from before the task's first turn are in the baseline, so only what changed after it counts.
    if (task.allowed === 'read-only' && context.readOnlyCanonical !== undefined) {
        const { git: canonical, baseline, branch } = context.readOnlyCanonical;
        const before = new Set(baseline.dirty);
        const added = canonical.dirtyPaths().filter((line) => !before.has(line));

        if (added.length > 0) {
            failures.push(`the checkout ${canonical.rootDir()} has changes made during this read-only task (${added.slice(0, 12).map((line) => line.slice(3)).join(', ')}); remove what you created there`);

            return { failures, questions: [], approvals: [] };
        }

        const canonicalCommits = new Set(canonical.commitsSince(baseline.head).map((commit) => commit.sha));

        if (branch !== null) {
            for (const commit of canonical.commitsSince(start, branch)) canonicalCommits.add(commit.sha);
        }

        if (canonicalCommits.size > 0) {
            failures.push(`this task is read-only, but it made ${canonicalCommits.size} commit(s); undo them with \`git reset --soft ${baseline.head}\` in ${canonical.rootDir()}, which keeps the changes staged, then put the changes aside with \`git stash push --include-untracked\`, so the tree is clean and the code is as it was`);

            return { failures, questions: [], approvals: [] };
        }
    }

    // AU-14 & AU-31: Compute required witnesses, adapter presence, nonblank IDs, and selector validity FIRST for every writable role.
    if (task.allowed !== 'read-only') {
        const blankFixed = claimedFixed.filter((finding) => (finding.id ?? '').trim() === '');

        if (blankFixed.length > 0) {
            failures.push(`each fixed finding must have a nonblank canonical ID (${blankFixed.length} fixed finding${blankFixed.length === 1 ? ' has' : 's have'} an empty ID)`);
        }

        if (claimedFixed.length > 0 || requiresRequirementProof) {
            if (config.requirementTests === null) {
                const missingParts = [
                    ...(requiresRequirementProof ? [`covered requirement(s) ${covers.join(', ')}`] : []),
                    ...(claimedFixed.length > 0 ? [`fixed finding(s) ${claimedFixed.map((f) => f.id || '?').join(', ')}`] : []),
                ];

                failures.push(`ladstack.json has no requirementTests adapter to verify ${missingParts.join(' and ')}; configure requirementTests with report (and runOne for fixed findings)`);
            } else {
                for (const finding of claimedFixed) {
                    const selectorError = validateProofSelector(finding.proofTest, config.requirementTests.runOne);

                    if (selectorError !== null) {
                        failures.push(`finding ${finding.id || '?'} is marked fixed, but ${selectorError}`);
                    }
                }

                if (claimedFixed.length > 0 && config.requirementTests.runOne === undefined) {
                    failures.push(`ladstack.json has no requirementTests.runOne adapter for fixed finding(s) ${claimedFixed.map((f) => f.id || '?').join(', ')}`);
                }

                if (config.requirementTests.report === undefined) {
                    failures.push('ladstack.json requirementTests.report must name a JUnit XML report path for proof checks');
                }
            }
        }
    }

    // AU-14: Compute required witnesses BEFORE any read-only early return.
    if (task.allowed === 'read-only' && requiresRequirementProof) {
        failures.push(`this ${task.mode} task is read-only yet covers ${covers.join(', ')} with proveFirst; a read-only task cannot produce a start-commit red/green proof witness`);
    }

    // A read-only task leaves the code as the last task left it, and the checks passed there.
    if (task.allowed === 'read-only') {
        return { failures, questions: [], approvals: [] };
    }

    if (commits.length === 0 && (result.noChange ?? '').trim() === '') {
        failures.push('there is no new commit; commit your work, or explain in noChange, with the evidence, why the task needed none');

        return { failures, questions: [], approvals: [] };
    }

    if (commits.length === 0 && claimedFixed.length > 0) {
        failures.push(`findings marks ${claimedFixed.map((f) => f.id || '?').join(', ')} fixed, but there is no new commit implementing a fix`);
    }

    if (commits.length === 0 && requiresRequirementProof) {
        failures.push(`this ${task.mode} task covers ${covers.join(', ')} and requires a start-commit red/green proof, so noChange cannot skip required requirement witnesses; commit the fix and its failing-first test, or return needs_input`);
    }

    const head = commits.at(-1)?.sha;

    for (const commit of commits) {
        const problem = commitStyleProblem(commit.subject, commit.body);

        if (problem !== null) {
            failures.push(commit.sha === head
                ? `commit ${commit.sha.slice(0, 8)} "${commit.subject}": ${problem}; amend it`
                : `commit ${commit.sha.slice(0, 8)} "${commit.subject}": ${problem}; it isn't the last commit, so it can't be reworded without a rebase, which LAD runs forbid; if you can't fix it, return blocked`);
        }
    }

    // A closing review, a post-review, and a remediation commit each fix on its own. FEATURE_HARDENING also reports
    // fixed findings, but as part of its own work, so the rule doesn't apply to it.
    const splitProblem = task.mode === 'REVIEW_AND_FIX' || task.mode === 'POST_REVIEW' || task.mode === 'REMEDIATION' ? findingCommitProblem(result.findings, commits, start) : null;

    if (splitProblem !== null) {
        failures.push(splitProblem);
    }

    const changed = git.changedPaths(start);
    const scope = (task.inScope ?? []).filter((entry) =>
        isPathPattern(entry, context.root, changed) || (!/\s/.test(entry) && git.pathExistsAt(start, entry)),
    );
    const outside = scope.length === 0 ? [] : changed.filter((path) => !scope.some((pattern) => matchesPathPattern(pattern, path)));

    if (outside.length > 0) {
        failures.push(`these changed paths are outside inScope (${scope.join(', ')}): ${outside.join(', ')}; revert those changes, or return needs_input to ask for a wider scope`);
    }

    const unfrozen = task.unfreeze ?? [];
    const frozen = [...config.frozen, ...(task.frozen ?? [])];
    const touched = git.changedPaths(start).filter((path) => frozen.some((pattern) => matchesPathPattern(pattern, path)) && !unfrozen.some((pattern) => matchesPathPattern(pattern, path)));

    if (touched.length > 0) {
        failures.push(`these changed paths are frozen: ${touched.join(', ')}; a task doesn't change the checks that measure it. Revert those changes, or return needs_input if the task can't be done without them`);
    }

    let requirementCmd: string | null = null;

    if (covers.length > 0 && config.requirementTests !== null) {
        const untagged = untaggedRequirements(context.root, covers, config.requirementTests);

        if (untagged.length > 0) {
            failures.push(`no test is tagged with ${untagged.join(', ')}; tag the tests that prove each one, as in ->group('${untagged[0]}')`);
        } else {
            requirementCmd = requirementCommand(config.requirementTests.run, covers);
        }
    } else if (covers.length > 0) {
        log('ladstack.json has no requirementTests, so covered requirements were not traced to tests');
    }

    // Fast-fail: return ALL cheap conclusive failures BEFORE dependency approvals, audits, or full gate!
    if (failures.length > 0) {
        return { failures, questions: [], approvals: [], ...(touched.length === 0 ? {} : { frozenTouched: touched }) };
    }

    const dependencies = dependencyReport(git, start, punchList.dependencies ?? []);
    const unapproved = dependencies.unplanned.filter((name) => !run.approvedPackages.includes(name));
    const questions: Question[] = [];

    if (unapproved.length > 0) {
        questions.push({
            question: `The task added packages the punch list didn't plan: ${unapproved.join(', ')}. Its result says: ${result.dependenciesAdded.map((entry) => `${entry.name} (${entry.findings})`).join('; ') || 'nothing about them'}.`,
            options: ['approve', 'tell the agent what to do instead'],
            recommendation: null,
            recommended: null,
        });
    }

    const installTime = dependencies.installTime.filter((name) => !run.approvedPackages.includes(name));

    for (const item of installTime) {
        questions.push({ question: `The task adds code that runs at install time: ${item}.`, options: ['approve', 'tell the agent what to do instead'], recommendation: null, recommended: null });
    }

    if (questions.length > 0) {
        return { failures, questions, approvals: [...unapproved, ...installTime] };
    }

    const audits = [
        ...(dependencies.composerLockChanged && config.audits.composer !== null ? [{ command: config.audits.composer, composer: true }] : []),
        ...(dependencies.npmLockChanged && config.audits.npm !== null ? [{ command: config.audits.npm, composer: false }] : []),
    ];

    for (const audit of audits) {
        log(`audit: ${audit.command}`);
        const outcome = await execCmd(audit.command, context.root, config.caps);

        if (outcome.cleanupConfirmed === false) {
            return {
                failures: [],
                questions: [],
                approvals: [],
                unavailableHold: `\`${audit.command}\` left unconfirmed descendant processes after termination; workspace held for operator inspection`,
            };
        }

        if (audit.composer) {
            const classification = classifyComposerAudit({
                stdout: outcome.stdout,
                stderr: outcome.stderr,
                exitCode: outcome.exitCode,
                truncated: outcome.truncated,
                timedOut: outcome.timedOut,
                signal: outcome.signal,
            });

            if (classification.status === 'blocked') {
                failures.push(`\`${audit.command}\` found critical advisories:\n${classification.critical.join('\n')}`);
            } else if (classification.status === 'unavailable') {
                // AU-30: Typed unavailable-audit hold for verifier retry without spending agent repair rounds!
                return {
                    failures: [],
                    questions: [],
                    approvals: [],
                    unavailableHold: `\`${audit.command}\` audit unavailable (${classification.reason}); run held for verifier retry without spending repair rounds`,
                };
            } else if (classification.status === 'advisory') {
                const summary = [
                    ...classification.advisories.map((a) => `${a.package} [${a.severity}]: ${a.title}`),
                    ...classification.abandoned.map((a) => `abandoned: ${a}`),
                ];

                log(`audit advisory: ${summary.join('; ')}`);
            }
        } else if (outcome.exitCode !== 0 || outcome.truncated || outcome.timedOut) {
            failures.push(`\`${audit.command}\` failed (exit ${outcome.exitCode}):\n${tail(outcome.output, 30)}`);
        }
    }

    if (failures.length > 0) {
        return { failures, questions: [], approvals: [] };
    }

    // AU-31: Run focused checks AND focused red/green proofs BEFORE the expensive full repository gate!
    const allChecks = taskChecks(punchList, task, config);
    const gateSet = new Set(config.gate);
    const focusedChecks = [
        ...allChecks.filter((cmd) => !gateSet.has(cmd)),
        ...(requirementCmd === null ? [] : [requirementCmd]),
    ];
    const fullGateChecks = allChecks.filter((cmd) => gateSet.has(cmd));

    for (const command of focusedChecks) {
        log(`check: ${command}`);
        const outcome = await execCmd(command, context.root, config.caps);
        log(`check: ${command} exited ${outcome.exitCode}`);

        if (outcome.cleanupConfirmed === false) {
            return {
                failures: [],
                questions: [],
                approvals: [],
                unavailableHold: `\`${command}\` left unconfirmed descendant processes after termination; workspace held for operator inspection`,
            };
        }

        if (outcome.exitCode !== 0) {
            failures.push(`\`${command}\` exited ${outcome.exitCode}:\n${tail(outcome.output)}`);
        }
    }

    if (failures.length > 0) {
        return { failures, questions: [], approvals: [] };
    }

    let proofs: Proof[] = [];

    if (requiresRequirementProof || claimedFixed.length > 0) {
        const proof = await proofChecks(context, start);

        if (proof.unavailableHold !== undefined) {
            return { failures: [], questions: [], approvals: [], unavailableHold: proof.unavailableHold };
        }

        proofs = proof.proofs;

        if (proof.failures.length > 0) {
            return { failures: proof.failures, questions, approvals: [], ...(proofs.length === 0 ? {} : { proofs }) };
        }
    }

    for (const command of fullGateChecks) {
        log(`check: ${command}`);
        const outcome = await execCmd(command, context.root, config.caps);
        log(`check: ${command} exited ${outcome.exitCode}`);

        if (outcome.cleanupConfirmed === false) {
            return {
                failures: [],
                questions: [],
                approvals: [],
                unavailableHold: `\`${command}\` left unconfirmed descendant processes after termination; workspace held for operator inspection`,
            };
        }

        if (outcome.exitCode !== 0) {
            failures.push(`\`${command}\` exited ${outcome.exitCode}:\n${tail(outcome.output)}`);
        }
    }

    return { failures, questions, approvals: [], ...(proofs.length === 0 ? {} : { proofs }) };
}
