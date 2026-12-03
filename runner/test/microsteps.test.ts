import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EditReceipt } from '../src/edits.ts';
import type { Digest, Observation, Oid } from '../src/kernel.ts';
import {
    formatSurprisePrompt,
    MicroStepController,
    nextEscalationTier,
    rankDisagreementCases,
    selectCandidateByDisagreement,
    validateSurpriseReply,
} from '../src/microsteps.ts';
import type { CandidateRecord, FrozenOracle, ReviewerReservation } from '../src/microsteps.ts';

let nonceSeq = 0;

function mkBoundObs(input: {
    checkId: string;
    caseId?: string;
    treeOid: Oid;
    oracleDigest: Digest;
    outcome: Observation['outcome'];
    role?: Observation['role'];
    nonce?: string;
}): Observation {
    nonceSeq += 1;
    const role = input.role ?? 'candidate';
    const caseId = input.caseId ?? input.checkId;

    return {
        key: ['run-ms', 0, 'select', nonceSeq],
        observationId: `obs-${input.checkId}-${role}-${nonceSeq}`,
        nonce: input.nonce ?? `nonce-${input.checkId}-${nonceSeq}`,
        obligationId: 'R-5',
        checkId: input.checkId,
        role,
        subjectKind: 'commit',
        subjectOid: 'a'.repeat(40),
        treeOid: input.treeOid,
        overlayDigest: null,
        oracleDigest: input.oracleDigest,
        fixtureDigest: 'd'.repeat(64),
        registryDigest: 'e'.repeat(64),
        environmentId: 'f'.repeat(64),
        selectedCases: [caseId],
        executed: [{
            caseId,
            assertionId: 'assert-1',
            executions: 1,
            status: input.outcome === 'pass' ? 'pass' : 'assertionFailure',
            expectedDigest: '1'.repeat(64),
            actualRef: null,
            failureSignature: input.outcome === 'pass' ? null : '2'.repeat(64),
        }],
        outcome: input.outcome,
        artifactRef: '3'.repeat(64),
    };
}

const RESERVED_REVIEWER: ReviewerReservation = {
    reviewerId: 'openai-gpt-6.2-astra',
    producer: 'openai',
    family: 'gpt-6',
};

