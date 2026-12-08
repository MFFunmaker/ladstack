import type { EditReceipt } from './edits.ts';
import { digestOfJson } from './kernel.ts';
import type { Digest, Observation, Oid } from './kernel.ts';

export const INITIAL_CANDIDATE_COUNT = 1;
export const MAX_FROZEN_BATCH_CANDIDATES = 3;
export const MAX_LOCATE_WIDENS = 1;
export const MAX_INFRA_RETRIES = 1;
export const REPEAT_ESCALATION_THRESHOLD = 2;

export type MicroStepPhase =
    | 'locate'
    | 'freeze_oracle'
    | 'predict'
    | 'edit'
    | 'fast_check'
    | 'surprise_reconciliation'
    | 'select'
    | 'full_gate_and_route'
    | 'owner_choice'
    | 'escalated'
    | 'hold'
    | 'done';

export interface FrozenOracleCase {
    caseId: string;
    expectedOutcome: 'pass' | 'assertionFailure';
    checkId: string;
    estimatedVerifierSeconds: number;
    /** True when the expected behavior is materially unsettled and requires an owner choice. */
    materiallyUnsettled?: boolean;
}

export interface FrozenOracle {
    oracleDigest: Digest;
    baseOid: Oid;
    cases: readonly FrozenOracleCase[];
    sealedCheckId: string;
    checkRecipesDigest: Digest;
}

export interface CasePrediction {
    caseId: string;
    predictedOutcome: 'pass' | 'assertionFailure';
    rationale: string;
}

export interface SurpriseReconciliationReply {
    causeA: string;
    causeB: string;
    probeId: string;
    predictionA: string;
    predictionB: string;
}

export interface WorkerProvenance {
    producer: string;
    family: string;
    build: string;
    quantization: string | null;
    representation: string;
    evidenceView: string;
}

export interface CandidateRecord {
    ordinal: number;
    tier: 'local' | 'hosted' | 'independent_hosted_family' | 'preauthorized_frontier';
    baseOid: Oid;
    treeOid: Oid;
    changedBytes: number;
    predictions: readonly CasePrediction[];
    worker: WorkerProvenance;
    /** Recorded independent observations for this candidate keyed by caseId. */
    observations: Record<string, Observation>;
    /** Total cost charged to this candidate (edits, checks, and probes). */
    chargedMicroUsd: number;
    /** Explicit no-change proposal if candidate made zero edits. */
    noChangeReason?: string | null;
    /** Whether a verified edit receipt (or explicit no-change) was recorded. */
    hasVerifiedEditOrNoChange: boolean;
}

export interface RankedDisagreementCase {
    caseId: string;
    checkId: string;
    disagreeingPairs: number;
    estimatedVerifierSeconds: number;
    score: number;
}

export interface SelectionResult {
    selected: CandidateRecord | null;
    eliminated: readonly { ordinal: number; reason: string }[];
    rankedCases: readonly RankedDisagreementCase[];
    probesExecuted: readonly string[];
    sealedObservation: Observation | null;
    totalChargedMicroUsd: number;
    reason: string;
}

export type EscalationMode = 'hybrid' | 'pure';
export type EscalationTier = 'local' | 'hosted' | 'independent_hosted_family' | 'preauthorized_frontier' | 'hold';

export interface ReviewerReservation {
    reviewerId: string;
    producer: string;
    family: string;
}

export type VerifiedEditProof =
    | EditReceipt
    | { noChangeReason: string; treeOid: Oid };

function isWorkerIndependentOf(
    worker: { producer: string; family: string },
    other: { producer: string; family: string },
): boolean {
    return worker.producer !== other.producer && worker.family !== other.family;
}

function validateObservationWitness(
    obs: Observation,
    expected: {
        treeOid: Oid;
        oracleDigest: Digest;
        checkId: string;
        caseId?: string;
        expectedRole: Observation['role'];
        seenNonces: Set<string>;
    },
): string | null {
    if (typeof obs.nonce !== 'string' || obs.nonce.trim() === '') {
        return 'observation missing non-blank freshness nonce';
    }
    if (expected.seenNonces.has(obs.nonce)) {
        return `observation nonce "${obs.nonce}" was reused (must be fresh)`;
    }
    if (obs.treeOid !== expected.treeOid) {
        return `observation treeOid ${obs.treeOid} != expected candidate tree ${expected.treeOid}`;
    }
    if (obs.oracleDigest !== expected.oracleDigest) {
        return `observation oracleDigest ${obs.oracleDigest} != frozen oracle ${expected.oracleDigest}`;
    }
    if (obs.checkId !== expected.checkId) {
        return `observation checkId "${obs.checkId}" != expected "${expected.checkId}"`;
    }
    if (obs.role !== expected.expectedRole) {
        return `observation requires role="${expected.expectedRole}" (got "${obs.role}")`;
    }
    if (!Array.isArray(obs.executed) || obs.executed.length === 0) {
        return 'observation contains no executed assertions';
    }
    const positiveExecuted = obs.executed.filter((e) => Number.isFinite(e.executions) && e.executions >= 1);

    if (positiveExecuted.length === 0) {
        return 'observation contains no positive executed assertion counts';
    }
    if (expected.caseId !== undefined) {
        // PL-2 R-5: Require a positive EXECUTED assertion row matching expected.caseId — selectedCases alone is NEVER sufficient!
        const hasExecutedRow = positiveExecuted.some((e) => e.caseId === expected.caseId);

        if (!hasExecutedRow) {
            return `observation has no positive executed assertion row for requested caseId "${expected.caseId}"`;
        }
    }

    expected.seenNonces.add(obs.nonce);

    return null;
}

/**
 * Formats the exact Wave 2 surprise-reconciliation prompt required by Blueprint Section 4 (PL-2 R-5).
 */
export function formatSurprisePrompt(input: {
    prediction: string;
    caseId: string;
    actual: string;
    tree: Oid;
}): string {
    return `You predicted ${input.prediction} for ${input.caseId}. The verifier observed ${input.actual} on ${input.tree}. Return {causeA,causeB,probeId,predictionA,predictionB}. Choose an allowed probe whose two predictions differ.`;
}

/**
 * Validates a surprise reconciliation reply: every field must be non-blank, `probeId` must be
 * in `allowedProbeIds`, and `predictionA` MUST genuinely differ from `predictionB` (PL-2 R-5).
 */
export function validateSurpriseReply(
    reply: Partial<SurpriseReconciliationReply>,
    allowedProbeIds: readonly string[],
): { ok: true; reply: SurpriseReconciliationReply } | { ok: false; reason: string } {
    const fields: (keyof SurpriseReconciliationReply)[] = ['causeA', 'causeB', 'probeId', 'predictionA', 'predictionB'];

    for (const f of fields) {
        if (typeof reply[f] !== 'string' || reply[f]!.trim() === '') {
            return { ok: false, reason: `surprise reconciliation missing non-blank "${f}"` };
        }
    }

    if (!allowedProbeIds.includes(reply.probeId!)) {
        return { ok: false, reason: `probeId "${reply.probeId}" is not in allowed probes (${allowedProbeIds.join(', ')})` };
    }

    if (reply.predictionA!.trim() === reply.predictionB!.trim()) {
        return { ok: false, reason: 'surprise reconciliation requires predictionA and predictionB to differ' };
    }

    return {
        ok: true,
        reply: {
            causeA: reply.causeA!.trim(),
            causeB: reply.causeB!.trim(),
            probeId: reply.probeId!.trim(),
            predictionA: reply.predictionA!.trim(),
            predictionB: reply.predictionB!.trim(),
        },
    };
}

/**
 * Ranks eligible cases by `predicted disagreeing candidate pairs / estimatedVerifierSeconds`
 * descending, with deterministic lexical `caseId` ascending tie-break (PL-2 R-5).
 */
export function rankDisagreementCases(
    candidates: readonly CandidateRecord[],
    cases: readonly FrozenOracleCase[],
): RankedDisagreementCase[] {
    const ranked: RankedDisagreementCase[] = cases.map((c) => {
        let disagreeingPairs = 0;

        for (let i = 0; i < candidates.length; i += 1) {
            for (let j = i + 1; j < candidates.length; j += 1) {
                const pi = candidates[i]!.predictions.find((p) => p.caseId === c.caseId)?.predictedOutcome;
                const pj = candidates[j]!.predictions.find((p) => p.caseId === c.caseId)?.predictedOutcome;

                if (pi !== undefined && pj !== undefined && pi !== pj) {
                    disagreeingPairs += 1;
                }
            }
        }

        const estSec = Math.max(0.001, c.estimatedVerifierSeconds);
        const score = disagreeingPairs / estSec;

        return {
            caseId: c.caseId,
            checkId: c.checkId,
            disagreeingPairs,
            estimatedVerifierSeconds: c.estimatedVerifierSeconds,
            score,
        };
    });

    ranked.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;

        return a.caseId.localeCompare(b.caseId);
    });

    return ranked;
}