describe('Wave 2 program-held micro-steps, disagreement selection, and escalation (PL-2 R-5)', () => {
    it('ranks separating cases by disagreeing pairs / verifier-seconds, enforces bound tree/oracle/nonce witnesses, rejects mismatched sealed witnesses, and charges all losers [pl-2:R-5]', async () => {
        const baseOid = 'a'.repeat(40);
        const oracle: FrozenOracle = {
            oracleDigest: '9'.repeat(64),
            baseOid,
            sealedCheckId: 'sealed-holdout-boundary',
            checkRecipesDigest: '8'.repeat(64),
            cases: [
                { caseId: 'case-1-basic', expectedOutcome: 'pass', checkId: 'chk-basic', estimatedVerifierSeconds: 1.0 },
                { caseId: 'case-2-zero', expectedOutcome: 'pass', checkId: 'chk-zero', estimatedVerifierSeconds: 1.0 },
                // Boundary-of-three separates candidate #1 (uses `< 3`) vs candidate #2 (uses `<= 3`)!
                { caseId: 'case-3-boundary-three', expectedOutcome: 'pass', checkId: 'chk-boundary-3', estimatedVerifierSeconds: 0.5 },
            ],
        };

        const mkCand1 = (): CandidateRecord => ({
            ordinal: 1,
            tier: 'local',
            baseOid,
            treeOid: '1'.repeat(40),
            changedBytes: 12,
            predictions: [
                { caseId: 'case-1-basic', predictedOutcome: 'pass', rationale: 'basic passes' },
                { caseId: 'case-2-zero', predictedOutcome: 'pass', rationale: 'zero passes' },
                { caseId: 'case-3-boundary-three', predictedOutcome: 'assertionFailure', rationale: 'strict < 3' },
            ],
            worker: { producer: 'google', family: 'gemma-4', build: 'q4', quantization: 'Q4_K_M', representation: 'span', evidenceView: 'slice' },
            observations: {},
            chargedMicroUsd: 100,
            hasVerifiedEditOrNoChange: true,
        });
        const mkCand2 = (): CandidateRecord => ({
            ordinal: 2,
            tier: 'hosted',
            baseOid,
            treeOid: '2'.repeat(40),
            changedBytes: 14,
            predictions: [
                { caseId: 'case-1-basic', predictedOutcome: 'pass', rationale: 'basic passes' },
                { caseId: 'case-2-zero', predictedOutcome: 'pass', rationale: 'zero passes' },
                { caseId: 'case-3-boundary-three', predictedOutcome: 'pass', rationale: 'inclusive <= 3' },
            ],
            worker: { producer: 'alibaba', family: 'qwen-3.8', build: 'fp8', quantization: 'FP8', representation: 'patch', evidenceView: 'slice' },
            observations: {},
            chargedMicroUsd: 200,
            hasVerifiedEditOrNoChange: true,
        });

        const cand1 = mkCand1();
        const cand2 = mkCand2();

        // 1. Disagreement ranking MUST place `case-3-boundary-three` FIRST!
        const ranked = rankDisagreementCases([cand1, cand2], oracle.cases);

        assert.equal(ranked[0]!.caseId, 'case-3-boundary-three');
        assert.equal(ranked[0]!.disagreeingPairs, 1);
        assert.equal(ranked[0]!.score, 2);

        // 2. Selection runs boundary-3 first, validates bound treeOid/oracleDigest/nonce on EVERY observation,
        //    eliminates cand1, passes cand2 through remaining checks + fresh bound sealed witness, and charges all losers!
        const res = await selectCandidateByDisagreement({
            oracle,
            reservedReviewer: RESERVED_REVIEWER,
            candidates: [cand1, cand2],
            runProbe: async (cand, caseId, checkId) => ({
                observation: mkBoundObs({
                    checkId,
                    caseId,
                    treeOid: cand.treeOid,
                    oracleDigest: oracle.oracleDigest,
                    outcome: caseId === 'case-3-boundary-three' && cand.ordinal === 1 ? 'assertionFailure' : 'pass',
                }),
                costMicroUsd: 25,
            }),
            runSealedCheck: async (cand, sealedCheckId) => ({
                observation: mkBoundObs({
                    checkId: sealedCheckId,
                    treeOid: cand.treeOid,
                    oracleDigest: oracle.oracleDigest,
                    outcome: 'pass',
                    role: 'sealed',
                }),
                costMicroUsd: 50,
            }),
        });

        assert.equal(res.selected?.ordinal, 2, 'boundary-of-three must select candidate #2 over candidate #1');
        assert.equal(res.eliminated.length, 1);
        assert.equal(res.eliminated[0]!.ordinal, 1);
        assert.equal(res.sealedObservation?.role, 'sealed');
        assert.equal(res.sealedObservation?.treeOid, cand2.treeOid);
        assert.equal(res.sealedObservation?.oracleDigest, oracle.oracleDigest);
        assert.equal(res.probesExecuted[0], '1:case-3-boundary-three');
        assert.equal(res.totalChargedMicroUsd, 100 + 200 + 4 * 25 + 50);

        // 3. Mismatched sealed witness (wrong treeOid OR wrong oracleDigest) MUST BE REJECTED!
        const wrongTreeRes = await selectCandidateByDisagreement({
            oracle,
            reservedReviewer: RESERVED_REVIEWER,
            candidates: [mkCand2()],
            runProbe: async (cand, caseId, checkId) => ({
                observation: mkBoundObs({ checkId, caseId, treeOid: cand.treeOid, oracleDigest: oracle.oracleDigest, outcome: 'pass' }),
                costMicroUsd: 10,
            }),
            runSealedCheck: async (_cand, sealedCheckId) => ({
                observation: mkBoundObs({
                    checkId: sealedCheckId,
                    treeOid: 'b'.repeat(40), // WRONG tree!
                    oracleDigest: 'c'.repeat(64), // WRONG oracle!
                    outcome: 'pass',
                    role: 'sealed',
                }),
                costMicroUsd: 50,
            }),
        });

        assert.equal(wrongTreeRes.selected, null, 'sealed witness for different tree/oracle must be rejected');
        assert.match(wrongTreeRes.reason, /treeOid|oracleDigest|sealed holdout witness/i);

        // 4. Reused nonce across observations MUST BE REJECTED!
        const reusedNonceRes = await selectCandidateByDisagreement({
            oracle,
            reservedReviewer: RESERVED_REVIEWER,
            candidates: [mkCand2()],
            runProbe: async (cand, caseId, checkId) => ({
                observation: mkBoundObs({
                    checkId,
                    caseId,
                    treeOid: cand.treeOid,
                    oracleDigest: oracle.oracleDigest,
                    outcome: 'pass',
                    nonce: 'duplicate-nonce',
                }),
                costMicroUsd: 10,
            }),
            runSealedCheck: async (cand, sealedCheckId) => ({
                observation: mkBoundObs({
                    checkId: sealedCheckId,
                    treeOid: cand.treeOid,
                    oracleDigest: oracle.oracleDigest,
                    outcome: 'pass',
                    role: 'sealed',
                }),
                costMicroUsd: 50,
            }),
        });

        assert.equal(reusedNonceRes.selected, null, 'reused observation nonce must eliminate candidate');
        assert.ok(reusedNonceRes.eliminated.some((e) => /reused/i.test(e.reason)));

        // 5. Candidate colliding with reserved reviewer is rejected BEFORE spending!
        let probeCalls = 0;

        await assert.rejects(
            () => selectCandidateByDisagreement({
                oracle,
                reservedReviewer: RESERVED_REVIEWER,
                candidates: [{
                    ...mkCand1(),
                    worker: { producer: 'openai', family: 'gpt-6', build: '1', quantization: null, representation: 'patch', evidenceView: 'slice' },
                }],
                runProbe: async () => {
                    probeCalls += 1;
                    throw new Error('must not execute probes');
                },
                runSealedCheck: async () => {
                    throw new Error('must not execute sealed check');
                },
            }),
            /collides with reserved independent reviewer/i,
        );
        assert.equal(probeCalls, 0);

        // 6. Batch cap > 3 rejected!
        await assert.rejects(
            () => selectCandidateByDisagreement({
                oracle,
                reservedReviewer: RESERVED_REVIEWER,
                candidates: [mkCand1(), mkCand2(), { ...mkCand1(), ordinal: 3 }, { ...mkCand2(), ordinal: 4 }],
                runProbe: async () => {
                    throw new Error('must not execute');
                },
                runSealedCheck: async () => {
                    throw new Error('must not execute');
                },
            }),
            /batch cap is 3/i,
        );
    });

    it('enforces evidence-backed phase transitions, frozen-oracle truth, bound probe reconciliation, independent escalation, and full_gate_and_route -> done [pl-2:R-5]', async () => {
        const ctl = new MicroStepController({
            reservedReviewer: RESERVED_REVIEWER,
            maxScopeFailures: 1,
            maxFormatFailures: 1,
        });

        // Locate widen allowed once, rejected on second try.
        assert.equal(ctl.widenLocate().allowed, true);
        assert.equal(ctl.widenLocate().allowed, false);

        // Material unsettled case routes to owner_choice; settled cases freeze oracle -> predict.
        const baseOid = 'a'.repeat(40);
        const unsettled = ctl.freezeOracle(baseOid, [
            { caseId: 'c1', expectedOutcome: 'pass', checkId: 'chk-1', estimatedVerifierSeconds: 1, materiallyUnsettled: true },
        ], 'sealed-1', 'd'.repeat(64));

        assert.equal(unsettled.phase, 'owner_choice');

        const frozen = ctl.freezeOracle(baseOid, [
            { caseId: 'c1', expectedOutcome: 'pass', checkId: 'chk-1', estimatedVerifierSeconds: 1 },
        ], 'sealed-1', 'd'.repeat(64));

        assert.equal(frozen.ok, true);
        assert.equal(ctl.phase, 'predict');
        const oracle = frozen.oracle!;

        // Candidate colliding with reserved reviewer producer/family is rejected BEFORE spending!
        assert.equal(
            ctl.admitCandidate({
                producer: 'openai', family: 'gpt-6', build: '1', quantization: null, representation: 'patch', evidenceView: 'slice',
            }).admitted,
            false,
        );
        const admitted = ctl.admitCandidate({
            producer: 'google', family: 'gemma-4', build: 'q4', quantization: 'Q4_K_M', representation: 'span', evidenceView: 'slice',
        });

        assert.equal(admitted.admitted, true);

        // Cannot record verified edit before persisting predictions!
        const receipt1: EditReceipt = {
            effectKey: [['run-ms', 0, 'edit', 1], 1, 1, 1],
            effectKeyString: 'run-ms:0:edit:1|1|1|1',
            bodyDigest: 'f'.repeat(64),
            previousTree: baseOid,
            currentTree: 'b'.repeat(40),
            epoch: 1,
            appliedFiles: [{ path: 'src/a.ts', previousBlobSha: '1'.repeat(40), newBlobSha: '2'.repeat(40), newBytes: 10 }],
            replayed: false,
            recordedAt: '2026-11-29T00:00:00Z',
        };

        assert.equal(ctl.recordEditVerified(receipt1).ok, false);

        // Persist predictions -> edit.
        assert.equal(ctl.recordPredictions([
            { caseId: 'c1', predictedOutcome: 'assertionFailure', rationale: 'initial hypothesis expects failure' },
        ]).ok, true);
        assert.equal(ctl.phase, 'edit');

        // Scope & format failures consume distinct allowances.
        assert.equal(ctl.recordEditFailure('scope').exhausted, false);
        assert.equal(ctl.recordEditFailure('format').exhausted, false);
        assert.equal(ctl.recordEditFailure('scope').exhausted, true);

        // Matching a predicted failure that STILL FAILS the frozen oracle MUST NOT advance to `select`!
        assert.equal(ctl.recordEditVerified(receipt1).ok, true);
        assert.equal(ctl.phase, 'fast_check');
        const predictedFail = ctl.recordFastCheckOutcome({
            caseId: 'c1',
            assertionId: 'a1',
            observation: mkBoundObs({
                checkId: 'chk-1',
                caseId: 'c1',
                treeOid: receipt1.currentTree,
                oracleDigest: oracle.oracleDigest,
                outcome: 'assertionFailure',
            }),
            hasNewEvidence: false,
        });

        assert.equal(predictedFail.action, 'retry_edit', 'matching a predicted failure must NOT advance to select');
        assert.equal(ctl.phase, 'edit');

        // Update prediction to `pass` and verify surprise reconciliation + bound separating probe!
        assert.equal(ctl.recordPredictions([
            { caseId: 'c1', predictedOutcome: 'pass', rationale: 'patched boundary condition' },
        ]).ok, true);
        const receipt2: EditReceipt = { ...receipt1, effectKeyString: 'run-ms:0:edit:2|1|1|2', currentTree: 'c'.repeat(40) };

        assert.equal(ctl.recordEditVerified(receipt2).ok, true);
        const s1 = ctl.recordFastCheckOutcome({
            caseId: 'c1',
            assertionId: 'a2',
            observation: mkBoundObs({
                checkId: 'chk-1',
                caseId: 'c1',
                treeOid: receipt2.currentTree,
                oracleDigest: oracle.oracleDigest,
                outcome: 'assertionFailure',
            }),
            hasNewEvidence: false,
        });

        assert.equal(s1.action, 'surprise');
        assert.equal(
            s1.prompt,
            formatSurprisePrompt({ prediction: 'pass', caseId: 'c1', actual: 'assertionFailure', tree: receipt2.currentTree }),
        );
        assert.equal(ctl.recordEditVerified(receipt2).ok, false, 'cannot edit again before running separating probe');

        // Invalid surprise reply (identical predictions) MUST NOT reopen edit!
        assert.equal(
            ctl.completeSeparatingProbe({
                reply: { causeA: 'A', causeB: 'B', probeId: 'p1', predictionA: 'same', predictionB: 'same' },
                allowedProbeIds: ['p1'],
                probeObservation: mkBoundObs({ checkId: 'p1', treeOid: receipt2.currentTree, oracleDigest: oracle.oracleDigest, outcome: 'pass' }),
            }).ok,
            false,
        );
        assert.equal(ctl.phase, 'surprise_reconciliation');

        // Probe observation for wrong tree MUST NOT reopen edit!
        assert.equal(
            ctl.completeSeparatingProbe({
                reply: { causeA: 'off-by-one', causeB: 'stale-cache', probeId: 'p1', predictionA: 'pass', predictionB: 'fail' },
                allowedProbeIds: ['p1'],
                probeObservation: mkBoundObs({ checkId: 'p1', treeOid: 'e'.repeat(40), oracleDigest: oracle.oracleDigest, outcome: 'pass' }),
            }).ok,
            false,
        );
        assert.equal(ctl.phase, 'surprise_reconciliation');

        // Valid reply + bound probe observation reopens `edit`!
        assert.equal(
            ctl.completeSeparatingProbe({
                reply: { causeA: 'off-by-one', causeB: 'stale-cache', probeId: 'p1', predictionA: 'pass', predictionB: 'fail' },
                allowedProbeIds: ['p1'],
                probeObservation: mkBoundObs({ checkId: 'p1', treeOid: receipt2.currentTree, oracleDigest: oracle.oracleDigest, outcome: 'pass' }),
            }).ok,
            true,
        );
        assert.equal(ctl.phase, 'edit');

        // Apply final edit, pass fast_check (matching BOTH prediction & frozen oracle) -> select -> full_gate_and_route -> done!
        const receipt3: EditReceipt = { ...receipt1, effectKeyString: 'run-ms:0:edit:3|1|1|3', currentTree: 'd'.repeat(40) };

        assert.equal(ctl.recordEditVerified(receipt3).ok, true);
        const passedFast = ctl.recordFastCheckOutcome({
            caseId: 'c1',
            assertionId: 'a2',
            observation: mkBoundObs({
                checkId: 'chk-1',
                caseId: 'c1',
                treeOid: receipt3.currentTree,
                oracleDigest: oracle.oracleDigest,
                outcome: 'pass',
            }),
            hasNewEvidence: true,
        });

        assert.equal(passedFast.action, 'continue');
        assert.equal(ctl.phase, 'select');

        const winnerCand: CandidateRecord = {
            ordinal: 1,
            tier: 'local',
            baseOid,
            treeOid: receipt3.currentTree,
            changedBytes: 10,
            predictions: [{ caseId: 'c1', predictedOutcome: 'pass', rationale: 'fixed' }],
            worker: { producer: 'google', family: 'gemma-4', build: 'q4', quantization: 'Q4_K_M', representation: 'span', evidenceView: 'slice' },
            observations: {},
            chargedMicroUsd: 50,
            hasVerifiedEditOrNoChange: true,
        };
        const selection = await selectCandidateByDisagreement({
            oracle,
            reservedReviewer: RESERVED_REVIEWER,
            candidates: [winnerCand],
            runProbe: async (cand, caseId, checkId) => ({
                observation: mkBoundObs({ checkId, caseId, treeOid: cand.treeOid, oracleDigest: oracle.oracleDigest, outcome: 'pass' }),
                costMicroUsd: 10,
            }),
            runSealedCheck: async (cand, sealedCheckId) => ({
                observation: mkBoundObs({ checkId: sealedCheckId, treeOid: cand.treeOid, oracleDigest: oracle.oracleDigest, outcome: 'pass', role: 'sealed' }),
                costMicroUsd: 20,
            }),
        });

        const selStep = ctl.recordSelection(selection);

        assert.equal(selStep.ok, true);
        assert.equal(ctl.phase, 'full_gate_and_route');

        // Completing full_gate_and_route requires matching reservedReviewer + bound integrated gate!
        const wrongReviewer = ctl.completeFullGateAndRoute({
            reviewer: { reviewerId: 'other', producer: 'google', family: 'gemma-4' },
            reviewPassed: true,
            integratedGateObservation: mkBoundObs({ checkId: 'full-gate', treeOid: winnerCand.treeOid, oracleDigest: oracle.oracleDigest, outcome: 'pass', role: 'integration' }),
        });

        assert.equal(wrongReviewer.ok, false);
        assert.equal(ctl.phase, 'full_gate_and_route');

        const doneStep = ctl.completeFullGateAndRoute({
            reviewer: RESERVED_REVIEWER,
            reviewPassed: true,
            integratedGateObservation: mkBoundObs({ checkId: 'full-gate', treeOid: winnerCand.treeOid, oracleDigest: oracle.oracleDigest, outcome: 'pass', role: 'integration' }),
        });

        assert.equal(doneStep.ok, true);
        assert.equal(ctl.phase, 'done');

        // Also test 2-repeat escalation on a fresh controller.
        const ctlEsc = new MicroStepController({ reservedReviewer: RESERVED_REVIEWER });
        const fEsc = ctlEsc.freezeOracle(baseOid, [{ caseId: 'c1', expectedOutcome: 'pass', checkId: 'chk-1', estimatedVerifierSeconds: 1 }], 's1', 'd'.repeat(64));

        ctlEsc.recordPredictions([{ caseId: 'c1', predictedOutcome: 'pass', rationale: 'try' }]);
        ctlEsc.recordEditVerified(receipt1);
        const r1 = ctlEsc.recordFastCheckOutcome({
            caseId: 'c1',
            assertionId: 'same-assert',
            observation: mkBoundObs({ checkId: 'chk-1', caseId: 'c1', treeOid: receipt1.currentTree, oracleDigest: fEsc.oracle!.oracleDigest, outcome: 'assertionFailure' }),
            hasNewEvidence: false,
        });

        assert.equal(r1.action, 'surprise');
        ctlEsc.completeSeparatingProbe({
            reply: { causeA: 'a', causeB: 'b', probeId: 'p1', predictionA: '1', predictionB: '2' },
            allowedProbeIds: ['p1'],
            probeObservation: mkBoundObs({ checkId: 'p1', treeOid: receipt1.currentTree, oracleDigest: fEsc.oracle!.oracleDigest, outcome: 'pass' }),
        });
        ctlEsc.recordEditVerified(receipt1);
        const r2 = ctlEsc.recordFastCheckOutcome({
            caseId: 'c1',
            assertionId: 'same-assert',
            observation: mkBoundObs({ checkId: 'chk-1', caseId: 'c1', treeOid: receipt1.currentTree, oracleDigest: fEsc.oracle!.oracleDigest, outcome: 'assertionFailure' }),
            hasNewEvidence: false,
        });

        assert.equal(r2.action, 'escalate');
        assert.equal(ctlEsc.phase, 'escalated');

        // validateSurpriseReply checks
        assert.equal(
            validateSurpriseReply({ causeA: 'A', causeB: 'B', probeId: 'p1', predictionA: 'x', predictionB: 'y' }, ['p1']).ok,
            true,
        );

        // `independent_hosted_family` MUST reject colliding with BOTH reservedReviewer AND prior contributingWorkers!
        const blockedByPriorWorker = nextEscalationTier({
            mode: 'pure',
            currentTier: 'hosted',
            preauthorizedFrontier: true,
            reservedReviewer: { reviewerId: 'r1', producer: 'anthropic', family: 'opus' },
            contributingWorkers: [{ producer: 'alibaba', family: 'qwen' }],
            tierCandidates: {
                independent_hosted_family: { producer: 'alibaba', family: 'qwen' },
            },
        });

        assert.equal(blockedByPriorWorker.nextTier, 'hold', 'independent_hosted_family must reject prior contributing worker family');

        const pureOk = nextEscalationTier({
            mode: 'pure',
            currentTier: 'hosted',
            preauthorizedFrontier: true,
            reservedReviewer: { reviewerId: 'qwen-reviewer', producer: 'alibaba', family: 'qwen' },
            contributingWorkers: [{ producer: 'google', family: 'gemma-4' }],
            tierCandidates: {
                independent_hosted_family: { producer: 'moonshot', family: 'kimi' },
            },
        });

        assert.equal(pureOk.nextTier, 'independent_hosted_family');

        const hybridBlockedByReviewer = nextEscalationTier({
            mode: 'hybrid',
            currentTier: 'hosted',
            preauthorizedFrontier: true,
            reservedReviewer: { reviewerId: 'anthropic-opus-5.5', producer: 'anthropic', family: 'opus' },
            tierCandidates: {
                preauthorized_frontier: { producer: 'anthropic', family: 'opus' },
            },
        });

        assert.equal(hybridBlockedByReviewer.nextTier, 'hold');
    });
});