/**
 * Runs frozen disagreement selection across a bounded batch (1..3 candidates):
 * 1. Requires a reserved independent reviewer BEFORE spending and checks every candidate worker against it.
 * 2. Enforces batch cap <= 3 candidates and shared frozen baseOid.
 * 3. Ranks cases by disagreeing pairs / verifier-seconds, then stable caseId.
 * 4. Evaluates separating cases against independent frozen truth (`oracle`), validating EVERY witness's
 *    `treeOid`, `oracleDigest`, `checkId`, `caseId`, `role`, `executed`, and fresh `nonce`, charging losers & probes.
 * 5. Breaks ties among surviving green candidates by pre-registered tie-break (`changedBytes asc`, then `ordinal asc`).
 * 6. Grants the winning candidate one fresh sealed observation (`role === 'sealed'`) bound to winner's `treeOid`,
 *    frozen `oracleDigest`, `sealedCheckId`, and fresh `nonce` before acceptance!
 */
export async function selectCandidateByDisagreement(input: {
    oracle: FrozenOracle;
    reservedReviewer: ReviewerReservation;
    candidates: readonly CandidateRecord[];
    runProbe: (candidate: CandidateRecord, caseId: string, checkId: string) => Promise<{ observation: Observation; costMicroUsd: number }>;
    runSealedCheck: (candidate: CandidateRecord, sealedCheckId: string) => Promise<{ observation: Observation; costMicroUsd: number }>;
}): Promise<SelectionResult> {
    if (
        input.reservedReviewer.reviewerId.trim() === ''
        || input.reservedReviewer.producer.trim() === ''
        || input.reservedReviewer.family.trim() === ''
    ) {
        throw new Error('selectCandidateByDisagreement requires a non-blank reserved independent reviewer BEFORE spending');
    }

    if (input.candidates.length === 0) {
        return {
            selected: null,
            eliminated: [],
            rankedCases: [],
            probesExecuted: [],
            sealedObservation: null,
            totalChargedMicroUsd: 0,
            reason: 'no candidates submitted for selection',
        };
    }

    if (input.candidates.length > MAX_FROZEN_BATCH_CANDIDATES) {
        throw new Error(`frozen selection batch cap is ${MAX_FROZEN_BATCH_CANDIDATES} candidates (received ${input.candidates.length})`);
    }

    for (const cand of input.candidates) {
        if (!isWorkerIndependentOf(cand.worker, input.reservedReviewer)) {
            throw new Error(
                `candidate #${cand.ordinal} worker (${cand.worker.producer}/${cand.worker.family}) collides with reserved independent reviewer (${input.reservedReviewer.producer}/${input.reservedReviewer.family})`,
            );
        }
        if (cand.baseOid !== input.oracle.baseOid) {
            throw new Error(`candidate #${cand.ordinal} baseOid ${cand.baseOid} != frozen oracle base ${input.oracle.baseOid}`);
        }
        if (!cand.hasVerifiedEditOrNoChange) {
            throw new Error(`candidate #${cand.ordinal} lacks a verified edit receipt or explicit no-change proposal`);
        }
    }

    const rankedCases = rankDisagreementCases(input.candidates, input.oracle.cases);
    const oracleByCase = new Map(input.oracle.cases.map((c) => [c.caseId, c]));
    const seenNonces = new Set<string>();
    let survivors = [...input.candidates];
    const eliminated: { ordinal: number; reason: string }[] = [];
    const probesExecuted: string[] = [];
    let totalCharged = input.candidates.reduce((sum, c) => sum + c.chargedMicroUsd, 0);

    // Evaluate ranked cases against independent frozen truth, binding every witness to candidate tree & oracle!
    for (const rc of rankedCases) {
        if (survivors.length === 0) break;
        const oracleCase = oracleByCase.get(rc.caseId)!;
        const nextSurvivors: CandidateRecord[] = [];

        for (const cand of survivors) {
            let obs = cand.observations[rc.caseId];

            if (obs === undefined) {
                const probeRes = await input.runProbe(cand, rc.caseId, rc.checkId);

                obs = probeRes.observation;
                cand.observations[rc.caseId] = obs;
                cand.chargedMicroUsd += probeRes.costMicroUsd;
                totalCharged += probeRes.costMicroUsd;
                probesExecuted.push(`${cand.ordinal}:${rc.caseId}`);
            }

            const witnessErr = validateObservationWitness(obs, {
                treeOid: cand.treeOid,
                oracleDigest: input.oracle.oracleDigest,
                checkId: oracleCase.checkId,
                caseId: rc.caseId,
                expectedRole: 'candidate',
                seenNonces,
            });

            if (witnessErr !== null) {
                eliminated.push({
                    ordinal: cand.ordinal,
                    reason: `invalid probe witness on ${rc.caseId}: ${witnessErr}`,
                });
                continue;
            }

            if (obs.outcome === oracleCase.expectedOutcome) {
                nextSurvivors.push(cand);
            } else {
                eliminated.push({
                    ordinal: cand.ordinal,
                    reason: `failed frozen oracle on ${rc.caseId}: expected ${oracleCase.expectedOutcome}, observed ${obs.outcome}`,
                });
            }
        }

        survivors = nextSurvivors;
    }

    if (survivors.length === 0) {
        return {
            selected: null,
            eliminated,
            rankedCases,
            probesExecuted,
            sealedObservation: null,
            totalChargedMicroUsd: totalCharged,
            reason: 'all candidates eliminated by independent frozen oracle',
        };
    }

    // Pre-registered deterministic tie-break: changedBytes ascending, then ordinal ascending.
    survivors.sort((a, b) => {
        if (a.changedBytes !== b.changedBytes) return a.changedBytes - b.changedBytes;

        return a.ordinal - b.ordinal;
    });

    const winner = survivors[0]!;

    // Give the selected winner one fresh sealed observation (`role === 'sealed'`) bound to winner tree & frozen oracle.
    const sealedRes = await input.runSealedCheck(winner, input.oracle.sealedCheckId);

    winner.chargedMicroUsd += sealedRes.costMicroUsd;
    totalCharged += sealedRes.costMicroUsd;
    probesExecuted.push(`${winner.ordinal}:sealed:${input.oracle.sealedCheckId}`);

    const sealedWitnessErr = validateObservationWitness(sealedRes.observation, {
        treeOid: winner.treeOid,
        oracleDigest: input.oracle.oracleDigest,
        checkId: input.oracle.sealedCheckId,
        expectedRole: 'sealed',
        seenNonces,
    });

    if (sealedWitnessErr !== null || sealedRes.observation.outcome !== 'pass') {
        const detail = sealedWitnessErr ?? `outcome=${sealedRes.observation.outcome}`;

        eliminated.push({
            ordinal: winner.ordinal,
            reason: `failed fresh sealed observation (${input.oracle.sealedCheckId}): ${detail}`,
        });

        return {
            selected: null,
            eliminated,
            rankedCases,
            probesExecuted,
            sealedObservation: sealedRes.observation,
            totalChargedMicroUsd: totalCharged,
            reason: `selected candidate #${winner.ordinal} failed sealed holdout witness: ${detail}`,
        };
    }

    return {
        selected: winner,
        eliminated,
        rankedCases,
        probesExecuted,
        sealedObservation: sealedRes.observation,
        totalChargedMicroUsd: totalCharged,
        reason: `selected candidate #${winner.ordinal} (${winner.changedBytes} changed bytes) after frozen disagreement + bound sealed witness`,
    };
}

/**
 * Computes the next escalation tier under `hybrid` or `pure` policy while preserving BOTH:
 * - independence from `reservedReviewer` (never escalating onto the reviewer's producer/family), AND
 * - for `independent_hosted_family`, independence from ALL prior `contributingWorkers` (producer AND family) (PL-2 R-5).
 */
export function nextEscalationTier(input: {
    mode: EscalationMode;
    currentTier: EscalationTier;
    preauthorizedFrontier: boolean;
    reservedReviewer: ReviewerReservation;
    contributingWorkers?: readonly Pick<WorkerProvenance, 'producer' | 'family'>[];
    tierCandidates: Partial<Record<EscalationTier, { producer: string; family: string }>>;
}): { nextTier: EscalationTier; reason: string } {
    const chain: readonly EscalationTier[] = input.mode === 'hybrid'
        ? (input.preauthorizedFrontier
            ? ['local', 'hosted', 'preauthorized_frontier', 'hold']
            : ['local', 'hosted', 'hold'])
        : ['local', 'hosted', 'independent_hosted_family', 'hold'];

    const idx = chain.indexOf(input.currentTier);

    if (idx < 0 || idx === chain.length - 1) {
        return { nextTier: 'hold', reason: 'escalation ladder exhausted; holding for operator decision' };
    }

    const priorWorkers = input.contributingWorkers ?? [];

    for (let nextIdx = idx + 1; nextIdx < chain.length; nextIdx += 1) {
        const candidateTier = chain[nextIdx]!;

        if (candidateTier === 'hold') {
            return { nextTier: 'hold', reason: `no eligible escalation tier remained after ${input.currentTier}; holding` };
        }

        const spec = input.tierCandidates[candidateTier];

        if (spec === undefined) continue;

        // Preserve eligible independent review: builder MUST NOT collide with reserved reviewer producer or family!
        if (!isWorkerIndependentOf(spec, input.reservedReviewer)) {
            continue;
        }

        // For `independent_hosted_family`, builder MUST ALSO be independent of ALL prior contributing workers!
        if (candidateTier === 'independent_hosted_family') {
            const collidesPrior = priorWorkers.some((w) => !isWorkerIndependentOf(spec, w));

            if (collidesPrior) {
                continue;
            }
        }

        return {
            nextTier: candidateTier,
            reason: `escalated from ${input.currentTier} to ${candidateTier} (independent of reserved reviewer ${input.reservedReviewer.reviewerId})`,
        };
    }

    return { nextTier: 'hold', reason: 'all remaining tiers conflicted with reserved reviewer or prior contributing families; holding' };
}

/**
 * Program-held micro-step state machine governing Locate -> Freeze oracle -> Predict -> Edit ->
 * Fast check -> Surprise reconciliation -> Select -> Full gate and route -> Done (PL-2 R-5).
 * Every state transition is strictly evidence-backed and phase-gated.
 */
export class MicroStepController {
    phase: MicroStepPhase = 'locate';
    readonly maxScopeFailures: number;
    readonly maxFormatFailures: number;
    readonly integratedGateCheckId: string;
    readonly reservedReviewer: ReviewerReservation;
    readonly contributingWorkers: WorkerProvenance[] = [];
    private locateWidens = 0;
    private scopeFailures = 0;
    private formatFailures = 0;
    private infraRetries = 0;
    private readonly repeatCounts = new Map<string, number>();
    private readonly predictionsByCase = new Map<string, CasePrediction>();
    private readonly seenNonces = new Set<string>();
    private frozenBatchCount = 0;
    private oracle: FrozenOracle | null = null;
    private awaitingProbe = false;
    private currentCandidateTreeOid: Oid | null = null;
    private lastEditProof: VerifiedEditProof | null = null;
    private selectedCandidate: CandidateRecord | null = null;
    private sealedWitness: Observation | null = null;

    constructor(input: {
        reservedReviewer: ReviewerReservation;
        maxScopeFailures?: number;
        maxFormatFailures?: number;
        integratedGateCheckId?: string;
    }) {
        if (
            input.reservedReviewer.reviewerId.trim() === ''
            || input.reservedReviewer.producer.trim() === ''
            || input.reservedReviewer.family.trim() === ''
        ) {
            throw new Error('MicroStepController requires a reserved independent reviewer BEFORE spending');
        }
        this.reservedReviewer = input.reservedReviewer;
        this.maxScopeFailures = input.maxScopeFailures ?? 2;
        this.maxFormatFailures = input.maxFormatFailures ?? 2;
        this.integratedGateCheckId = (input.integratedGateCheckId ?? 'full-gate').trim() || 'full-gate';
    }

    getPersistedPredictions(): readonly CasePrediction[] {
        return [...this.predictionsByCase.values()];
    }

    getLastEditProof(): VerifiedEditProof | null {
        return this.lastEditProof;
    }

    widenLocate(): { allowed: boolean; reason: string } {
        if (this.phase !== 'locate') {
            return { allowed: false, reason: `cannot widen locate during phase ${this.phase}` };
        }
        if (this.locateWidens >= MAX_LOCATE_WIDENS) {
            return { allowed: false, reason: `locate widen limit (${MAX_LOCATE_WIDENS}) already used` };
        }
        this.locateWidens += 1;

        return { allowed: true, reason: 'widened locate span once' };
    }

    freezeOracle(baseOid: Oid, cases: readonly FrozenOracleCase[], sealedCheckId: string, checkRecipesDigest: Digest): {
        ok: boolean;
        phase: MicroStepPhase;
        oracle: FrozenOracle | null;
        unsettledCases: string[];
    } {
        if (this.phase !== 'locate' && this.phase !== 'owner_choice') {
            return { ok: false, phase: this.phase, oracle: this.oracle, unsettledCases: [] };
        }

        const unsettled = cases.filter((c) => c.materiallyUnsettled === true).map((c) => c.caseId);

        if (unsettled.length > 0) {
            this.phase = 'owner_choice';

            return { ok: false, phase: this.phase, oracle: null, unsettledCases: unsettled };
        }

        const oracle: FrozenOracle = {
            oracleDigest: digestOfJson({ baseOid, cases, sealedCheckId, checkRecipesDigest }),
            baseOid,
            cases: [...cases],
            sealedCheckId,
            checkRecipesDigest,
        };

        this.oracle = oracle;
        this.phase = 'predict';

        return { ok: true, phase: this.phase, oracle, unsettledCases: [] };
    }

    /** Registers a candidate in the frozen batch (starting at 1, hard-capped at 3 across all tier transitions). */
    admitCandidate(worker: WorkerProvenance): { admitted: boolean; ordinal: number; reason: string } {
        if (!isWorkerIndependentOf(worker, this.reservedReviewer)) {
            return {
                admitted: false,
                ordinal: 0,
                reason: `worker (${worker.producer}/${worker.family}) collides with reserved independent reviewer (${this.reservedReviewer.producer}/${this.reservedReviewer.family})`,
            };
        }

        if (this.frozenBatchCount >= MAX_FROZEN_BATCH_CANDIDATES) {
            return {
                admitted: false,
                ordinal: 0,
                reason: `frozen selection batch cap (${MAX_FROZEN_BATCH_CANDIDATES}) reached`,
            };
        }

        this.frozenBatchCount += 1;
        this.contributingWorkers.push(worker);

        return { admitted: true, ordinal: this.frozenBatchCount, reason: `admitted candidate #${this.frozenBatchCount}` };
    }

    /** Persists typed case predictions before edit or observation; validates all caseIds belong to frozen oracle. */
    recordPredictions(predictions: readonly CasePrediction[]): { ok: boolean; reason: string } {
        if (this.oracle === null) {
            return { ok: false, reason: 'cannot record predictions before freezing oracle' };
        }
        if (this.phase !== 'predict' && this.phase !== 'edit') {
            return { ok: false, reason: `cannot record predictions during phase ${this.phase}` };
        }
        if (predictions.length === 0) {
            return { ok: false, reason: 'must persist typed case predictions before edit or observation' };
        }

        const oracleCaseIds = new Set(this.oracle.cases.map((c) => c.caseId));

        for (const p of predictions) {
            if (!oracleCaseIds.has(p.caseId)) {
                return { ok: false, reason: `prediction caseId "${p.caseId}" is not in frozen oracle` };
            }
            if (p.rationale.trim() === '') {
                return { ok: false, reason: `prediction for "${p.caseId}" requires non-blank rationale` };
            }
        }

        this.predictionsByCase.clear();
        for (const p of predictions) {
            this.predictionsByCase.set(p.caseId, p);
        }
        this.phase = 'edit';

        return { ok: true, reason: `persisted ${predictions.length} typed predictions before edit` };
    }

    recordEditFailure(kind: 'scope' | 'format'): { exhausted: boolean; remaining: number } {
        if (kind === 'scope') {
            this.scopeFailures += 1;

            return { exhausted: this.scopeFailures > this.maxScopeFailures, remaining: Math.max(0, this.maxScopeFailures - this.scopeFailures) };
        }

        this.formatFailures += 1;

        return { exhausted: this.formatFailures > this.maxFormatFailures, remaining: Math.max(0, this.maxFormatFailures - this.formatFailures) };
    }

    /**
     * Accepts ONLY a real `EditReceipt` (with non-blank `currentTree` & applied files) or an explicit
     * `{ noChangeReason, treeOid }` proof, and ONLY while in phase `edit` with no pending separating probe!
     */
    recordEditVerified(proof: VerifiedEditProof): { ok: boolean; reason: string } {
        if (this.awaitingProbe) {
            return { ok: false, reason: 'must run separating surprise probe before another edit' };
        }
        if (this.phase !== 'edit') {
            return { ok: false, reason: `cannot record verified edit during phase ${this.phase}` };
        }
        if (this.predictionsByCase.size === 0) {
            return { ok: false, reason: 'must persist typed predictions before edit' };
        }

        if ('noChangeReason' in proof) {
            if (proof.noChangeReason.trim() === '' || proof.treeOid.trim() === '') {
                return { ok: false, reason: 'no-change proof requires non-blank noChangeReason and treeOid' };
            }
            this.currentCandidateTreeOid = proof.treeOid;
            this.lastEditProof = proof;
            this.phase = 'fast_check';

            return { ok: true, reason: 'explicit no-change proposal accepted' };
        }

        if (proof.currentTree.trim() === '' || proof.effectKeyString.trim() === '' || proof.appliedFiles.length === 0) {
            return { ok: false, reason: 'EditReceipt must carry non-blank currentTree, effectKeyString, and >= 1 applied file' };
        }

        this.currentCandidateTreeOid = proof.currentTree;
        this.lastEditProof = proof;
        this.phase = 'fast_check';

        return { ok: true, reason: `verified EditReceipt accepted for tree ${proof.currentTree}` };
    }

    recordInfraRetry(): { allowed: boolean } {
        if (this.infraRetries >= MAX_INFRA_RETRIES) {
            return { allowed: false };
        }
        this.infraRetries += 1;

        return { allowed: true };
    }

    /**
     * Records a bound fast-check `Observation` against BOTH the persisted `CasePrediction` AND the
     * `FrozenOracle` expected outcome:
     * - Advances to `select` ONLY when observation matches BOTH prediction AND frozen oracle truth!
     * - Enters `surprise_reconciliation` when actual differs from persisted prediction.
     * - Returns `retry_edit` when actual matched a predicted failure (still fails frozen oracle!).
     * - Escalates after 2 repeats of the same `(caseId, assertionId, outcome)` without new evidence!
     */
    recordFastCheckOutcome(input: {
        caseId: string;
        assertionId: string;
        observation: Observation;
        hasNewEvidence: boolean;
    }): {
        action: 'continue' | 'retry_edit' | 'surprise' | 'escalate' | 'invalid';
        prompt?: string;
        reason: string;
    } {
        if (this.phase !== 'fast_check' || this.oracle === null || this.currentCandidateTreeOid === null) {
            return { action: 'invalid', reason: `cannot record fast-check outcome during phase ${this.phase}` };
        }

        const oracleCase = this.oracle.cases.find((c) => c.caseId === input.caseId);
        const persistedPrediction = this.predictionsByCase.get(input.caseId);

        if (oracleCase === undefined || persistedPrediction === undefined) {
            return { action: 'invalid', reason: `caseId "${input.caseId}" missing from frozen oracle or persisted predictions` };
        }

        const witnessErr = validateObservationWitness(input.observation, {
            treeOid: this.currentCandidateTreeOid,
            oracleDigest: this.oracle.oracleDigest,
            checkId: oracleCase.checkId,
            caseId: input.caseId,
            expectedRole: 'candidate',
            seenNonces: this.seenNonces,
        });

        if (witnessErr !== null) {
            return { action: 'invalid', reason: `fast-check observation rejected: ${witnessErr}` };
        }

        const predicted = persistedPrediction.predictedOutcome;
        const actual = input.observation.outcome;

        if (actual === predicted && actual === oracleCase.expectedOutcome) {
            this.phase = 'select';

            return { action: 'continue', reason: 'bound observation matched both persisted prediction and frozen oracle' };
        }

        const repeatKey = `${input.caseId}|${input.assertionId}|${actual}`;
        const count = input.hasNewEvidence ? 1 : (this.repeatCounts.get(repeatKey) ?? 0) + 1;

        this.repeatCounts.set(repeatKey, count);

        if (count >= REPEAT_ESCALATION_THRESHOLD) {
            this.phase = 'escalated';

            return {
                action: 'escalate',
                reason: `repeated (${input.caseId}, ${input.assertionId}, ${actual}) ${count} times without new evidence; triggering escalation`,
            };
        }

        if (actual === predicted && actual !== oracleCase.expectedOutcome) {
            this.phase = 'edit';

            return {
                action: 'retry_edit',
                reason: `observation (${actual}) matched predicted outcome but failed frozen oracle expectation (${oracleCase.expectedOutcome}); cannot advance to select`,
            };
        }

        this.phase = 'surprise_reconciliation';
        this.awaitingProbe = true;

        return {
            action: 'surprise',
            prompt: formatSurprisePrompt({
                prediction: predicted,
                caseId: input.caseId,
                actual,
                tree: this.currentCandidateTreeOid,
            }),
            reason: 'observation differed from persisted prediction; surprise reconciliation required before next edit',
        };
    }

    /**
     * Completes surprise reconciliation ONLY after validating a structured `SurpriseReconciliationReply`
     * AND receiving a fresh, bound probe `Observation` matching `reply.probeId` and the current candidate tree!
     */
    completeSeparatingProbe(input: {
        reply: Partial<SurpriseReconciliationReply>;
        allowedProbeIds: readonly string[];
        probeObservation: Observation;
    }): { ok: boolean; reason: string } {
        if (this.phase !== 'surprise_reconciliation' || !this.awaitingProbe || this.oracle === null || this.currentCandidateTreeOid === null) {
            return { ok: false, reason: `cannot complete separating probe during phase ${this.phase}` };
        }

        const validated = validateSurpriseReply(input.reply, input.allowedProbeIds);

        if (!validated.ok) {
            return { ok: false, reason: validated.reason };
        }

        const witnessErr = validateObservationWitness(input.probeObservation, {
            treeOid: this.currentCandidateTreeOid,
            oracleDigest: this.oracle.oracleDigest,
            checkId: validated.reply.probeId,
            expectedRole: 'candidate',
            seenNonces: this.seenNonces,
        });

        if (witnessErr !== null) {
            return { ok: false, reason: `separating probe observation rejected: ${witnessErr}` };
        }

        this.awaitingProbe = false;
        this.phase = 'edit';

        return { ok: true, reason: `separating probe "${validated.reply.probeId}" observed; edit reopened` };
    }

    /**
     * Advances from `select` to `full_gate_and_route` ONLY with a winning candidate and a valid
     * sealed holdout witness bound to that candidate's tree and the frozen oracle!
     */
    recordSelection(selection: SelectionResult): { ok: boolean; phase: MicroStepPhase; reason: string } {
        if (this.phase !== 'select' || this.oracle === null) {
            return { ok: false, phase: this.phase, reason: `cannot record selection during phase ${this.phase}` };
        }

        if (selection.selected === null || selection.sealedObservation === null) {
            this.phase = 'hold';

            return { ok: false, phase: this.phase, reason: `selection produced no passing candidate: ${selection.reason}` };
        }

        const sealed = selection.sealedObservation;
        const sealedErr = validateObservationWitness(sealed, {
            treeOid: selection.selected.treeOid,
            oracleDigest: this.oracle.oracleDigest,
            checkId: this.oracle.sealedCheckId,
            expectedRole: 'sealed',
            seenNonces: this.seenNonces,
        });

        if (sealedErr !== null || sealed.outcome !== 'pass') {
            this.phase = 'hold';

            return {
                ok: false,
                phase: this.phase,
                reason: sealedErr !== null
                    ? `selection sealed witness rejected: ${sealedErr}`
                    : `selection sealed witness outcome was "${sealed.outcome}" (must pass)`,
            };
        }

        this.selectedCandidate = selection.selected;
        this.sealedWitness = sealed;
        this.phase = 'full_gate_and_route';

        return { ok: true, phase: this.phase, reason: `selected candidate #${selection.selected.ordinal}; advancing to full_gate_and_route` };
    }

    /**
     * Finalizes `full_gate_and_route` -> `done` ONLY when:
     * 1. The independent reviewer matches `reservedReviewer` AND is independent of ALL `contributingWorkers`.
     * 2. The independent review passed.
     * 3. The integrated full-gate `Observation` is fresh, passes, and is bound to the selected candidate tree and frozen oracle!
     */
    completeFullGateAndRoute(input: {
        reviewer: ReviewerReservation;
        reviewPassed: boolean;
        integratedGateObservation: Observation;
    }): { ok: boolean; phase: MicroStepPhase; reason: string } {
        if (this.phase !== 'full_gate_and_route' || this.oracle === null || this.selectedCandidate === null || this.sealedWitness === null) {
            return { ok: false, phase: this.phase, reason: `cannot complete full_gate_and_route during phase ${this.phase}` };
        }

        if (
            input.reviewer.reviewerId !== this.reservedReviewer.reviewerId
            || input.reviewer.producer !== this.reservedReviewer.producer
            || input.reviewer.family !== this.reservedReviewer.family
        ) {
            return { ok: false, phase: this.phase, reason: 'independent reviewer does not match reservedReviewer' };
        }

        const collidesBuilder = this.contributingWorkers.some((w) => !isWorkerIndependentOf(w, input.reviewer));

        if (collidesBuilder) {
            return { ok: false, phase: this.phase, reason: 'reviewer is not independent of all contributing builders' };
        }

        if (input.integratedGateObservation.role !== 'integration') {
            return { ok: false, phase: this.phase, reason: `integrated gate observation requires role="integration" (got "${input.integratedGateObservation.role}")` };
        }

        const gateErr = validateObservationWitness(input.integratedGateObservation, {
            treeOid: this.selectedCandidate.treeOid,
            oracleDigest: this.oracle.oracleDigest,
            checkId: this.integratedGateCheckId,
            expectedRole: 'integration',
            seenNonces: this.seenNonces,
        });

        if (gateErr !== null) {
            return { ok: false, phase: this.phase, reason: `integrated gate observation rejected: ${gateErr}` };
        }

        if (!input.reviewPassed || input.integratedGateObservation.outcome !== 'pass') {
            this.phase = 'hold';

            return {
                ok: false,
                phase: this.phase,
                reason: `full gate/review did not pass (reviewPassed=${String(input.reviewPassed)}, gate=${input.integratedGateObservation.outcome})`,
            };
        }

        this.phase = 'done';

        return { ok: true, phase: 'done', reason: `candidate #${this.selectedCandidate.ordinal} passed full gate and independent review` };
    }
}
