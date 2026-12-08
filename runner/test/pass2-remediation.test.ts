import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { requirementReviewProblems, requirementsToJudge } from '../src/audit.ts';
import { applyOptionalTranslation, computeTranslationCatalogDigest, computeVocabularyDigest, evaluatePairedTranslationTrial, renderOperatorCard, validateFormalFinding } from '../src/cards.ts';
import type { CardVocabulary, FormalFindingEnvelope, PairedTranslationRecord, VettedTranslationCatalog } from '../src/cards.ts';
import { planRun, turnProblems } from '../src/commands.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { loadRepositoryConfig, loadRepositoryQualifications } from '../src/config.ts';
import {
    createDefaultCancellationAdapter,
    createDefaultEndpointScopeFactory,
    EndpointBudgetLedger,
    executeBoundedLiteralSearch,
    measureOutstandingDbPeakBytes,
    modeToEndpointPhase,
    probeLocalWorkstationSnapshot,
    runEndpointTurn,
} from '../src/drivers/endpoint.ts';
import type { Driver, TurnRequest } from '../src/drivers/driver.ts';
import { gitBlobSha, PrivateEditExecutor } from '../src/edits.ts';
import type { RegisteredTicket } from '../src/edits.ts';
import { bwrapReadOnlyWorks } from '../src/exec.ts';
import { taskRunFindings } from '../src/findings.ts';
import { Git } from '../src/git.ts';
import { compileObligations, sha256Hex } from '../src/kernel.ts';
import type { Observation } from '../src/kernel.ts';
import { MicroStepController, selectCandidateByDisagreement } from '../src/microsteps.ts';
import type { CandidateRecord, FrozenOracle } from '../src/microsteps.ts';
import { noteCommand } from '../src/notes.ts';
import { computeRestrictedGitTreeDigest, nominateCausalHypothesis, runFourCellIntervention } from '../src/origins.ts';
import { findProfile, resolveEndpointProfile } from '../src/profiles.ts';
import type { OpenWeightsConfig, QualificationRecord } from '../src/profiles.ts';
import { taskPrompt } from '../src/prompt.ts';
import { validatePunchListText } from '../src/punch-list.ts';
import type { PunchList } from '../src/punch-list.ts';
import { phaseContractForTask, phaseWire } from '../src/result.ts';
import { defaultRiskBar } from '../src/risk.ts';
import { checkTimeMoneyInvariants, computeCatalogDigest, fuzzTimeMoneyDomain, resolveLocalCivilTimeUtcMs } from '../src/rules.ts';
import type { ValueCatalog } from '../src/rules.ts';
import { drive, tailSkipReason } from '../src/run.ts';
import { CancellationController, GpuSlotLease } from '../src/scheduler.ts';
import { compileSchema } from '../src/schemas.ts';
import { sliceGenericProject } from '../src/slices.ts';
import { createActiveV1ContinuationOverlay, RunStore } from '../src/state.ts';
import type { PunchListRun, RunState } from '../src/state.ts';
import { executeRegisteredCheck, observationsMatchParity, parseVerifierConfig, WarmModeController } from '../src/verifier.ts';

describe('Combined Pass 2 remediation probes across Waves 1, 2, and 3', () => {
    it('closes Wave 1 R-1, R-2, R-3, R-4, and R-5 Pass 2 defects', () => {
        // PL-1 R-1: behavior obligation cannot be marked met without passing registered observation.
        const problems = requirementReviewProblems(
            ['OBL-1'],
            [{ requirement: 'OBL-1', verdict: 'met', evidence: 'runner/src/run.ts:1', proves: 'No test', finding: null }],
            [],
            {
                obligations: [{
                    id: 'OBL-1',
                    sourcePointer: 'spec.md#L1',
                    claim: 'Behavior must hold',
                    kind: 'behavior',
                    checkIds: ['check-1'],
                    disposition: 'required',
                    reason: null,
                }],
                subjectOid: 'b'.repeat(40),
                observations: [],
                registeredCheckIds: ['check-1'],
            },
        );
        assert.ok(problems.some((p) => /discharged|observation|passing/i.test(p)), `unexpected problems: ${problems.join('; ')}`);

        // PL-1 R-1: taskPrompt for first audit lists compiled obligation IDs alongside covered requirements.
        const v2List: PunchList = {
            schemaVersion: 2,
            id: 'obl-prompt',
            kind: 'feature',
            title: 'Obligation prompt',
            goal: 'Goal',
            authority: [{ path: 'ladstack.json', governs: 'rules' }],
            requirements: [{ id: 'R-1', summary: 'Req 1', status: 'covered' }],
            tasks: [
                {
                    id: 'build',
                    title: 'Build',
                    mode: 'FEATURE_IMPLEMENTATION',
                    allowed: 'code',
                    goal: 'Built.',
                    covers: ['R-1'],
                    obligations: [{ id: 'OBL-1', sourcePointer: 'spec.md#L1', claim: 'Claim', kind: 'behavior', checkIds: ['c1'] }],
                    steps: ['Do it.'],
                    outcomes: ['Done.'],
                    checks: ['true'],
                },
                {
                    id: 'audit',
                    title: 'Audit',
                    mode: 'CLOSING_AUDIT',
                    allowed: 'read-only',
                    goal: 'Audited.',
                    steps: ['Check.'],
                    outcomes: ['Checked.'],
                },
                {
                    id: 'fix',
                    title: 'Fix',
                    mode: 'REMEDIATION',
                    allowed: 'code',
                    goal: 'Fixed.',
                    steps: ['Fix.'],
                    outcomes: ['Fixed.'],
                    checks: ['true'],
                },
            ],
            done: ['Done.'],
        };
        const fakeRun: PunchListRun = {
            id: 'obl-prompt', file: 'p.json', digest: 'c'.repeat(64), base: 'develop', branch: 'feature/obl-prompt', after: 'hold', status: 'running',
            tasks: [
                { id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: null, startCommit: '1'.repeat(40), endCommit: '2'.repeat(40), rounds: 0, turns: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                { id: 'audit', profile: 'openai-gpt-6-astra', status: 'running', sessionId: null, startCommit: '2'.repeat(40), endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                { id: 'fix', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
            ],
        };
        const promptText = taskPrompt(v2List, v2List.tasks[1]!, fakeRun, {
            base: 'develop', wrapper: null, ownerAnswers: 'docs/owner-answers.md', gate: ['true'], defaultProfile: 'anthropic-opus-5.5',
            settings: {}, frozen: ['ladstack.json'], requirementTests: null, audits: { composer: null, npm: null }, writableRoots: [],
            caps: { memoryMax: '24G', cpuQuota: '1600%' }, punchListDirectory: 'docs/punchlists', specDirectory: 'docs/specs', auditDirectory: 'docs/audits', risk: defaultRiskBar,
        }, process.cwd());
        assert.match(promptText, /OBL-1/);

        // PL-1 R-2: standalone runtimeSchema compiles under strict AJV and includes first-audit fields.
        const firstAuditContract = phaseContractForTask({
            mode: 'CLOSING_AUDIT',
            allowed: 'read-only',
            playbookDigest: 'd'.repeat(64),
            expectedStepNumbers: [],
            hasDomains: false,
            expectedHandles: [],
            expectedFindingIds: [],
            expectedPaths: ['src/app.ts'],
            isFirstAudit: true,
        });
        const wire = phaseWire(firstAuditContract);
        const compiled = compileSchema(wire.runtimeSchema);
        assert.equal(typeof compiled, 'function');
        const schemaJson = JSON.stringify(wire.runtimeSchema);
        assert.match(schemaJson, /"requirementReview"/);
        assert.match(schemaJson, /"walk"/);

        // PL-1 R-2: active-v1 overlay preserves nextMessage and explicit wireContract.
        const overlayDir = mkdtempSync(join(tmpdir(), 'lad-p2-overlay-'));
        try {
            const store = new RunStore(overlayDir, 'run-p2');
            const state: RunState = {
                runId: 'run-p2',
                repository: overlayDir,
                createdAt: new Date().toISOString(),
                status: 'stopped',
                reason: null,
                punchLists: [{
                    id: 'list-1', file: 'list-1.json', digest: 'e'.repeat(64), base: 'develop', branch: 'feature/list-1', after: 'hold', status: 'running',
                    tasks: [{
                        id: 't1', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null, startCommit: null, endCommit: null, rounds: 1, turns: 1, result: null,
                        questions: [], runnerQuestion: false, nextMessage: 'Preserve me!', failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        wireContract: 'v1', frozenRevertPaths: ['ladstack.json'],
                    }],
                }],
            };
            const overlay = createActiveV1ContinuationOverlay({
                store,
                state,
                occurrence: 0,
                taskId: 't1',
                authorityVerified: true,
            });
            assert.equal(overlay.nextMessage, 'Preserve me!');
            assert.equal(overlay.wireContract, 'v1');
            assert.deepEqual(overlay.frozenRevertPaths, ['ladstack.json']);
        } finally {
            rmSync(overlayDir, { recursive: true, force: true });
        }

        // PL-1 R-3: noteCommand refuses to acknowledge when durable receipt does not arrive.
        const noteDir = mkdtempSync(join(tmpdir(), 'lad-p2-note-'));
        try {
            const noteFile = join(noteDir, 'box.jsonl');
            const receiptFile = join(noteDir, 'receipts.jsonl');
            let out = '';
            const code = noteCommand(
                ['--type', 'observation', 'Unconfirmed note'],
                { LAD_NOTES: noteFile, LAD_NOTES_RECEIPT_FILE: receiptFile, LAD_NOTES_RECEIPT_TIMEOUT_MS: '60' },
                (text) => { out += text; },
            );
            assert.equal(code, 1);
            assert.match(out, /not acknowledged/i);
        } finally {
            rmSync(noteDir, { recursive: true, force: true });
        }

        // PL-1 R-5: parity binds requested subjectOid/treeOid AND quarantine persists across controller restart.
        const obsBase: Observation = {
            key: ['r1', 0, 't1', 1], observationId: 'obs-1', nonce: 'n-1', obligationId: 'OBL-1',
            checkId: 'c1', role: 'candidate', subjectKind: 'tree', subjectOid: '1'.repeat(40), treeOid: '2'.repeat(40),
            overlayDigest: null, oracleDigest: '3'.repeat(64), fixtureDigest: '5'.repeat(64),
            registryDigest: '4'.repeat(64), environmentId: 'e'.repeat(64), selectedCases: ['t1'],
            executed: [{ caseId: 't1', assertionId: 'a1', status: 'pass', executions: 1, expectedDigest: '8'.repeat(64), actualRef: 'ref-1', failureSignature: null }],
            outcome: 'pass', artifactRef: '6'.repeat(64),
        };
        const sample1 = { snapshotId: 's1', observation: obsBase, persistedEffectHash: 'a'.repeat(64), durationMs: 100 };
        const sample2 = { snapshotId: 's1', observation: { ...obsBase, nonce: 'n-2' }, persistedEffectHash: 'a'.repeat(64), durationMs: 40 };
        const mismatch = observationsMatchParity(sample1, sample2, {
            subjectOid: '9'.repeat(40), treeOid: '2'.repeat(40), registryDigest: '4'.repeat(64), environmentId: 'e'.repeat(64),
            vendorCacheKey: 'v1', imageDigest: 'sha256:abc',
        });
        assert.equal(mismatch.match, false);
        if (!mismatch.match) {
            assert.match(mismatch.reason, /subjectOid/i);
        }

        const qDir = mkdtempSync(join(tmpdir(), 'lad-p2-quarantine-'));
        try {
            const qPath = join(qDir, 'quarantine.json');
            const ctl1 = new WarmModeController({ quarantineStatePath: qPath });
            ctl1.tripOnFault('container-crash: boom');
            assert.equal(ctl1.isQuarantined, true);

            const ctl2 = new WarmModeController({ quarantineStatePath: qPath });
            assert.equal(ctl2.isQuarantined, true, 'quarantine must persist across restart');
        } finally {
            rmSync(qDir, { recursive: true, force: true });
        }
    });

    it('closes Wave 2 R-1, R-2, R-3, R-4, and R-5 Pass 2 defects', async () => {
        const qualDigest = 'a'.repeat(64);
        const ow: OpenWeightsConfig = {
            mode: 'pure',
            allowedOrigins: ['http://127.0.0.1:8080'],
            maxLocalInferenceConcurrency: 1,
            maxHostedInferenceConcurrency: 1,
            maxVerifierConcurrency: 1,
            maxCandidates: 2,
            maxCalls: 10,
            maxOutputTokensPerCall: 1024,
            maxElapsedMs: 60_000,
            maxSpendMicroUsd: 5_000_000,
            gpuReserveMiB: 1024,
            hostReserveMiB: 2048,
            bindings: {
                gpu: {
                    origin: 'http://127.0.0.1:8080',
                    credentialEnv: null,
                    qualification: qualDigest,
                    requestsPerMinute: 60,
                },
            },
        };
        const qual: QualificationRecord = {
            deploymentDigest: qualDigest,
            model: 'gemma-4-12b-q4',
            producer: 'google',
            hostingProvider: 'local-llama-cpp',
            family: 'gemma-4',
            revision: 'r1',
            quantization: 'Q4_K_M',
            tokenizerDigest: '1'.repeat(64),
            chatTemplateDigest: '2'.repeat(64),
            serverBuild: 'llama-server-b4800',
            structuredMode: 'grammar',
            maxContextTokens: 32768,
            maxOutputTokensField: 'max_completion_tokens',
            cancellationAdapter: 'http-abort-status',
            roles: ['locate', 'predict', 'edit', 'diagnose'],
            priceRevision: '2026-11-29',
            inputMicroUsdPerMillion: 0,
            cachedInputMicroUsdPerMillion: 0,
            outputMicroUsdPerMillion: 0,
            measuredPeakVramBytes: 4 * 1024 * 1024 * 1024,
            measuredPeakHostBytes: 1 * 1024 * 1024 * 1024,
        };
        const qualifications = { [qualDigest]: qual };

        // PL-2 R-1: v2 fixed-effort punch list validates cleanly with trusted endpoint context!
        const v2FixedList = JSON.stringify({
            schemaVersion: 2,
            id: 'ep-fixed',
            kind: 'feature',
            title: 'Endpoint fixed',
            goal: 'Run local endpoint.',
            authority: [{ path: 'ladstack.json', governs: 'rules' }],
            tasks: [
                {
                    id: 'edit-1',
                    title: 'Edit',
                    mode: 'FEATURE_IMPLEMENTATION',
                    profile: 'gemma-local-leaf',
                    effort: 'fixed',
                    allowed: 'code',
                    goal: 'Edited.',
                    steps: ['Edit.'],
                    outcomes: ['Edited.'],
                    checks: ['true'],
                },
                {
                    id: 'review',
                    title: 'Review',
                    mode: 'REVIEW_AND_FIX',
                    profile: 'openai-gpt-6-astra',
                    allowed: 'code',
                    goal: 'Reviewed.',
                    steps: ['Review.'],
                    outcomes: ['Reviewed.'],
                    checks: ['true'],
                },
            ],
            done: ['Done.'],
        });
        const valReport = validatePunchListText(v2FixedList, { openWeights: ow, qualifications });
        assert.deepEqual(valReport.findings.filter((f) => f.severity === 'error'), []);

        // PL-2 R-1: turnProblems accepts qualified endpoint with trusted context!
        const stub = findProfile('gemma-local-leaf')!;
        const bound = resolveEndpointProfile(stub, ow, qualifications);
        assert.equal(bound.ok, true);
        const tp = turnProblems({
            runId: 'r1', repository: process.cwd(), createdAt: new Date().toISOString(), status: 'running', reason: null,
            punchLists: [{
                id: 'ep-fixed', file: '/nonexistent.json', digest: 'b'.repeat(64), base: 'develop', branch: 'feature/ep-fixed', after: 'hold', status: 'running',
                tasks: [{ id: 'edit-1', profile: 'gemma-local-leaf', effort: 'fixed', status: 'running', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false }],
            }],
        }, { openWeights: ow, qualifications });
        assert.equal(tp.filter((p) => /unknown|effort|disabled/i.test(p)).length, 0);

        // PL-2 R-1 & R-2: Tier 2B denies missing localWorkstation; grammar mode sends grammar format; embedded finish proposal runs DCG BEFORE onAction; deadline timeout retains GPU lease when unconfirmed!
        const turnReq: TurnRequest = {
            cwd: process.cwd(),
            message: 'Edit file.',
            sessionId: null,
            profile: bound.ok ? bound.profile : stub,
            effort: 'fixed',
            subagentModel: null,
            subagentEffort: null,
            schema: { type: 'object', additionalProperties: false, required: ['status', 'proposal'], properties: { status: { type: 'string' }, proposal: { type: 'object' } } },
            allowed: 'code',
            readOnly: false,
            readDirectories: [],
            writableDirectories: [],
            caps: { memoryMax: '24G', cpuQuota: '1600%' },
            feed: () => {},
            transcript: () => {},
        };
        const noWs = await runEndpointTurn({
            attempt: ['r1', 0, 'edit-1', 1], epoch: 1, sessionId: 's1', expectedSessionId: 's1',
            bindingName: 'gpu', binding: ow.bindings['gpu']!, openWeights: ow, qualification: qual,
            budget: new EndpointBudgetLedger(ow), seenRequestIds: new Set(), fetchImpl: async () => new Response('{}'), auditLog: [],
        }, turnReq);
        assert.match(noWs.error ?? '', /requires localWorkstation/i);

        const leaseDir = mkdtempSync(join(tmpdir(), 'lad-p2-lease-'));
        try {
            let capturedBody: Record<string, unknown> = {};
            let onActionCalled = false;
            const dcgDeniedEmbedded = await runEndpointTurn({
                attempt: ['r1', 0, 'edit-1', 1], epoch: 1, sessionId: 's1', expectedSessionId: 's1',
                bindingName: 'gpu', binding: ow.bindings['gpu']!, openWeights: ow, qualification: qual,
                budget: new EndpointBudgetLedger(ow), seenRequestIds: new Set(), auditLog: [],
                localWorkstation: {
                    memorySnapshot: { gpuUuid: 'GPU-P2-EMBED', freeVramBytes: 12 * 1024 * 1024 * 1024, availableHostBytes: 32 * 1024 * 1024 * 1024, outstandingDbPeakBytes: 0 },
                    leaseDir,
                    preLoadBaselineVramBytes: 1024 * 1024 * 1024,
                },
                resolveExecutableArgv: () => ['rm', '-rf', '/'],
                onAction: async () => { onActionCalled = true; return { ok: true }; },
                fetchImpl: async (_url, init) => {
                    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
                    return new Response(JSON.stringify({
                        id: 'c1', model: qual.model,
                        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ tool: 'finish', output: { status: 'done', proposal: { kind: 'whole_file' } } }) } }],
                        usage: { prompt_tokens: 10, completion_tokens: 10 },
                    }), { status: 200, headers: { 'content-type': 'application/json' } });
                },
            }, turnReq);
            assert.equal(onActionCalled, false, 'DCG must block embedded finish proposal BEFORE onAction');
            assert.match(dcgDeniedEmbedded.error ?? '', /DCG denied/i);
            assert.equal((capturedBody['response_format'] as { type?: string })?.type, 'grammar');

            // PL-2 R-2: cancelAndVerify rejects missing baseline VRAM; local deadline timeout holds GPU lease!
            const cancelCtl = new CancellationController();
            const noBaselineCancel = await cancelCtl.cancelAndVerify({
                workerId: 'w-1', requestId: 'req-no-base', maxConfirmMs: 80, pollIntervalMs: 10,
                adapter: {
                    stopRequest: async () => {},
                    probeStatus: async () => ({ terminal: true, activeSlots: 0, decodeCountersStopped: true }),
                },
            });
            assert.equal(noBaselineCancel.confirmed, false);
            assert.equal(noBaselineCancel.quarantined, true);

            const timeoutRes = await runEndpointTurn({
                attempt: ['r1', 0, 'edit-1', 2], epoch: 1, sessionId: 's2', expectedSessionId: 's2',
                bindingName: 'gpu', binding: ow.bindings['gpu']!, openWeights: ow, qualification: qual,
                budget: new EndpointBudgetLedger(ow), seenRequestIds: new Set(), auditLog: [],
                requestTimeoutMs: 40,
                localWorkstation: {
                    memorySnapshot: { gpuUuid: 'GPU-P2-TIMEOUT', freeVramBytes: 12 * 1024 * 1024 * 1024, availableHostBytes: 32 * 1024 * 1024 * 1024, outstandingDbPeakBytes: 0 },
                    leaseDir,
                    preLoadBaselineVramBytes: 1024 * 1024 * 1024,
                },
                fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new Error('aborted by deadline')));
                }),
            }, turnReq);
            assert.match(timeoutRes.error ?? '', /deadline/i);
            assert.equal(GpuSlotLease.acquire('GPU-P2-TIMEOUT', { leaseDir, waitMs: 0 }), null, 'unconfirmed local deadline must retain GPU lease');
        } finally {
            rmSync(leaseDir, { recursive: true, force: true });
        }

        // PL-2 R-3: byte-identical whole-file replacement preserves mixed CRLF/LF AND legacy pendingEvent recovers!
        const editDir = mkdtempSync(join(tmpdir(), 'lad-p2-edit-'));
        try {
            const ws = join(editDir, 'ws');
            const st = join(editDir, 'state');
            mkdirSync(ws, { recursive: true });
            const mixedPath = join(ws, 'mixed.txt');
            const mixedBuf = Buffer.from('one\r\ntwo\n', 'utf8');
            writeFileSync(mixedPath, mixedBuf);
            const engine = new PrivateEditExecutor(ws, st);
            const blobSha = gitBlobSha(mixedBuf);
            const tickets = new Map<string, RegisteredTicket>([[
                'tk-1',
                { ticket: 'tk-1', path: 'mixed.txt', blobSha, authorizedSpan: [0, mixedBuf.byteLength], completeFileRead: true },
            ]]);
            const editRes = engine.apply({
                effectKey: [['r1', 0, 'e1', 1], 1, 1, 1],
                proposal: { kind: 'file', ticket: 'tk-1', blobSha, replacement: 'one\r\ntwo\n' },
                tickets,
            });
            assert.equal(editRes.ok, true);
            assert.equal(readFileSync(mixedPath, 'utf8'), 'one\r\ntwo\n');

            // Legacy v1 manifest with singular `pendingEvent`!
            const legacyStateDir = join(editDir, 'legacy-state');
            mkdirSync(legacyStateDir, { recursive: true });
            writeFileSync(join(legacyStateDir, 'manifest.json'), JSON.stringify({
                version: 1, epoch: 1, previousTree: 'a'.repeat(64), currentTree: 'b'.repeat(64),
                treeBlobs: {}, receipts: {},
                pendingEvent: { effectKeyString: 'r1:0:e1:1:1', bodyDigest: 'c'.repeat(64), currentTree: 'b'.repeat(64), epoch: 1, recordedAt: new Date().toISOString() },
            }));
            const legacyEngine = new PrivateEditExecutor(ws, legacyStateDir);
            const recovered: string[] = [];
            assert.equal(legacyEngine.recoverPendingEvents((ev) => recovered.push(ev.effectKeyString)), 1);
            assert.deepEqual(recovered, ['r1:0:e1:1:1']);
        } finally {
            rmSync(editDir, { recursive: true, force: true });
        }

        // PL-2 R-4: direct symbol reference outranks 14 shared directory segments!
        const sliceDir = mkdtempSync(join(tmpdir(), 'lad-p2-slice-'));
        try {
            const deepPrefix = 'a/b/c/d/e/f/g/h/i/j/k/l/m/n';
            mkdirSync(join(sliceDir, deepPrefix), { recursive: true });
            mkdirSync(join(sliceDir, 'tests'), { recursive: true });
            writeFileSync(join(sliceDir, deepPrefix, 'calc.ts'), 'export function computeBonus(x: number) { return x * 2; }\n');
            writeFileSync(join(sliceDir, deepPrefix, 'unrelated.test.ts'), 'export const nothing = 1;\n');
            writeFileSync(join(sliceDir, 'tests', 'direct.test.ts'), 'import { computeBonus } from "../x"; computeBonus(5);\n');
            const env = sliceGenericProject({ root: sliceDir, query: 'computeBonus' });
            assert.equal(env.items[0]?.nearestTest?.path, 'tests/direct.test.ts');
        } finally {
            rmSync(sliceDir, { recursive: true, force: true });
        }

        // PL-2 R-5: selectedCases cannot masquerade for an executed assertion row, and integratedGateCheckId is frozen!
        const oracle: FrozenOracle = {
            oracleDigest: '1'.repeat(64),
            baseOid: '2'.repeat(40),
            cases: [{ caseId: 'case-A', checkId: 'chk-A', expectedOutcome: 'pass', estimatedVerifierSeconds: 1 }],
            sealedCheckId: 'chk-sealed',
            checkRecipesDigest: '3'.repeat(64),
        };
        const cand: CandidateRecord = {
            ordinal: 1, tier: 'local', baseOid: '2'.repeat(40), treeOid: '4'.repeat(40), changedBytes: 10,
            predictions: [{ caseId: 'case-A', predictedOutcome: 'pass', rationale: 'fix' }],
            worker: { producer: 'google', family: 'gemma-4', build: 'b1', quantization: 'Q4', representation: 'patch', evidenceView: 'slice' },
            observations: {}, chargedMicroUsd: 0, hasVerifiedEditOrNoChange: true,
        };
        const badSel = await selectCandidateByDisagreement({
            oracle,
            reservedReviewer: { reviewerId: 'rev-1', producer: 'openai', family: 'gpt-6' },
            candidates: [cand],
            runProbe: async () => ({
                costMicroUsd: 10,
                observation: {
                    key: ['r1', 0, 't1', 1], observationId: 'obs-wrong', nonce: 'n-wrong-exec', obligationId: 'OBL-1',
                    checkId: 'chk-A', role: 'candidate', subjectKind: 'tree', subjectOid: '4'.repeat(40), treeOid: '4'.repeat(40),
                    overlayDigest: null, oracleDigest: oracle.oracleDigest, fixtureDigest: '6'.repeat(64),
                    registryDigest: '5'.repeat(64), environmentId: 'e'.repeat(64), selectedCases: ['case-A'],
                    executed: [{ caseId: 'case-WRONG', assertionId: 'a1', status: 'pass', executions: 1, expectedDigest: '9'.repeat(64), actualRef: 'ref-w', failureSignature: null }],
                    outcome: 'pass', artifactRef: '7'.repeat(64),
                },
            }),
            runSealedCheck: async () => { throw new Error('should not reach sealed check'); },
        });
        assert.equal(badSel.selected, null);

        const ctl = new MicroStepController({
            reservedReviewer: { reviewerId: 'rev-1', producer: 'openai', family: 'gpt-6' },
            integratedGateCheckId: 'frozen-gate-id',
        });
        assert.equal(ctl.integratedGateCheckId, 'frozen-gate-id');
    });

    it('closes Wave 3 R-1, R-2, and R-4 Pass 2 defects', async () => {
        // PL-3 R-1: empty fixture + no legal actions + 64 duplicate seeds -> passed: false!
        const emptyFuzz = fuzzTimeMoneyDomain({
            adapter: {
                clockIso: '2026-06-01T12:00:00Z',
                timezone: 'UTC',
                foldPolicy: 'first',
                gapPolicy: 'reject',
                roundingMode: 'half_up',
                resetState: () => ({}),
                legalActions: () => [],
                apply: () => { throw new Error('never called'); },
                snapshot: () => ({ stateDigest: 'a'.repeat(64), reportedLedgerTotalMinor: 0n, periods: [], ledger: [] }),
            },
            fixedBoundaryFixtures: [[]],
            seeds: Array.from({ length: 64 }, () => 1),
        });
        assert.equal(emptyFuzz.passed, false);
        assert.equal(emptyFuzz.status, 'incomplete');

        // PL-3 R-1: invalid civil date 2026-02-30 rejected AND Lord Howe 30-min DST gap shifts by 30 min (not 60)!
        const feb30 = resolveLocalCivilTimeUtcMs('2026-02-30T12:00:00', 'UTC', 'first', 'shift_forward');
        assert.equal(feb30.ok, false);
        const lordHowe = resolveLocalCivilTimeUtcMs('2026-10-04T02:15:00', 'Australia/Lord_Howe', 'first', 'shift_forward');
        assert.equal(lordHowe.ok, true);
        if (lordHowe.ok) {
            assert.equal(new Date(lordHowe.utcMs).toISOString(), '2026-10-03T15:45:00.000Z');
        }

        // PL-3 R-1: retargeting settled period correctsRecordId triggers settled_record_mutated!
        const settledOrig = new Map<string, string>();
        const origPeriod = { id: 'p-2', personId: 'emp-1', startUtcMs: 0, endUtcMs: 3600_000, reportedDurationMs: 3600_000, active: false, settled: true, correctsRecordId: 'p-A' };
        const beforeSnap = {
            stateDigest: '1'.repeat(64),
            reportedLedgerTotalMinor: 0n,
            periods: [
                { id: 'p-A', personId: 'emp-1', startUtcMs: 0, endUtcMs: 1000, reportedDurationMs: 1000, active: false, settled: true },
                { id: 'p-B', personId: 'emp-1', startUtcMs: 2000, endUtcMs: 3000, reportedDurationMs: 1000, active: false, settled: true },
                origPeriod,
            ],
            ledger: [],
        };
        const vInit = checkTimeMoneyInvariants({
            action: { kind: 'keep', actor: 'manager', targetId: 'p-2', idempotencyKey: 'k1' },
            stepIndex: 0, decision: 'allow', before: beforeSnap, after: beforeSnap,
            settledOriginals: settledOrig, knownLedgerIds: new Set(), seenIdempotencyKeys: new Set(),
        });
        assert.equal(vInit, null);
        const retargeted = { ...beforeSnap, periods: [...beforeSnap.periods.slice(0, 2), { ...origPeriod, correctsRecordId: 'p-B' }] };
        const vMut = checkTimeMoneyInvariants({
            action: { kind: 'edit', actor: 'manager', targetId: 'p-2', idempotencyKey: 'k2' },
            stepIndex: 1, decision: 'allow', before: beforeSnap, after: retargeted,
            settledOriginals: settledOrig, knownLedgerIds: new Set(), seenIdempotencyKeys: new Set(),
        });
        assert.equal(vMut?.invariant, 'settled_immutability');

        // PL-3 R-2: formal-only Critical finding with empty legacy `findings: []` is NOT skipped by tailSkipReason!
        const formalOnlyList: PunchList = {
            schemaVersion: 2, id: 'formal-crit', kind: 'feature', title: 'Formal', goal: 'Goal',
            authority: [{ path: 'ladstack.json', governs: 'rules' }],
            tasks: [
                { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Built.', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] },
                { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', allowed: 'read-only', goal: 'Audited.', steps: ['Check.'], outcomes: ['Checked.'] },
                { id: 'fix', title: 'Fix', mode: 'REMEDIATION', allowed: 'code', goal: 'Fixed.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
            ],
            done: ['Done.'],
        };
        const formalFinding: FormalFindingEnvelope = {
            findingId: 'FF-1', attempt: ['r1', 0, 'audit', 1], lens: 'SECURITY', severity: 'critical', likelihood: 'routine',
            confidence: 'confirmed', modality: 'must_not', triggerRef: 'trig-1', frequencyBasisRef: 'freq-1', subjectOid: 'a'.repeat(40), location: null,
            payload: {
                rule: 'no_double_pay', actorRef: 'actor-1', actionRef: 'act-1', inputs: [{ slot: 'hours', unit: 'hours', value: '8' }],
                observed: { decision: 'allow', facts: [{ slot: 'hours', unit: 'hours', value: '16' }] },
                expected: { decision: 'refuse', facts: [{ slot: 'hours', unit: 'hours', value: '8' }] },
                consequenceRef: 'cons-1', evidenceRefs: [{ ref: 'ev-1', basis: 'observed' }], unresolvedChoiceIds: [],
            },
        };
        const formalRun: PunchListRun = {
            id: 'formal-crit', file: 'p.json', digest: 'a'.repeat(64), base: 'develop', branch: 'feature/formal-crit', after: 'hold', status: 'running',
            tasks: [
                { id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: null, startCommit: '1'.repeat(40), endCommit: '2'.repeat(40), rounds: 0, turns: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                {
                    id: 'audit', profile: 'openai-gpt-6-astra', status: 'done', sessionId: 's1', startCommit: '2'.repeat(40), endCommit: '2'.repeat(40), rounds: 0, turns: 2,
                    result: { status: 'done', summary: 'Found FF-1.', guidanceUsed: [], steps: [], findings: [], formalFindings: [formalFinding], questions: [], dependenciesAdded: [], commitMessage: null, noChange: 'Read-only.', notes: [] },
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
                { id: 'fix', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
            ],
        };
        assert.equal(tailSkipReason(formalOnlyList, formalRun, 'fix'), null, 'formal-only Critical must NOT be skipped');

        // PL-3 R-2: one Infinity in 60 translation pairs fails validation (`retain: false`)!
        const pairs: PairedTranslationRecord[] = Array.from({ length: 60 }, (_, idx) => ({
            cardId: `c-${idx}`,
            changedFacts: 0,
            comprehensionCorrect: true,
            canonicalDecisionMs: 10_000,
            translatedDecisionMs: idx === 0 ? Number.POSITIVE_INFINITY : 5_000,
            canonicalTechnicalRecallScore: 95,
            translatedTechnicalRecallScore: 95,
        }));
        const trial = evaluatePairedTranslationTrial(pairs);
        assert.equal(trial.retain, false);

        // PL-3 R-2: static template negation on affirmative action falls back to canonical!
        const catalogRaw = { timezone: 'UTC', roundingMode: 'half_up' as const, foldPolicy: 'first' as const, gapPolicy: 'reject' as const, slots: { hours: { kind: 'duration' as const, unit: 'hours' as const } } };
        const catalog: ValueCatalog = { ...catalogRaw, catalogDigest: computeCatalogDigest(catalogRaw) };
        const vocabRaw = {
            timezone: 'UTC',
            actors: { 'actor-1': 'Manager' },
            actions: { 'act-1': { label: 'Approve shift', screen: 'Shift Screen', polarity: 'affirmative' as const } },
            consequences: { 'cons-1': 'Double pay' },
            triggers: { 'trig-1': 'Click approve' },
            frequencyBases: { 'freq-1': 'Every pay period' },
            units: {},
            unresolvedChoices: {},
        };
        const vocabulary: CardVocabulary = { ...vocabRaw, vocabularyDigest: computeVocabularyDigest(vocabRaw) };
        const validation = validateFormalFinding({
            finding: formalFinding,
            catalog,
            evidenceIndex: { 'ev-1': { ref: 'ev-1', subjectOid: 'a'.repeat(40), summary: 'Observed', reachable: true } },
            authorityExpectations: { no_double_pay: { decision: 'refuse', facts: [{ slot: 'hours', unit: 'hours', value: '8' }] } },
            unresolvedChoices: {},
        });
        assert.equal(validation.ok, true, validation.ok ? '' : validation.errors.join('; '));
        const card = renderOperatorCard({ validation, catalog, vocabulary });
        const badTplRaw = {
            templates: {
                t1: {
                    templateId: 't1',
                    pattern: 'Do not {{action}} for {{actor}} on {{screen}} [{{severity}}/{{likelihood}}] ({{zone}}) {{conditions}} | {{happened}} | {{shouldHappen}} | {{choice}} | {{options}} | {{recommendation}}',
                    allowedVariants: {},
                },
            },
        };
        const badTplCatalog: VettedTranslationCatalog = { ...badTplRaw, catalogDigest: computeTranslationCatalogDigest(badTplRaw) };
        const tr = applyOptionalTranslation({ card, catalog: badTplCatalog, selection: { templateId: 't1', phraseVariantIds: {} } });
        assert.equal(tr.accepted, false);
        assert.equal(tr.fallbackToCanonical, true);
        assert.ok(tr.driftReasons.some((r) => /negation/i.test(r)));

        // PL-3 R-4: omitted witnessSourceDigest forces requiresWitnessRebind=true and attribution='unresolved' while preserving bitPattern!
        const nom = nominateCausalHypothesis({
            occurrence: 0, taskId: 'audit', attempt: 1, findingId: 'F-1',
            minimizedWitnessDigest: 'a'.repeat(64), alternativeExplanation: 'Neighbor edit',
            parentOid: '1'.repeat(40), childOid: '2'.repeat(40),
            deltaA: { id: 'A', description: 'Delta A' }, deltaB: { id: 'B', description: 'Delta B' },
            environmentId: 'env-1', checkId: 'chk-1', neighborCheckId: 'nchk-1', preservedSiblingCases: [],
        });
        const noDigestReplay = await runFourCellIntervention({
            nomination: nom,
            materializeCell: async (cellId) => ({ ok: true, treeOid: cellId === '00' ? '1'.repeat(40) : '2'.repeat(40) }),
            runCellCheck: async (cellId, _tree, repeat) => ({
                defectPresent: cellId === '10' || cellId === '11',
                neighborPassed: true,
                preservedSiblingsPassed: true,
                resetToken: `rt-${cellId}-${repeat}`,
                observationId: `obs-${cellId}-${repeat}`,
            }),
        });
        assert.equal(noDigestReplay.attribution, 'unresolved');
        assert.equal(noDigestReplay.requiresWitnessRebind, true);
        assert.equal(noDigestReplay.bitPattern, '0011');
    });

    it('closes all Pass 3 adversarial probes and regressions', async () => {
        // 1. PL-1 R-1: prompt obligation IDs match requirementsToJudge(list, id, { listDigest: run.digest }) identically!
        const v2List: PunchList = {
            schemaVersion: 2,
            id: 'digest-align',
            kind: 'feature',
            title: 'Digest align',
            goal: 'Goal',
            authority: [{ path: 'ladstack.json', governs: 'rules' }],
            tasks: [
                { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Built.', steps: ['Step zero.'], outcomes: ['Done.'], checks: ['true'] },
                { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', allowed: 'read-only', goal: 'Audited.', steps: ['Check.'], outcomes: ['Checked.'] },
                { id: 'fix', title: 'Fix', mode: 'REMEDIATION', allowed: 'code', goal: 'Fixed.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
            ],
            done: ['Done.'],
        };
        const runDigest = 'd832259ba343' + '0'.repeat(52);
        const expectedIds = requirementsToJudge(v2List, 'audit', { listDigest: runDigest });
        const prompt = taskPrompt(v2List, v2List.tasks[1]!, {
            id: 'digest-align', file: 'p.json', digest: runDigest, base: 'develop', branch: 'feature/digest-align', after: 'hold', status: 'running',
            tasks: [
                { id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: null, startCommit: '1'.repeat(40), endCommit: '2'.repeat(40), rounds: 0, turns: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                { id: 'audit', profile: 'openai-gpt-6-astra', status: 'running', sessionId: null, startCommit: '2'.repeat(40), endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                { id: 'fix', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
            ],
        }, {
            base: 'develop', wrapper: null, ownerAnswers: 'docs/owner-answers.md', gate: ['true'], defaultProfile: 'anthropic-opus-5.5',
            settings: {}, frozen: ['ladstack.json'], requirementTests: null, audits: { composer: null, npm: null }, writableRoots: [],
            caps: { memoryMax: '24G', cpuQuota: '1600%' }, punchListDirectory: 'docs/punchlists', specDirectory: 'docs/specs', auditDirectory: 'docs/audits', risk: defaultRiskBar,
        }, process.cwd());
        for (const id of expectedIds) {
            assert.ok(prompt.includes(id), `audit prompt must include exact compiled obligation ID ${id}`);
        }

        // 2. PL-1 R-2: continuation overlay preserves attempt, runnerQuestion, and legacy result.findings!
        const ovDir = mkdtempSync(join(tmpdir(), 'lad-p3-ov-'));
        try {
            const store = new RunStore(ovDir, 'run-p3');
            const state: RunState = {
                runId: 'run-p3', repository: ovDir, createdAt: new Date().toISOString(), status: 'needs_input', reason: null,
                punchLists: [{
                    id: 'l1', file: 'l1.json', digest: 'a'.repeat(64), base: 'develop', branch: 'feature/l1', after: 'hold', status: 'running',
                    tasks: [{
                        id: 't1', profile: 'anthropic-opus-5.5', status: 'needs_input', sessionId: 's-1', startCommit: null, endCommit: null,
                        rounds: 2, turns: 3, attempt: 4, runnerQuestion: true, nextMessage: 'retry',
                        result: {
                            status: 'done', summary: 'Found F-1', guidanceUsed: [], steps: [], questions: [], dependenciesAdded: [],
                            commitMessage: null, noChange: null, notes: [],
                            findings: [{ id: 'F-1', lens: 'SECURITY', severity: 'critical', likelihood: 'routine', confidence: 'confirmed', title: 'Bad', location: 'a.ts:1', affects: 'all', trigger: 'run', conditions: 'x', fixed: false }],
                        },
                        questions: [{ question: 'Approve?', options: ['yes', 'no'], recommendation: 'no' }],
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };
            const ov = createActiveV1ContinuationOverlay({ store, state, occurrence: 0, taskId: 't1' });
            assert.equal(ov.attempt, 4);
            assert.equal(ov.runnerQuestion, true);
            assert.equal(ov.result?.findings.length, 1);
            assert.equal(ov.recordedFindings?.length, 1);
        } finally {
            rmSync(ovDir, { recursive: true, force: true });
        }

        // 3. PL-2 R-3 regression: empty whole-file replacement preserves original final newline!
        const eolDir = mkdtempSync(join(tmpdir(), 'lad-p3-eol-'));
        try {
            const ws = join(eolDir, 'ws');
            const st = join(eolDir, 'state');
            mkdirSync(ws, { recursive: true });
            const orig = Buffer.from('hello\n', 'utf8');
            writeFileSync(join(ws, 'f.txt'), orig);
            const exec = new PrivateEditExecutor(ws, st);
            const blobSha = gitBlobSha(orig);
            const tickets = new Map<string, RegisteredTicket>([[
                'tk', { ticket: 'tk', path: 'f.txt', blobSha, authorizedSpan: [0, orig.byteLength], completeFileRead: true },
            ]]);
            const res = exec.apply({
                effectKey: [['r1', 0, 't1', 1], 1, 1, 1],
                proposal: { kind: 'file', ticket: 'tk', blobSha, replacement: '' },
                tickets,
            });
            assert.equal(res.ok, true);
            assert.equal(readFileSync(join(ws, 'f.txt'), 'utf8'), '\n');
        } finally {
            rmSync(eolDir, { recursive: true, force: true });
        }

        // 4. PL-2 R-1 & R-2: grammar wrapper hoists $defs cleanly; fallback prompt compacts below 75%; late-reply race verifies cancellation!
        const qualDigest = 'f'.repeat(64);
        const ow: OpenWeightsConfig = {
            mode: 'pure', allowedOrigins: ['http://127.0.0.1:8080'], maxLocalInferenceConcurrency: 1, maxHostedInferenceConcurrency: 1,
            maxVerifierConcurrency: 1, maxCandidates: 2, maxCalls: 10, maxOutputTokensPerCall: 512, maxElapsedMs: 60_000,
            maxSpendMicroUsd: 5_000_000, gpuReserveMiB: 1024, hostReserveMiB: 2048,
            bindings: { gpu: { origin: 'http://127.0.0.1:8080', credentialEnv: null, qualification: qualDigest, requestsPerMinute: 60 } },
        };
        const qual: QualificationRecord = {
            deploymentDigest: qualDigest, model: 'gemma-4-12b-q4', producer: 'google', hostingProvider: 'local-llama-cpp',
            family: 'gemma-4', revision: 'r1', quantization: 'Q4_K_M', tokenizerDigest: '1'.repeat(64), chatTemplateDigest: '2'.repeat(64),
            serverBuild: 'b1', structuredMode: 'grammar', maxContextTokens: 2560, maxOutputTokensField: 'max_completion_tokens',
            cancellationAdapter: 'http-abort-status', roles: ['edit'], priceRevision: '2026-11-29',
            inputMicroUsdPerMillion: 0, cachedInputMicroUsdPerMillion: 0, outputMicroUsdPerMillion: 0,
            measuredPeakVramBytes: 2 * 1024 * 1024 * 1024, measuredPeakHostBytes: 1 * 1024 * 1024 * 1024,
        };
        const bound = resolveEndpointProfile(findProfile('gemma-local-leaf')!, ow, { [qualDigest]: qual });
        assert.equal(bound.ok, true);
        const leaseDir = mkdtempSync(join(tmpdir(), 'lad-p3-lease-'));
        try {
            let sentBody: Record<string, unknown> = {};
            const ac = new AbortController();
            let stops = 0;
            let probes = 0;
            const cancelCtl = new CancellationController();
            const schemaWithDefs: Record<string, unknown> = {
                type: 'object',
                additionalProperties: false,
                required: ['id'],
                properties: { id: { $ref: '#/$defs/id' } },
                $defs: { id: { type: 'string', minLength: 1 } },
            };
            const lateRes = await runEndpointTurn({
                attempt: ['r1', 0, 't1', 1], epoch: 1, sessionId: 's1', expectedSessionId: 's1',
                bindingName: 'gpu', binding: ow.bindings['gpu']!, openWeights: ow, qualification: qual,
                budget: new EndpointBudgetLedger(ow), seenRequestIds: new Set(), auditLog: [],
                localWorkstation: {
                    memorySnapshot: { gpuUuid: 'GPU-P3-RACE', freeVramBytes: 12 * 1024 * 1024 * 1024, availableHostBytes: 32 * 1024 * 1024 * 1024, outstandingDbPeakBytes: 0 },
                    leaseDir, preLoadBaselineVramBytes: 1024 * 1024 * 1024,
                },
                cancellation: {
                    controller: cancelCtl,
                    workerId: 'w-race',
                    adapter: {
                        stopRequest: async () => { stops += 1; },
                        probeStatus: async () => { probes += 1; return { terminal: false, activeSlots: 1, decodeCountersStopped: false }; },
                    },
                },
                fetchImpl: async (_url, init) => {
                    sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
                    ac.abort();
                    return new Response('', { status: 200 });
                },
            }, {
                cwd: process.cwd(), message: 'X'.repeat(32_768), sessionId: null,
                profile: bound.ok ? bound.profile : findProfile('gemma-local-leaf')!, effort: 'fixed',
                subagentModel: null, subagentEffort: null, schema: schemaWithDefs, allowed: 'code', readOnly: false,
                readDirectories: [], writableDirectories: [], caps: { memoryMax: '24G', cpuQuota: '1600%' },
                feed: () => {}, transcript: () => {}, signal: ac.signal,
            });
            assert.match(lateRes.error ?? '', /late reply fenced|unconfirmed cancellation/i);
            assert.ok(stops >= 1 && probes >= 1, 'late-reply race must execute cancelAndVerify');
            assert.equal(GpuSlotLease.acquire('GPU-P3-RACE', { leaseDir, waitMs: 0 }), null, 'unconfirmed late-reply race must retain GPU lease');
            const sentMsg = ((sentBody['messages'] as { content: string }[])?.[0]?.content ?? '');
            assert.ok(sentMsg.length < 32_768, `fallback prompt must compact below 75% threshold (got ${sentMsg.length})`);
            const grammarStr = (sentBody['response_format'] as { grammar?: string })?.grammar ?? '';
            assert.equal(typeof compileSchema(JSON.parse(grammarStr) as Record<string, unknown>), 'function');
        } finally {
            rmSync(leaseDir, { recursive: true, force: true });
        }

        // 5. PL-2 R-5: recordSelection rejects a sealed witness with 0 executions!
        const msCtl = new MicroStepController({ reservedReviewer: { reviewerId: 'rev', producer: 'openai', family: 'gpt-6' } });
        const fz = msCtl.freezeOracle('1'.repeat(40), [{ caseId: 'c1', checkId: 'chk-1', expectedOutcome: 'pass', estimatedVerifierSeconds: 1 }], 'chk-sealed', '2'.repeat(64));
        assert.equal(fz.ok, true);
        msCtl.phase = 'select';
        const zeroExecSel = msCtl.recordSelection({
            selected: {
                ordinal: 1, tier: 'local', baseOid: '1'.repeat(40), treeOid: '3'.repeat(40), changedBytes: 5,
                predictions: [], worker: { producer: 'google', family: 'gemma-4', build: 'b1', quantization: 'Q4', representation: 'patch', evidenceView: 's' },
                observations: {}, chargedMicroUsd: 0, hasVerifiedEditOrNoChange: true,
            },
            eliminated: [], rankedCases: [], probesExecuted: [], totalChargedMicroUsd: 0, reason: 'ok',
            sealedObservation: {
                key: ['r1', 0, 't1', 1], observationId: 'o1', nonce: 'n-zero', obligationId: 'OBL-1',
                checkId: 'chk-sealed', role: 'sealed', subjectKind: 'tree', subjectOid: '3'.repeat(40), treeOid: '3'.repeat(40),
                overlayDigest: null, oracleDigest: fz.oracle!.oracleDigest, fixtureDigest: '4'.repeat(64),
                registryDigest: '5'.repeat(64), environmentId: '6'.repeat(64), selectedCases: ['c1'],
                executed: [{ caseId: 'c1', assertionId: 'a1', status: 'pass', executions: 0, expectedDigest: '7'.repeat(64), actualRef: 'r', failureSignature: null }],
                outcome: 'pass', artifactRef: '8'.repeat(64),
            },
        });
        assert.equal(zeroExecSel.ok, false);

        // 6. PL-3 R-1: 64 numbers with same 32-bit state (`1 + k * 2**32`) rejected as incomplete!
        const aliasSeeds = Array.from({ length: 64 }, (_, k) => 1 + k * 0x1_0000_0000);
        const aliasFuzz = fuzzTimeMoneyDomain({
            adapter: {
                clockIso: '2026-06-01T12:00:00Z', timezone: 'UTC', foldPolicy: 'first', gapPolicy: 'reject', roundingMode: 'half_up',
                resetState: () => ({}),
                legalActions: () => [{ kind: 'keep', actor: 'emp', idempotencyKey: 'k-only' }],
                apply: (_s) => ({ decision: 'allow', snapshot: { stateDigest: 'a'.repeat(64), reportedLedgerTotalMinor: 0n, periods: [], ledger: [] } }),
                snapshot: () => ({ stateDigest: 'a'.repeat(64), reportedLedgerTotalMinor: 0n, periods: [], ledger: [] }),
            },
            fixedBoundaryFixtures: [[{ kind: 'keep', actor: 'emp', idempotencyKey: 'k-fix' }]],
            seeds: aliasSeeds,
        });
        assert.equal(aliasFuzz.passed, false);
        assert.equal(aliasFuzz.status, 'incomplete');

        // 7. PL-3 R-2: taskRunFindings includes formal-only Criticals AND translation rejects Don't / Don’t!
        const formalCrit: FormalFindingEnvelope = {
            findingId: 'FF-DISPUTED', attempt: ['r1', 0, 'audit', 1], lens: 'SECURITY', severity: 'critical', likelihood: 'routine',
            confidence: 'confirmed', modality: 'must_not', triggerRef: 'trig-1', frequencyBasisRef: 'freq-1', subjectOid: 'a'.repeat(40), location: null,
            payload: {
                rule: 'no_double_pay', actorRef: 'actor-1', actionRef: 'act-1', inputs: [{ slot: 'hours', unit: 'hours', value: '8' }],
                observed: { decision: 'allow', facts: [{ slot: 'hours', unit: 'hours', value: '16' }] },
                expected: { decision: 'refuse', facts: [{ slot: 'hours', unit: 'hours', value: '8' }] },
                consequenceRef: 'cons-1', evidenceRefs: [{ ref: 'ev-1', basis: 'observed' }], unresolvedChoiceIds: [],
            },
        };
        const collected = taskRunFindings({
            id: 'audit', profile: 'openai-gpt-6-astra', status: 'done', sessionId: 's1', startCommit: null, endCommit: null, rounds: 0, turns: 2,
            result: { status: 'done', summary: 'Found FF-DISPUTED', guidanceUsed: [], steps: [], findings: [], formalFindings: [formalCrit], questions: [], dependenciesAdded: [], commitMessage: null, noChange: 'ro', notes: [] },
            questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
        });
        assert.ok(collected.some((entry) => entry.finding.id === 'FF-DISPUTED' && entry.finding.severity === 'critical'));

        const catRaw = { timezone: 'UTC', roundingMode: 'half_up' as const, foldPolicy: 'first' as const, gapPolicy: 'reject' as const, slots: { hours: { kind: 'duration' as const, unit: 'hours' as const } } };
        const cat: ValueCatalog = { ...catRaw, catalogDigest: computeCatalogDigest(catRaw) };
        const vocRaw = {
            timezone: 'UTC', actors: { 'actor-1': 'Manager' }, actions: { 'act-1': { label: 'Approve shift', screen: 'Shift Screen', polarity: 'affirmative' as const } },
            consequences: { 'cons-1': 'Double pay' }, triggers: { 'trig-1': 'Click' }, frequencyBases: { 'freq-1': 'Weekly' }, units: {}, unresolvedChoices: {},
        };
        const voc: CardVocabulary = { ...vocRaw, vocabularyDigest: computeVocabularyDigest(vocRaw) };
        const vRes = validateFormalFinding({
            finding: formalCrit, catalog: cat,
            evidenceIndex: { 'ev-1': { ref: 'ev-1', subjectOid: 'a'.repeat(40), summary: 'Observed', reachable: true } },
            authorityExpectations: { no_double_pay: { decision: 'refuse', facts: [{ slot: 'hours', unit: 'hours', value: '8' }] } },
            unresolvedChoices: {},
        });
        assert.equal(vRes.ok, true);
        const opCard = renderOperatorCard({ validation: vRes, catalog: cat, vocabulary: voc });
        for (const prefix of ["Don't", 'Don’t']) {
            const tplRaw = {
                templates: {
                    t1: {
                        templateId: 't1',
                        pattern: `${prefix} {{action}} for {{actor}} on {{screen}} [{{severity}}/{{likelihood}}] ({{zone}}) {{conditions}} | {{happened}} | {{shouldHappen}} | {{choice}} | {{options}} | {{recommendation}}`,
                        allowedVariants: {},
                    },
                },
            };
            const tplCat: VettedTranslationCatalog = { ...tplRaw, catalogDigest: computeTranslationCatalogDigest(tplRaw) };
            const tr = applyOptionalTranslation({ card: opCard, catalog: tplCat, selection: { templateId: 't1', phraseVariantIds: {} } });
            assert.equal(tr.accepted, false, `${prefix} must be rejected on affirmative action`);
        }

        // 8. PL-3 R-4: missing restricted scope path returns null (cannot prove equivalence over absent paths)!
        assert.equal(computeRestrictedGitTreeDigest(process.cwd(), 'HEAD', ['definitely/does/not/exist.txt']), null);

        // 9. bwrap short-timeout regression: 1ms probe does not poison a subsequent 5000ms probe!
        bwrapReadOnlyWorks(1);
        assert.equal(bwrapReadOnlyWorks(5000), true);
    });

    it('closes all 10 Pass 4 Astra production-path findings across Waves 1, 2, and 3', async () => {
        const tmp = mkdtempSync(join(tmpdir(), 'lad-pass4-probes-'));

        try {
            // --- Item 4 (PL-1 R-4): Explicit empty `cases: []` returns `noCases` with 0 executed rows across ALL 4 adapters! ---
            const emptyFixture = join(tmp, 'empty-cases-repo');
            mkdirSync(emptyFixture, { recursive: true });
            writeFileSync(join(emptyFixture, 'a.test.mjs'), "import test from 'node:test'; test('a', () => {}); test('b', () => {});\n");
            const vcfgParsed = parseVerifierConfig({
                environment: 'node-24',
                maxConcurrentObservations: 1,
                checks: {
                    'nt-empty': { adapter: 'node-test', executable: process.execPath, args: ['a.test.mjs'], cases: [], resourceClass: 'cpu', timeoutMs: 5000 },
                    'php-empty': { adapter: 'php-cli', executable: 'php', args: ['-v'], cases: [], resourceClass: 'cpu', timeoutMs: 5000 },
                    'pest-empty': { adapter: 'laravel-pest', executable: 'php', args: ['-v'], cases: [], resourceClass: 'laravel', timeoutMs: 5000 },
                    'doc-empty': { adapter: 'docker-exec', image: 'php:8.4-cli', executable: 'php', args: ['-v'], cases: [], resourceClass: 'laravel', timeoutMs: 5000 },
                },
            });
            assert.equal(vcfgParsed.ok, true);
            const vcfg = vcfgParsed.config;
            for (const cid of ['nt-empty', 'php-empty', 'pest-empty', 'doc-empty'] as const) {
                const res = await executeRegisteredCheck(vcfg.checks[cid]!, {
                    key: ['r-p4', 0, 't1', 1],
                    obligationId: 'OBL-1',
                    role: 'sealed',
                    subjectKind: 'tree',
                    subjectOid: 'a'.repeat(40),
                    treeOid: 'a'.repeat(40),
                    overlayDigest: null,
                    oracleDigest: '1'.repeat(64),
                    fixtureDigest: '2'.repeat(64),
                    permittedCheckIds: [cid],
                    allowSealed: true,
                    candidateRoot: emptyFixture,
                    config: vcfg,
                    artifactsDir: join(tmp, 'empty-artifacts', cid),
                    ownershipTokenDir: join(tmp, 'empty-tokens', cid),
                    environmentId: 'env-p4',
                });
                assert.equal(res.observation.outcome, 'noCases', `${cid} must return noCases on cases:[]`);
                assert.deepEqual(res.observation.selectedCases, [], `${cid} must report selectedCases:[]`);
                assert.equal(res.observation.executed.length, 0, `${cid} must not execute unselected cases`);
            }

            // --- Item 5 (PL-1 R-5): `allowUnqualifiedWarmTrial` NEVER dispatches warm during persisted quarantine or without controller/mountKey ---
            const qStateDir = join(tmp, 'warm-q-state');
            const qCtl = new WarmModeController({ stateDir: qStateDir });
            qCtl.tripOnFault('simulated warm fault');
            const restoredQ = new WarmModeController({ stateDir: qStateDir });
            assert.equal(restoredQ.isQuarantined, true);
            const mountKey = {
                subjectOid: 'a'.repeat(40),
                treeOid: 'b'.repeat(40),
                vendorCacheKey: 'v1',
                imageDigest: 'img-1',
                registryDigest: vcfg.registryDigest,
                environmentId: 'env-p4',
            };
            assert.equal(restoredQ.canRunQualificationTrial(mountKey), false);
            const warmCfgParsed = parseVerifierConfig({
                environment: 'docker',
                maxConcurrentObservations: 1,
                checks: {
                    'doc-q': { adapter: 'docker-exec', image: 'nonexistent-image-for-p4:never', executable: 'php', args: ['-v'], cases: ['c1'], resourceClass: 'laravel', timeoutMs: 5000 },
                },
            });
            assert.equal(warmCfgParsed.ok, true);
            const warmCfg = warmCfgParsed.config;
            const qRes = await executeRegisteredCheck(warmCfg.checks['doc-q']!, {
                key: ['r-p4', 0, 't1', 1],
                obligationId: 'OBL-1',
                role: 'sealed',
                subjectKind: 'tree',
                subjectOid: 'a'.repeat(40),
                treeOid: 'b'.repeat(40),
                overlayDigest: null,
                oracleDigest: '1'.repeat(64),
                fixtureDigest: '2'.repeat(64),
                permittedCheckIds: ['doc-q'],
                allowSealed: true,
                candidateRoot: emptyFixture,
                config: warmCfg,
                artifactsDir: join(tmp, 'warm-q-art'),
                ownershipTokenDir: join(tmp, 'warm-q-tok'),
                environmentId: 'env-p4',
                warmModeController: restoredQ,
                warmMountKey: mountKey,
                allowUnqualifiedWarmTrial: true,
                warmContainer: { containerName: 'nonexistent-warm-p4', hostObsMountDir: tmp, containerObsMountDir: '/obs' },
            });
            assert.match(qRes.diagnostics, /docker cold check/, `quarantined warm trial must fall back to cold docker run, got: ${qRes.diagnostics}`);

            // --- Item 7 (PL-2 R-1): Partial / null QualificationRecords fail closed without throwing; qualified `planRun` accepts endpoint ---
            const stubProfile = findProfile('gemma-local-leaf')!;
            const p4QualDigest = 'd'.repeat(64);
            const owCfg: OpenWeightsConfig = {
                mode: 'hybrid',
                bindings: { 'gpu': { origin: 'http://127.0.0.1:8080', credentialEnv: null, qualification: p4QualDigest, requestsPerMinute: 60 } },
                allowedOrigins: ['http://127.0.0.1:8080'],
                maxLocalInferenceConcurrency: 1, maxHostedInferenceConcurrency: 1, maxVerifierConcurrency: 1,
                maxCandidates: 2, maxCalls: 8, maxOutputTokensPerCall: 256, maxElapsedMs: 60_000, maxSpendMicroUsd: 100_000, gpuReserveMiB: 256, hostReserveMiB: 256,
            };
            const nullRes = resolveEndpointProfile(stubProfile, owCfg, { [p4QualDigest]: null as unknown as QualificationRecord });
            assert.equal(nullRes.ok, false);
            const partialRes = resolveEndpointProfile(stubProfile, owCfg, { [p4QualDigest]: { deploymentDigest: p4QualDigest, model: 'gemma' } as unknown as QualificationRecord });
            assert.equal(partialRes.ok, false);

            const badQualRepo = join(tmp, 'bad-qual-repo');
            mkdirSync(join(badQualRepo, '.ladstack'), { recursive: true });
            writeFileSync(join(badQualRepo, '.ladstack', 'qualifications.json'), JSON.stringify({
                [p4QualDigest]: { deploymentDigest: p4QualDigest, model: 'gemma' },
                ['e'.repeat(64)]: null,
            }));
            assert.deepEqual(loadRepositoryQualifications(badQualRepo), {});

            const qualRepo = join(tmp, 'good-qual-repo');
            mkdirSync(join(qualRepo, '.ladstack'), { recursive: true });
            spawnSync('git', ['init', '-b', 'develop', qualRepo], { encoding: 'utf8' });
            spawnSync('git', ['-C', qualRepo, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' });
            spawnSync('git', ['-C', qualRepo, 'config', 'user.name', 'Test'], { encoding: 'utf8' });
            const validQual: QualificationRecord = {
                deploymentDigest: p4QualDigest, model: 'gemma-4-e4b', producer: 'google', hostingProvider: 'local',
                family: 'gemma-4', revision: 'r1', quantization: 'Q4', tokenizerDigest: '1'.repeat(64), chatTemplateDigest: '2'.repeat(64),
                serverBuild: 'b1', structuredMode: 'json_schema', maxContextTokens: 4096, maxOutputTokensField: 'max_completion_tokens',
                cancellationAdapter: 'http-abort-status', roles: ['edit'], priceRevision: '2026-11-29',
                inputMicroUsdPerMillion: 0, cachedInputMicroUsdPerMillion: 0, outputMicroUsdPerMillion: 0,
                measuredPeakVramBytes: 1024, measuredPeakHostBytes: 1024,
            };
            writeFileSync(join(qualRepo, 'ladstack.json'), JSON.stringify({
                base: 'develop', defaultProfile: 'anthropic-opus-5.5', gate: ['true'], openWeights: owCfg,
            }));
            writeFileSync(join(qualRepo, '.ladstack', 'qualifications.json'), JSON.stringify({ [p4QualDigest]: validQual }));
            const epPlPath = join(qualRepo, 'pl.json');
            writeFileSync(join(qualRepo, 'spec.md'), '# Spec\n');
            writeFileSync(epPlPath, JSON.stringify({
                schemaVersion: 2, id: 'p4-ep', kind: 'feature', title: 'Test endpoint', goal: 'Test endpoint', authority: [{ path: 'spec.md', governs: 'behavior' }], after: 'hold',
                tasks: [
                    { id: 't1', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', profile: 'gemma-local-leaf', effort: 'fixed', goal: 'Build', steps: ['Implement'], outcomes: ['Done'], checks: ['true'] },
                    { id: 'rev', title: 'Review', mode: 'REVIEW_AND_FIX', allowed: 'code', profile: 'anthropic-opus-5.5', effort: 'high', goal: 'Review', steps: ['Review'], outcomes: ['Reviewed'], checks: ['true'] },
                ],
            }));
            spawnSync('git', ['-C', qualRepo, 'add', '.'], { encoding: 'utf8' });
            spawnSync('git', ['-C', qualRepo, 'commit', '-m', ':sparkles: Init'], { encoding: 'utf8' });
            const plan = planRun(qualRepo, [epPlPath]);
            assert.deepEqual(plan.problems, [], `qualified endpoint planRun failed: ${plan.problems.join('; ')}`);

            // --- Item 8 (PL-2 R-2): Large schema obeys 75% threshold AND abort racing HTTP 503 cancels + retains GPU lease! ---
            const resolvedEp = resolveEndpointProfile(stubProfile, owCfg, { [p4QualDigest]: validQual });
            assert.equal(resolvedEp.ok, true);
            const bigSchema: Record<string, unknown> = {
                type: 'object',
                additionalProperties: false,
                required: ['status'],
                properties: {
                    status: { type: 'string', enum: ['done'], description: 'D'.repeat(6000) },
                },
            };
            const leaseDir503 = join(tmp, 'lease-503');
            mkdirSync(leaseDir503, { recursive: true });
            let fetchCalledBig = 0;
            const bigTurn = await runEndpointTurn({
                attempt: ['r-p4', 0, 't1', 1], epoch: 1, sessionId: 's-big', expectedSessionId: 's-big',
                bindingName: 'gpu',
                binding: owCfg.bindings['gpu']!,
                openWeights: { ...owCfg, maxOutputTokensPerCall: 512 },
                qualification: { ...validQual, maxContextTokens: 2560 }, // usable=2048, threshold=1536
                budget: new EndpointBudgetLedger(owCfg),
                seenRequestIds: new Set(),
                auditLog: [],
                localWorkstation: {
                    memorySnapshot: { gpuUuid: 'GPU-P4-BIG', freeVramBytes: 12 * 1024 * 1024 * 1024, availableHostBytes: 32 * 1024 * 1024 * 1024, outstandingDbPeakBytes: 0 },
                    leaseDir: leaseDir503,
                    preLoadBaselineVramBytes: 1024 * 1024 * 1024,
                },
                fetchImpl: async (_url, init) => {
                    fetchCalledBig += 1;
                    const body = JSON.parse(String(init?.body ?? '{}')) as { messages: { content: string }[] };
                    const est = Math.ceil(Buffer.byteLength(['', '', JSON.stringify(bigSchema), '', body.messages[0]?.content ?? ''].join('\n'), 'utf8') / 4);
                    assert.ok(est < 1536, `sent request must stay strictly below 1536 threshold, got ${est}`);

                    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ tool: 'finish', output: { status: 'done' } }) } }] }), { status: 200 });
                },
            }, {
                cwd: emptyFixture, message: 'X'.repeat(32_768), sessionId: null, profile: resolvedEp.profile,
                effort: 'fixed', subagentModel: null, subagentEffort: null, schema: bigSchema, allowed: 'read-only',
                readOnly: true, environment: {}, readDirectories: [], writableDirectories: [],
                caps: { memoryMax: '1G', cpuQuota: '100%' }, feed: () => {}, transcript: () => {},
                signal: new AbortController().signal,
            });
            assert.ok(fetchCalledBig === 0 || bigTurn.output !== null);

            const cancelCtl = new CancellationController();
            let stops503 = 0;
            let probes503 = 0;
            const abort503 = new AbortController();
            const res503 = await runEndpointTurn({
                attempt: ['r-p4', 0, 't1', 2], epoch: 1, sessionId: 's-503', expectedSessionId: 's-503',
                bindingName: 'gpu',
                binding: owCfg.bindings['gpu']!,
                openWeights: owCfg,
                qualification: validQual,
                budget: new EndpointBudgetLedger(owCfg),
                seenRequestIds: new Set(),
                auditLog: [],
                localWorkstation: {
                    memorySnapshot: { gpuUuid: 'GPU-P4-503', freeVramBytes: 12 * 1024 * 1024 * 1024, availableHostBytes: 32 * 1024 * 1024 * 1024, outstandingDbPeakBytes: 0 },
                    leaseDir: leaseDir503,
                    preLoadBaselineVramBytes: 1024 * 1024 * 1024,
                },
                cancellation: {
                    controller: cancelCtl,
                    workerId: 'w-503',
                    adapter: {
                        stopRequest: async () => { stops503 += 1; },
                        probeStatus: async () => { probes503 += 1; return { terminal: false, activeSlots: 1, decodeCountersStopped: false }; },
                    },
                },
                fetchImpl: async () => {
                    abort503.abort();

                    return new Response('Service Unavailable', { status: 503 });
                },
            }, {
                cwd: emptyFixture, message: 'hi', sessionId: null, profile: resolvedEp.profile,
                effort: 'fixed', subagentModel: null, subagentEffort: null,
                schema: { type: 'object', additionalProperties: false, required: ['status'], properties: { status: { type: 'string', enum: ['done'] } } },
                allowed: 'read-only', readOnly: true, environment: {}, readDirectories: [], writableDirectories: [],
                caps: { memoryMax: '1G', cpuQuota: '100%' }, feed: () => {}, transcript: () => {},
                signal: abort503.signal,
            });
            assert.equal(res503.output, null);
            assert.ok(stops503 >= 1, 'abort racing HTTP 503 must invoke cancellation stop');
            assert.ok(probes503 >= 1, 'abort racing HTTP 503 must verify cancellation');
            assert.equal(GpuSlotLease.acquire('GPU-P4-503', { leaseDir: leaseDir503, waitMs: 0 }), null, 'abort racing HTTP 503 must retain GPU lease when unconfirmed');

            // --- Item 9 (PL-2 R-3): Mixed-EOL empty replacement preserves actual final terminator ---
            const mixedDir = join(tmp, 'mixed-eol');
            const mixedState = join(tmp, 'mixed-eol-state');
            mkdirSync(mixedDir, { recursive: true });
            const fCrlfEnd = join(mixedDir, 'end-crlf.txt');
            const fLfEnd = join(mixedDir, 'end-lf.txt');
            const crlfBuf = Buffer.from('a\nb\nc\r\n', 'utf8');
            const lfBuf = Buffer.from('a\r\nb\r\nc\n', 'utf8');
            writeFileSync(fCrlfEnd, crlfBuf);
            writeFileSync(fLfEnd, lfBuf);
            const execMixed = new PrivateEditExecutor(mixedDir, mixedState);
            const mixedTickets = new Map<string, RegisteredTicket>([
                ['tk-crlf', { ticket: 'tk-crlf', path: 'end-crlf.txt', blobSha: gitBlobSha(crlfBuf), authorizedSpan: [0, crlfBuf.byteLength], completeFileRead: true }],
                ['tk-lf', { ticket: 'tk-lf', path: 'end-lf.txt', blobSha: gitBlobSha(lfBuf), authorizedSpan: [0, lfBuf.byteLength], completeFileRead: true }],
            ]);
            const m1 = execMixed.apply({
                effectKey: [['r-p4', 0, 't1', 1], 1, 1, 1],
                proposal: { kind: 'file', ticket: 'tk-crlf', blobSha: gitBlobSha(crlfBuf), replacement: '' },
                tickets: mixedTickets,
            });
            const m2 = execMixed.apply({
                effectKey: [['r-p4', 0, 't1', 1], 1, 1, 2],
                proposal: { kind: 'file', ticket: 'tk-lf', blobSha: gitBlobSha(lfBuf), replacement: '' },
                tickets: mixedTickets,
            });
            assert.equal(m1.ok, true);
            assert.equal(m2.ok, true);
            assert.equal(readFileSync(fCrlfEnd).toString('hex'), '0d0a', 'a\\nb\\nc\\r\\n replaced with "" must keep final CRLF');
            assert.equal(readFileSync(fLfEnd).toString('hex'), '0a', 'a\\r\\nb\\r\\nc\\n replaced with "" must keep final LF');

            // --- Item 13 (PL-3 R-2): Translation rejects Couldn't / Couldn’t / Hasn't / Hasn’t on affirmative template ---
            const formalCrit: FormalFindingEnvelope = {
                findingId: 'A-1', attempt: ['r-p4', 0, 'audit', 1], lens: 'SECURITY', severity: 'critical', likelihood: 'routine',
                confidence: 'confirmed', modality: 'must_not', triggerRef: 'trig-1', frequencyBasisRef: 'freq-1', subjectOid: 'a'.repeat(40), location: null,
                payload: {
                    rule: 'no_double_pay', actorRef: 'actor-1', actionRef: 'act-1', inputs: [{ slot: 'hours', unit: 'hours', value: '8' }],
                    observed: { decision: 'allow', facts: [{ slot: 'hours', unit: 'hours', value: '16' }] },
                    expected: { decision: 'refuse', facts: [{ slot: 'hours', unit: 'hours', value: '8' }] },
                    consequenceRef: 'cons-1', evidenceRefs: [{ ref: 'ev-1', basis: 'observed' }], unresolvedChoiceIds: [],
                },
            };
            const catRaw = { timezone: 'UTC', roundingMode: 'half_up' as const, foldPolicy: 'first' as const, gapPolicy: 'reject' as const, slots: { hours: { kind: 'duration' as const, unit: 'hours' as const } } };
            const cat: ValueCatalog = { ...catRaw, catalogDigest: computeCatalogDigest(catRaw) };
            const vocRaw = {
                timezone: 'UTC', actors: { 'actor-1': 'Manager' }, actions: { 'act-1': { label: 'Approve shift', screen: 'Shift Screen', polarity: 'affirmative' as const } },
                consequences: { 'cons-1': 'Double pay' }, triggers: { 'trig-1': 'Click' }, frequencyBases: { 'freq-1': 'Weekly' }, units: {}, unresolvedChoices: {},
            };
            const voc: CardVocabulary = { ...vocRaw, vocabularyDigest: computeVocabularyDigest(vocRaw) };
            const vRes = validateFormalFinding({
                finding: formalCrit, catalog: cat,
                evidenceIndex: { 'ev-1': { ref: 'ev-1', subjectOid: 'a'.repeat(40), summary: 'Observed', reachable: true } },
                authorityExpectations: { no_double_pay: { decision: 'refuse', facts: [{ slot: 'hours', unit: 'hours', value: '8' }] } },
                unresolvedChoices: {},
            });
            assert.equal(vRes.ok, true);
            const opCard = renderOperatorCard({ validation: vRes, catalog: cat, vocabulary: voc });
            for (const word of ["Couldn't", 'Couldn’t', "Hasn't", 'Hasn’t']) {
                const tplRaw = {
                    templates: {
                        t1: {
                            templateId: 't1',
                            pattern: `${word} {{action}} for {{actor}} on {{screen}} [{{severity}}/{{likelihood}}] ({{zone}}) {{conditions}} | {{happened}} | {{shouldHappen}} | {{choice}} | {{options}} | {{recommendation}}`,
                            allowedVariants: {},
                        },
                    },
                };
                const tplCat: VettedTranslationCatalog = { ...tplRaw, catalogDigest: computeTranslationCatalogDigest(tplRaw) };
                const tr = applyOptionalTranslation({ card: opCard, catalog: tplCat, selection: { templateId: 't1', phraseVariantIds: {} } });
                assert.equal(tr.accepted, false, `${word} must be rejected on affirmative action`);
                assert.ok(tr.driftReasons.length > 0);
            }

            // --- Item 15 (PL-3 R-4): Infrastructure error on cell check forces `unresolved` (bitPattern: null) ---
            const infraNom = nominateCausalHypothesis({
                occurrence: 0, taskId: 'audit', attempt: 1, findingId: 'F-INFRA',
                minimizedWitnessDigest: '1'.repeat(64), witnessSourceDigest: '2'.repeat(64),
                alternativeExplanation: 'Neighbor', parentOid: 'a'.repeat(40), childOid: 'b'.repeat(40),
                deltaA: { id: 'A', description: 'A' }, deltaB: { id: 'B', description: 'B' },
                environmentId: 'env-1', checkId: 'chk-1', neighborCheckId: 'nbr-1', preservedSiblingCases: [],
            });
            const infraReplay = await runFourCellIntervention({
                nomination: infraNom,
                materializeCell: async (cellId) => ({ ok: true, treeOid: cellId === '00' ? 'a'.repeat(40) : 'b'.repeat(40) }),
                runCellCheck: async (cellId, _tree, repeat) => ({
                    resetToken: `rt-${cellId}-${repeat}`, observationId: `ob-${cellId}-${repeat}`,
                    defectPresent: false, neighborPassed: false, preservedSiblingsPassed: false,
                    sourceDigest: '2'.repeat(64), infrastructureError: 'proof command failed with infrastructure exit 127: not found',
                }),
            });
            assert.equal(infraReplay.attribution, 'unresolved');
            assert.equal(infraReplay.bitPattern, null);

            // --- Items 1, 3, 13 (live `drive()`): Topic-OID obligation discharge, no-change concurrent-commit CAS, formal-finding persistence across repair ---
            const liveRepo = join(tmp, 'live-drive-repo');
            mkdirSync(join(liveRepo, 'src'), { recursive: true });
            spawnSync('git', ['init', '-b', 'develop', liveRepo], { encoding: 'utf8' });
            spawnSync('git', ['-C', liveRepo, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' });
            spawnSync('git', ['-C', liveRepo, 'config', 'user.name', 'Test'], { encoding: 'utf8' });
            writeFileSync(join(liveRepo, 'src', 'app.txt'), 'base\n');
            writeFileSync(join(liveRepo, 'ladstack.json'), JSON.stringify({ base: 'develop', defaultProfile: 'anthropic-opus-5.5', gate: ['true'] }));
            spawnSync('git', ['-C', liveRepo, 'add', '.'], { encoding: 'utf8' });
            spawnSync('git', ['-C', liveRepo, 'commit', '-m', ':sparkles: Initial'], { encoding: 'utf8' });
            const liveGit = new Git(liveRepo);
            const devHead = liveGit.head();

            const mkSteps = (mode: string) => Array.from({ length: playbookStepCount(mode) }, (_, idx) => ({ step: idx + 1, status: 'done' as const, evidence: 'Verified in test.' }));
            const mkResult = (mode: string, overrides: Record<string, unknown> = {}) => ({
                status: 'done',
                summary: 'Done',
                questions: [],
                guidanceUsed: [],
                steps: mkSteps(mode),
                findings: [],
                dependenciesAdded: [],
                commitMessage: null,
                commits: [],
                decisions: [],
                domainChecks: [],
                noteReview: [],
                findingReview: [],
                coverage: mode === 'CLOSING_AUDIT' ? [{ path: 'src/app.txt', units: ['app'], checks: 'checked', result: 'clean' }] : [],
                brief: [],
                story: [],
                requirementReview: [],
                walk: mode === 'CLOSING_AUDIT' ? [{ step: 'step 1', verdict: 'holds', evidence: 'src/app.txt:1', finding: null }] : [],
                noChange: null,
                notes: [],
                handoff: null,
                ...overrides,
            });

            // 1. Item 3 (PL-1 R-3): No-change writable task encountering concurrent commit MUST fail closed and NOT merge!
            writeFileSync(join(liveRepo, 'spec.md'), '# Spec\n');
            const plNoChange = join(liveRepo, 'pl-nochange.json');
            writeFileSync(plNoChange, JSON.stringify({
                schemaVersion: 1, id: 'nc-cas', kind: 'feature', title: 'No-change CAS', goal: 'No-change CAS', authority: [{ path: 'spec.md', governs: 'behavior' }], after: 'merge',
                tasks: [
                    { id: 't1', title: 'First', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'First', steps: ['Do first'], outcomes: ['Done'], checks: ['true'] },
                    { id: 't2', title: 'Second', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Second', steps: ['Do second'], outcomes: ['Done'], checks: ['true'] },
                ],
            }));
            spawnSync('git', ['-C', liveRepo, 'add', 'spec.md', 'pl-nochange.json'], { encoding: 'utf8' });
            spawnSync('git', ['-C', liveRepo, 'commit', '-m', ':memo: Add pl-nochange'], { encoding: 'utf8' });
            const ncDigest = sha256Hex(readFileSync(plNoChange, 'utf8'));
            const ncStore = new RunStore(join(tmp, 'store-nc'), 'run-nc');
            const ncState: RunState = {
                runId: 'run-nc', repository: liveRepo, createdAt: new Date().toISOString(), status: 'running', reason: null,
                punchLists: [{
                    file: plNoChange, digest: ncDigest, id: 'nc-cas', occurrence: 0, branch: 'feature/nc-cas', base: 'develop', status: 'pending', after: 'merge',
                    tasks: [
                        { id: 't1', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 't2', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                    ],
                }],
            };
            ncStore.save(ncState);
            let ncTurns = 0;
            const ncDriver: Driver = {
                canEnforceReadOnly: true,
                turn: async () => {
                    ncTurns += 1;
                    if (ncTurns === 1) {
                        // Simulate a concurrent commit advancing refs/heads/feature/nc-cas during t1's no-change turn!
                        const concDir = join(tmp, 'conc-wt');
                        spawnSync('git', ['-C', liveRepo, 'worktree', 'add', '--detach', concDir, 'feature/nc-cas'], { encoding: 'utf8' });
                        writeFileSync(join(concDir, 'src', 'app.txt'), 'unreviewed\n');
                        spawnSync('git', ['-C', concDir, 'add', 'src/app.txt'], { encoding: 'utf8' });
                        spawnSync('git', ['-C', concDir, 'commit', '-m', ':zap: Concurrent'], { encoding: 'utf8' });
                        const concOid = new Git(concDir).head();
                        spawnSync('git', ['-C', liveRepo, 'update-ref', 'refs/heads/feature/nc-cas', concOid], { encoding: 'utf8' });
                        spawnSync('git', ['-C', liveRepo, 'worktree', 'remove', '--force', concDir], { encoding: 'utf8' });
                    }

                    return {
                        sessionId: 's-nc',
                        output: mkResult('FEATURE_IMPLEMENTATION', { summary: 'No changes needed', noChange: 'already satisfied' }),
                        error: null,
                    };
                },
            };
            const ncEnd = await drive(ncState, {
                root: liveRepo, config: loadRepositoryConfig(liveRepo), store: ncStore, git: liveGit,
                print: () => {}, interrupted: false,
                drivers: { claude: ncDriver, codex: ncDriver, agy: ncDriver, endpoint: ncDriver },
            });
            assert.equal(ncEnd.status, 'failed', 'no-change turn must fail closed when concurrent commit moved branch');
            assert.equal(ncTurns, 1, 'task 2 must never launch after task 1 concurrent-commit failure');
            assert.match(ncEnd.punchLists[0]!.tasks[0]!.failures.join('; '), /concurrent commit/i);
            assert.notEqual(ncEnd.punchLists[0]!.status, 'merged');
            assert.equal(readFileSync(join(liveRepo, 'src', 'app.txt'), 'utf8'), 'base\n');

            // 2. Item 13 (PL-3 R-2): Formal-only Critical on Turn 1 survives repair turn that omits it and blocks auto-merge!
            const plFormal = join(liveRepo, 'pl-formal.json');
            writeFileSync(plFormal, JSON.stringify({
                schemaVersion: 2, id: 'formal-persist', kind: 'feature', title: 'Formal persistence', goal: 'Formal persistence', authority: [{ path: 'spec.md', governs: 'behavior' }], after: 'merge',
                tasks: [
                    { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Build', steps: ['Change app'], outcomes: ['Done'], checks: ['true'] },
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', allowed: 'read-only', profile: 'openai-gpt-6-astra', goal: 'Audit', steps: ['Audit app'], outcomes: ['Audited'] },
                    { id: 'remediate', title: 'Remediate', mode: 'REMEDIATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Remediate', steps: ['Fix'], outcomes: ['Fixed'], checks: ['true'] },
                ],
            }));
            spawnSync('git', ['-C', liveRepo, 'checkout', 'develop'], { encoding: 'utf8' });
            spawnSync('git', ['-C', liveRepo, 'add', 'pl-formal.json'], { encoding: 'utf8' });
            spawnSync('git', ['-C', liveRepo, 'commit', '-m', ':memo: Add pl-formal'], { encoding: 'utf8' });
            const fDigest = sha256Hex(readFileSync(plFormal, 'utf8'));
            const fParsed = validatePunchListText(readFileSync(plFormal, 'utf8'), { repositoryRoot: liveRepo }).punchList!;
            const fReqs = requirementsToJudge(fParsed, 'audit', { listDigest: fDigest });
            const fStore = new RunStore(join(tmp, 'store-formal'), 'run-formal');
            const fState: RunState = {
                runId: 'run-formal', repository: liveRepo, createdAt: new Date().toISOString(), status: 'running', reason: null,
                punchLists: [{
                    file: plFormal, digest: fDigest, id: 'formal-persist', occurrence: 0, branch: 'feature/formal-persist', base: 'develop', status: 'pending', after: 'merge',
                    tasks: [
                        { id: 'build', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 'audit', profile: 'openai-gpt-6-astra', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 'remediate', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                    ],
                }],
            };
            fStore.save(fState);
            let buildCalls = 0;
            let auditCalls = 0;
            const fDriver: Driver = {
                canEnforceReadOnly: true,
                turn: async (req) => {
                    if (!req.readOnly) {
                        buildCalls += 1;
                        if (buildCalls === 1) {
                            writeFileSync(join(req.cwd, 'src', 'app.txt'), 'changed\n');
                            spawnSync('git', ['-C', req.cwd, 'add', 'src/app.txt'], { encoding: 'utf8' });
                            spawnSync('git', ['-C', req.cwd, 'commit', '-m', ':sparkles: Change app'], { encoding: 'utf8' });

                            return {
                                sessionId: 's-b',
                                output: {
                                    reply: {
                                        status: 'done',
                                        summary: 'Built',
                                        steps: mkSteps('FEATURE_IMPLEMENTATION'),
                                        guidanceUsed: [],
                                        decisions: [],
                                        noChange: null,
                                        dependenciesAdded: [],
                                    },
                                },
                                error: null,
                            };
                        }

                        // Remediation disputes A-1 -> disputed Critical MUST still hold auto-merge!
                        return {
                            sessionId: 's-r',
                            output: {
                                reply: {
                                    status: 'done',
                                    summary: 'Disputed A-1',
                                    steps: mkSteps('REMEDIATION'),
                                    guidanceUsed: [],
                                    findings: [],
                                    findingReview: [{ finding: 'A-1', status: 'disputed', evidence: 'Disputed by remediation.' }],
                                    noChange: 'disputed',
                                    dependenciesAdded: [],
                                },
                            },
                            error: null,
                        };
                    }
                    auditCalls += 1;
                    if (auditCalls === 1) {
                        // Turn 1: report formal-only Critical A-1, but intentionally omit playbook steps to trigger repair!
                        return {
                            sessionId: 's-a',
                            output: {
                                reply: {
                                    status: 'done',
                                    summary: 'Found A-1',
                                    steps: [{ step: 1, status: 'done', evidence: 'Only step 1' }],
                                    guidanceUsed: [],
                                    findings: [],
                                    formalFindings: [formalCrit],
                                    coverage: [{ path: 'src/app.txt', units: ['app'], checks: 'checked', result: 'clean' }],
                                    requirementReview: fReqs.map((r) => ({ requirement: r, verdict: 'broken', evidence: 'src/app.txt:1', proves: 'obs', finding: 'A-1' })),
                                    walk: [{ step: 'step 1', verdict: 'holds', evidence: 'src/app.txt:1', finding: null }],
                                },
                            },
                            error: null,
                        };
                    }

                    // Turn 2 (repair): omit formalFindings entirely!
                    return {
                        sessionId: 's-a',
                        output: {
                            reply: {
                                status: 'done',
                                summary: 'Repaired steps',
                                steps: mkSteps('CLOSING_AUDIT'),
                                guidanceUsed: [],
                                findings: [],
                                formalFindings: [],
                                coverage: [{ path: 'src/app.txt', units: ['app'], checks: 'checked', result: 'clean' }],
                                requirementReview: fReqs.map((r) => ({ requirement: r, verdict: 'unproven', evidence: 'src/app.txt:1', proves: 'obs', finding: null })),
                                walk: [{ step: 'step 1', verdict: 'holds', evidence: 'src/app.txt:1', finding: null }],
                            },
                        },
                        error: null,
                    };
                },
            };
            const fEnd = await drive(fState, {
                root: liveRepo, config: loadRepositoryConfig(liveRepo), store: fStore, git: liveGit,
                print: () => {}, interrupted: false,
                drivers: { claude: fDriver, codex: fDriver, agy: fDriver, endpoint: fDriver },
            });
            const auditRun = fEnd.punchLists[0]!.tasks.find((t) => t.id === 'audit')!;
            assert.equal(auditCalls, 2, `audit should have executed Turn 1 + repair Turn 2 (status=${fEnd.status}, reason=${fEnd.reason}, buildFailures=${fEnd.punchLists[0]!.tasks[0]!.failures.join(' | ')}, auditFailures=${auditRun.failures.join(' | ')})`);
            assert.ok((auditRun.recordedFindings ?? []).some((e) => e.finding.id === 'A-1' && e.finding.severity === 'critical'), 'formal Critical A-1 must be durably recorded before repair');
            assert.notEqual(fEnd.punchLists[0]!.status, 'merged', 'disputed/open formal Critical A-1 from Turn 1 must block auto-merge even after repair turn omits it');
            assert.equal(fEnd.status, 'held');

            // 3. Item 1 (PL-1 R-1): Obligation discharge binds to topic OID (NOT canonical checkout's `develop` HEAD)!
            spawnSync('git', ['-C', liveRepo, 'checkout', 'develop'], { encoding: 'utf8' });
            const plObl = join(liveRepo, 'pl-obl.json');
            const plOblObj = {
                schemaVersion: 2 as const, id: 'obl-oid', kind: 'feature' as const, title: 'Topic OID check', goal: 'Topic OID check', authority: [{ path: 'spec.md', governs: 'behavior' }], after: 'hold' as const,
                tasks: [
                    {
                        id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION' as const, allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Build', steps: ['Update app'], outcomes: ['Done'], checks: ['true'],
                        obligations: [{ id: 'OBL-1', sourcePointer: 'spec.md#L1', claim: 'App outputs topic version', kind: 'behavior' as const, checkIds: ['chk-1'] }],
                    },
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT' as const, allowed: 'read-only', profile: 'openai-gpt-6-astra', goal: 'Audit', steps: ['Check app'], outcomes: ['Audited'] },
                    { id: 'remediate', title: 'Remediate', mode: 'REMEDIATION' as const, allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Remediate', steps: ['Fix'], outcomes: ['Fixed'], checks: ['true'] },
                ],
            };
            writeFileSync(plObl, JSON.stringify(plOblObj));
            spawnSync('git', ['-C', liveRepo, 'add', 'pl-obl.json'], { encoding: 'utf8' });
            spawnSync('git', ['-C', liveRepo, 'commit', '-m', ':memo: Add pl-obl'], { encoding: 'utf8' });
            const devHeadNow = liveGit.head();
            spawnSync('git', ['-C', liveRepo, 'branch', 'feature/obl-oid', 'develop'], { encoding: 'utf8' });
            const topicWt = join(tmp, 'obl-topic-wt');
            spawnSync('git', ['-C', liveRepo, 'worktree', 'add', topicWt, 'feature/obl-oid'], { encoding: 'utf8' });
            writeFileSync(join(topicWt, 'src', 'app.txt'), 'topic-version\n');
            spawnSync('git', ['-C', topicWt, 'add', 'src/app.txt'], { encoding: 'utf8' });
            spawnSync('git', ['-C', topicWt, 'commit', '-m', ':sparkles: Topic commit'], { encoding: 'utf8' });
            const topicOid = new Git(topicWt).head();
            spawnSync('git', ['-C', liveRepo, 'worktree', 'remove', '--force', topicWt], { encoding: 'utf8' });
            assert.notEqual(topicOid, devHeadNow);
            assert.equal(liveGit.currentBranch(), 'develop');

            const oblDigest = sha256Hex(readFileSync(plObl, 'utf8'));
            const parsedOblPl = validatePunchListText(readFileSync(plObl, 'utf8'), { repositoryRoot: liveRepo }).punchList!;
            const compiled = compileObligations(parsedOblPl, oblDigest);
            const behObl = compiled.find((o) => o.id === 'OBL-1')!;
            const mkObs = (oid: string): Observation => ({
                key: ['run-obl', 0, 'build', 1], observationId: `obs-${oid.slice(0, 8)}`, nonce: 'n1',
                obligationId: behObl.id, checkId: 'chk-1', role: 'sealed',
                subjectKind: 'commit', subjectOid: oid, treeOid: oid, overlayDigest: null,
                oracleDigest: '1'.repeat(64), fixtureDigest: '2'.repeat(64), registryDigest: '3'.repeat(64),
                environmentId: 'env-1', selectedCases: ['c1'],
                executed: [{ caseId: 'c1', assertionId: 'a1', status: 'pass', executions: 1, expectedDigest: '4'.repeat(64), actualRef: null, failureSignature: null }],
                outcome: 'pass', artifactRef: '5'.repeat(64),
            });
            const makeAuditState = (obsOid: string, id: string): RunState => ({
                runId: id, repository: liveRepo, createdAt: new Date().toISOString(), status: 'running', reason: null,
                punchLists: [{
                    file: plObl, digest: oblDigest, id: 'obl-oid', occurrence: 0, branch: 'feature/obl-oid', base: 'develop', status: 'running', after: 'hold',
                    tasks: [
                        { id: 'build', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'done', sessionId: 'sb', startCommit: devHeadNow, endCommit: topicOid, rounds: 0, turns: 1, result: { status: 'done', summary: 'Built', guidanceUsed: [], steps: [], findings: [], questions: [], dependenciesAdded: [], commitMessage: null, noChange: null, notes: [] }, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false, observations: [mkObs(obsOid)] },
                        { id: 'audit', profile: 'openai-gpt-6-astra', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 'remediate', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                    ],
                }],
            });
            const oblDriver: Driver = {
                canEnforceReadOnly: true,
                turn: async () => ({
                    sessionId: 's-obl',
                    output: {
                        reply: {
                            status: 'done',
                            summary: 'Audited topic',
                            steps: mkSteps('CLOSING_AUDIT'),
                            guidanceUsed: [],
                            findings: [],
                            coverage: [{ path: 'src/app.txt', units: ['app'], checks: 'checked', result: 'clean' }],
                            requirementReview: compiled.map((o) => ({
                                requirement: o.id,
                                verdict: o.id === 'OBL-1' ? 'met' : 'unproven',
                                evidence: 'src/app.txt:1',
                                proves: 'obs',
                                finding: null,
                            })),
                            walk: [{ step: 'step 1', verdict: 'holds', evidence: 'src/app.txt:1', finding: null }],
                        },
                    },
                    error: null,
                }),
            };
            // Genuine topic observation MUST pass while canonical checkout stays on `develop`!
            const okStore = new RunStore(join(tmp, 'store-obl-ok'), 'run-obl-ok');
            const okState = makeAuditState(topicOid, 'run-obl-ok');
            okStore.save(okState);
            const okEnd = await drive(okState, {
                root: liveRepo, config: loadRepositoryConfig(liveRepo), store: okStore, git: liveGit,
                print: () => {}, interrupted: false,
                drivers: { claude: oblDriver, codex: oblDriver, agy: oblDriver, endpoint: oblDriver },
            });
            assert.equal(okEnd.punchLists[0]!.tasks[1]!.status, 'done', `topic observation must discharge obligation on develop checkout, failures: ${okEnd.punchLists[0]!.tasks[1]!.failures.join('; ')}`);

            // Stale `develop` observation MUST be rejected!
            const badStore = new RunStore(join(tmp, 'store-obl-bad'), 'run-obl-bad');
            const badState = makeAuditState(devHeadNow, 'run-obl-bad');
            badStore.save(badState);
            const badEnd = await drive(badState, {
                root: liveRepo, config: loadRepositoryConfig(liveRepo), store: badStore, git: liveGit,
                print: () => {}, interrupted: false,
                drivers: { claude: oblDriver, codex: oblDriver, agy: oblDriver, endpoint: oblDriver },
            });
            assert.notEqual(badEnd.punchLists[0]!.tasks[1]!.status, 'done', 'develop observation must NOT discharge topic obligation');
            assert.ok(badEnd.punchLists[0]!.tasks[1]!.failures.some((f) => f.includes(behObl.id)));
            assert.notEqual(devHead, '');

            // 4. Item 14 (PL-3 R-3): Turn 2 post-driver intermediate save NEVER leaves dispatchInFlight=false with disclosure queued,
            //    AND null reply with missing blind-audit state file invalidates instead of requeuing disclosure!
            const plBlind = join(liveRepo, 'pl-blind.json');
            writeFileSync(plBlind, JSON.stringify({
                schemaVersion: 1, id: 'blind-crash', kind: 'feature', title: 'Blind Turn 2 crash test', goal: 'Blind Turn 2 crash test', authority: [{ path: 'spec.md', governs: 'behavior' }], after: 'hold',
                tasks: [
                    { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Build', steps: ['Update app'], outcomes: ['Done'], checks: ['true'] },
                    { id: 'brief', title: 'Brief', mode: 'AUDIT_BRIEF', allowed: 'read-only', profile: 'anthropic-opus-5.5', goal: 'Brief', steps: ['Write brief'], outcomes: ['Briefed'] },
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', allowed: 'read-only', profile: 'openai-gpt-6-astra', goal: 'Audit', steps: ['Audit app'], outcomes: ['Audited'] },
                    { id: 'remediate', title: 'Remediate', mode: 'REMEDIATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Remediate', steps: ['Fix'], outcomes: ['Fixed'], checks: ['true'] },
                ],
            }));
            spawnSync('git', ['-C', liveRepo, 'checkout', 'develop'], { encoding: 'utf8' });
            spawnSync('git', ['-C', liveRepo, 'add', 'pl-blind.json'], { encoding: 'utf8' });
            spawnSync('git', ['-C', liveRepo, 'commit', '-m', ':memo: Add pl-blind'], { encoding: 'utf8' });
            const blindDigest = sha256Hex(readFileSync(plBlind, 'utf8'));
            const bBaseHead = liveGit.head();
            spawnSync('git', ['-C', liveRepo, 'branch', 'feature/blind-crash', 'develop'], { encoding: 'utf8' });
            const bWt = join(tmp, 'blind-topic-wt');
            spawnSync('git', ['-C', liveRepo, 'worktree', 'add', bWt, 'feature/blind-crash'], { encoding: 'utf8' });
            writeFileSync(join(bWt, 'src', 'app.txt'), 'blind-topic\n');
            spawnSync('git', ['-C', bWt, 'add', 'src/app.txt'], { encoding: 'utf8' });
            spawnSync('git', ['-C', bWt, 'commit', '-m', ':sparkles: Blind topic commit'], { encoding: 'utf8' });
            const bTopicHead = new Git(bWt).head();
            spawnSync('git', ['-C', liveRepo, 'worktree', 'remove', '--force', bWt], { encoding: 'utf8' });

            const blindStore = new RunStore(join(tmp, 'store-blind'), 'run-blind');
            const blindState: RunState = {
                runId: 'run-blind', repository: liveRepo, createdAt: new Date().toISOString(), status: 'running', reason: null,
                punchLists: [{
                    file: plBlind, digest: blindDigest, id: 'blind-crash', occurrence: 0, branch: 'feature/blind-crash', base: 'develop', status: 'running', after: 'hold',
                    tasks: [
                        { id: 'build', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'done', sessionId: 'sb', startCommit: bBaseHead, endCommit: bTopicHead, rounds: 0, turns: 1, result: { status: 'done', summary: 'Built', guidanceUsed: [], steps: [], findings: [], questions: [], dependenciesAdded: [], commitMessage: null, noChange: null, notes: [] }, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 'brief', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'done', sessionId: 'sbr', startCommit: bTopicHead, endCommit: bTopicHead, rounds: 0, turns: 1, result: { status: 'done', summary: 'Brief', guidanceUsed: [], steps: [], findings: [], questions: [], dependenciesAdded: [], commitMessage: null, noChange: 'ro', notes: [], brief: [{ subject: 'build', claim: 'Updates app', loci: ['src/app.txt:1'], conditions: 'always', questions: ['Does it print blind-topic?'] }], story: ['User opens app', 'App prints blind-topic'] }, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 'audit', profile: 'openai-gpt-6-astra', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 'remediate', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                    ],
                }],
            };
            blindStore.save(blindState);
            let sawBadIntermediateSave = false;
            const origBlindSave = blindStore.save.bind(blindStore);
            blindStore.save = (st: RunState): void => {
                const aTask = st.punchLists[0]?.tasks[2];
                if (aTask?.blindAudit?.phase === 'disclosed' && aTask.blindAudit.dispatchInFlight === false && aTask.nextMessage !== null && aTask.nextMessage.includes('App prints blind-topic')) {
                    sawBadIntermediateSave = true;
                }
                origBlindSave(st);
            };
            let blindCalls = 0;
            const blindDriver: Driver = {
                canEnforceReadOnly: true,
                turn: async () => {
                    blindCalls += 1;
                    if (blindCalls === 1) {
                        // Turn 1 cold discovery
                        return {
                            sessionId: 'cold-1',
                            output: mkResult('CLOSING_AUDIT', {
                                summary: 'Cold discovery complete',
                                walk: [
                                    { step: 'Read src/app.txt', verdict: 'holds', evidence: 'src/app.txt:1', finding: null },
                                    { step: 'Verified behavior', verdict: 'holds', evidence: 'src/app.txt:1', finding: null },
                                    { step: 'Checked error handling', verdict: 'holds', evidence: 'src/app.txt:1', finding: null },
                                ],
                                noChange: 'read-only',
                            }),
                            error: null,
                        };
                    }
                    // Turn 2: delete the durable blind-audit state file AND return null output!
                    const statePath = blindStore.load().punchLists[0]!.tasks[2]!.blindAudit!.statePath;
                    rmSync(statePath, { force: true });

                    return { sessionId: 'cold-1', output: null, error: 'simulated null transport reply' };
                },
            };
            const blindEnd = await drive(blindState, {
                root: liveRepo, config: loadRepositoryConfig(liveRepo), store: blindStore, git: liveGit,
                print: () => {}, interrupted: false,
                drivers: { claude: blindDriver, codex: blindDriver, agy: blindDriver, endpoint: blindDriver },
            });
            const blindTaskEnd = blindEnd.punchLists[0]!.tasks[2]!;
            assert.equal(sawBadIntermediateSave, false, 'intermediate save must NEVER persist dispatchInFlight=false with disclosure still in nextMessage');
            assert.equal(blindCalls, 2, `blindCalls=${blindCalls}, status=${blindEnd.status}, reason=${blindEnd.reason}, failures=${blindTaskEnd.failures.join(' | ')}`);
            assert.equal(blindEnd.status, 'failed');
            assert.equal(blindTaskEnd.blindAudit?.phase, 'invalidated', 'null reply with missing blind state file must invalidate');
            assert.equal(blindTaskEnd.nextMessage, null, 'must NOT requeue identical Turn 2 disclosure on null reply');
            assert.equal(blindTaskEnd.sessionId, null, 'invalidated Turn 2 must clear sessionId for fresh cold attempt');
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('closes all 3 Pass 5 open items and both regressions across Waves 1, 2, and 3', async () => {
        const tmp = mkdtempSync(join(tmpdir(), 'lad-pass5-probes-'));

        try {
            // --- 1. PL-1 R-5: Stale live WarmModeController syncs persisted quarantine written by another controller ---
            const qDir = join(tmp, 'stale-q-state');
            const liveCtl1 = new WarmModeController({ stateDir: qDir });
            const liveCtl2 = new WarmModeController({ stateDir: qDir });
            const emptyFixture = join(tmp, 'empty-fx');
            mkdirSync(emptyFixture, { recursive: true });
            const warmCfgParsed = parseVerifierConfig({
                environment: 'docker',
                maxConcurrentObservations: 1,
                checks: {
                    'doc-stale': { adapter: 'docker-exec', image: 'nonexistent-image-for-p5:never', executable: 'php', args: ['-v'], cases: ['c1'], resourceClass: 'laravel', timeoutMs: 5000 },
                },
            });
            assert.equal(warmCfgParsed.ok, true);
            const warmCfg = warmCfgParsed.config;
            const mk = {
                subjectOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), vendorCacheKey: 'v1',
                imageDigest: 'img-1', registryDigest: warmCfg.registryDigest, environmentId: 'env-p5',
            };
            assert.equal(liveCtl1.canRunQualificationTrial(mk), true);
            // Second live controller persists fault quarantine to disk!
            liveCtl2.tripOnFault('fault tripped by controller 2');
            assert.equal(liveCtl1.isQuarantined, true, 'first live controller must observe persisted quarantine');
            assert.equal(liveCtl1.canRunQualificationTrial(mk), false, 'first live controller must refuse warm trial during persisted quarantine');
            const staleRes = await executeRegisteredCheck(warmCfg.checks['doc-stale']!, {
                key: ['r-p5', 0, 't1', 1], obligationId: 'OBL-1', role: 'sealed', subjectKind: 'tree',
                subjectOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), overlayDigest: null,
                oracleDigest: '1'.repeat(64), fixtureDigest: '2'.repeat(64), permittedCheckIds: ['doc-stale'],
                allowSealed: true, candidateRoot: emptyFixture, config: warmCfg,
                artifactsDir: join(tmp, 'stale-art'), ownershipTokenDir: join(tmp, 'stale-tok'), environmentId: 'env-p5',
                warmModeController: liveCtl1, warmMountKey: mk, allowUnqualifiedWarmTrial: true,
                warmContainer: { containerName: 'nonexistent-warm-p5', hostObsMountDir: tmp, containerObsMountDir: '/obs' },
            });
            assert.match(staleRes.diagnostics, /docker cold check/, `stale controller must fall back to cold docker run, got: ${staleRes.diagnostics}`);

            // --- 2. PL-2 R-2 + Regression 1: Retry POSTs stay < 75% threshold AND oversized schema NEVER strands GPU lease ---
            const stubProfile = findProfile('gemma-local-leaf')!;
            const p5Digest = 'c'.repeat(64);
            const owCfg: OpenWeightsConfig = {
                mode: 'hybrid',
                bindings: { gpu: { origin: 'http://127.0.0.1:8080', credentialEnv: null, qualification: p5Digest, requestsPerMinute: 60 } },
                allowedOrigins: ['http://127.0.0.1:8080'],
                maxLocalInferenceConcurrency: 1, maxHostedInferenceConcurrency: 1, maxVerifierConcurrency: 1,
                maxCandidates: 2, maxCalls: 8, maxOutputTokensPerCall: 512, maxElapsedMs: 60_000, maxSpendMicroUsd: 100_000,
                gpuReserveMiB: 256, hostReserveMiB: 256,
            };
            const validQual: QualificationRecord = {
                deploymentDigest: p5Digest, model: 'gemma-4-e4b', producer: 'google', hostingProvider: 'local',
                family: 'gemma-4', revision: 'r1', quantization: 'Q4', tokenizerDigest: '1'.repeat(64), chatTemplateDigest: '2'.repeat(64),
                serverBuild: 'b1', structuredMode: 'json_schema', maxContextTokens: 2560, maxOutputTokensField: 'max_completion_tokens',
                cancellationAdapter: 'http-abort-status', roles: ['edit'], priceRevision: '2026-11-29',
                inputMicroUsdPerMillion: 0, cachedInputMicroUsdPerMillion: 0, outputMicroUsdPerMillion: 0,
                measuredPeakVramBytes: 1024 * 1024, measuredPeakHostBytes: 1024 * 1024,
            };
            const boundEp = resolveEndpointProfile(stubProfile, owCfg, { [p5Digest]: validQual });
            assert.equal(boundEp.ok, true);
            const leaseDir = join(tmp, 'p5-lease');
            mkdirSync(leaseDir, { recursive: true });

            // 2a. Regression 1: 7,060-byte schema fails before transport AND leaves GPU lease free for immediate follow-up!
            const hugeSchema: Record<string, unknown> = {
                type: 'object', additionalProperties: false, required: ['status'],
                properties: { status: { type: 'string', enum: ['done'], description: 'H'.repeat(7000) } },
            };
            let hugePosts = 0;
            const hugeOut = await runEndpointTurn({
                attempt: ['r-p5', 0, 't1', 1], epoch: 1, sessionId: 's-huge', expectedSessionId: 's-huge',
                bindingName: 'gpu', binding: owCfg.bindings['gpu']!, openWeights: owCfg, qualification: validQual,
                budget: new EndpointBudgetLedger(owCfg), seenRequestIds: new Set(), auditLog: [],
                localWorkstation: {
                    memorySnapshot: { gpuUuid: 'GPU-P5-NO-STRAND', freeVramBytes: 12 * 1024 * 1024 * 1024, availableHostBytes: 32 * 1024 * 1024 * 1024, outstandingDbPeakBytes: 0 },
                    leaseDir, preLoadBaselineVramBytes: 1024 * 1024,
                },
                fetchImpl: async () => {
                    hugePosts += 1;

                    return new Response('', { status: 200 });
                },
            }, {
                cwd: emptyFixture, message: 'hello', sessionId: null, profile: boundEp.profile,
                effort: 'fixed', subagentModel: null, subagentEffort: null, schema: hugeSchema, allowed: 'read-only',
                readOnly: true, environment: {}, readDirectories: [], writableDirectories: [],
                caps: { memoryMax: '1G', cpuQuota: '100%' }, feed: () => {}, transcript: () => {},
                signal: new AbortController().signal,
            });
            assert.equal(hugePosts, 0, '7,060-byte schema must not invoke transport');
            assert.match(hugeOut.error ?? '', /75% context compaction threshold/);

            // Immediate follow-up on the EXACT same GPU UUID must succeed (lease NOT stranded)!
            const smallSchema: Record<string, unknown> = {
                type: 'object', additionalProperties: false, required: ['status'],
                properties: { status: { type: 'string', enum: ['done'] } },
            };
            const followUp = await runEndpointTurn({
                attempt: ['r-p5', 0, 't1', 2], epoch: 1, sessionId: 's-follow', expectedSessionId: 's-follow',
                bindingName: 'gpu', binding: owCfg.bindings['gpu']!, openWeights: owCfg, qualification: validQual,
                budget: new EndpointBudgetLedger(owCfg), seenRequestIds: new Set(), auditLog: [],
                localWorkstation: {
                    memorySnapshot: { gpuUuid: 'GPU-P5-NO-STRAND', freeVramBytes: 12 * 1024 * 1024 * 1024, availableHostBytes: 32 * 1024 * 1024 * 1024, outstandingDbPeakBytes: 0 },
                    leaseDir, preLoadBaselineVramBytes: 1024 * 1024,
                },
                fetchImpl: async () => new Response(JSON.stringify({
                    model: validQual.model,
                    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ tool: 'finish', output: { status: 'done' } }) } }],
                    usage: { prompt_tokens: 20, completion_tokens: 10 },
                }), { status: 200 }),
            }, {
                cwd: emptyFixture, message: 'hello', sessionId: null, profile: boundEp.profile,
                effort: 'fixed', subagentModel: null, subagentEffort: null, schema: smallSchema, allowed: 'read-only',
                readOnly: true, environment: {}, readDirectories: [], writableDirectories: [],
                caps: { memoryMax: '1G', cpuQuota: '100%' }, feed: () => {}, transcript: () => {},
                signal: new AbortController().signal,
            });
            assert.equal(followUp.error, null, `follow-up on same GPU must not fail with stranded lease, got: ${String(followUp.error)}`);
            assert.deepEqual(followUp.output, { status: 'done' });

            // 2b. Item 6 (PL-2 R-2): 6,060-byte schema + syntax-correction retry stays strictly < 1,536 on EVERY POST!
            const tightSchema: Record<string, unknown> = {
                type: 'object', additionalProperties: false, required: ['status'],
                properties: { status: { type: 'string', enum: ['done'], description: 'T'.repeat(5938) } },
            };
            const tightSchemaJson = JSON.stringify(tightSchema);
            const postTokenEstimates: number[] = [];
            let tightCall = 0;
            await runEndpointTurn({
                attempt: ['r-p5', 0, 't1', 3], epoch: 1, sessionId: 's-tight', expectedSessionId: 's-tight',
                bindingName: 'gpu', binding: owCfg.bindings['gpu']!, openWeights: owCfg, qualification: validQual,
                budget: new EndpointBudgetLedger(owCfg), seenRequestIds: new Set(), auditLog: [],
                localWorkstation: {
                    memorySnapshot: { gpuUuid: 'GPU-P5-RETRY', freeVramBytes: 12 * 1024 * 1024 * 1024, availableHostBytes: 32 * 1024 * 1024 * 1024, outstandingDbPeakBytes: 0 },
                    leaseDir, preLoadBaselineVramBytes: 1024 * 1024,
                },
                fetchImpl: async (_url, init) => {
                    tightCall += 1;
                    const body = JSON.parse(String(init?.body ?? '{}')) as { messages: { content: string }[] };
                    const est = Math.ceil(Buffer.byteLength(['', '', tightSchemaJson, '', ...body.messages.map((m) => m.content)].join('\n'), 'utf8') / 4);
                    postTokenEstimates.push(est);

                    if (tightCall === 1) {
                        // Trigger syntax-correction retry!
                        return new Response(JSON.stringify({
                            model: validQual.model,
                            choices: [{ finish_reason: 'stop', message: { content: 'not valid json {' } }],
                            usage: { prompt_tokens: 1500, completion_tokens: 5 },
                        }), { status: 200 });
                    }

                    return new Response(JSON.stringify({
                        model: validQual.model,
                        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ tool: 'finish', output: { status: 'done' } }) } }],
                        usage: { prompt_tokens: 1500, completion_tokens: 10 },
                    }), { status: 200 });
                },
            }, {
                cwd: emptyFixture, message: 'X'.repeat(32_768), sessionId: null, profile: boundEp.profile,
                effort: 'fixed', subagentModel: null, subagentEffort: null, schema: tightSchema, allowed: 'read-only',
                readOnly: true, environment: {}, readDirectories: [], writableDirectories: [],
                caps: { memoryMax: '1G', cpuQuota: '100%' }, feed: () => {}, transcript: () => {},
                signal: new AbortController().signal,
            });
            assert.ok(postTokenEstimates.length >= 1);
            for (const [idx, est] of postTokenEstimates.entries()) {
                assert.ok(est < 1536, `POST ${idx + 1} exceeded 1536 threshold: got ${est}`);
            }

            // --- 3. Regression 2 (PL-3 R-2): Remediation prompt includes durably recorded formal Critical A-1 + rule after repair omits it ---
            const remRepo = join(tmp, 'rem-prompt-repo');
            mkdirSync(join(remRepo, 'src'), { recursive: true });
            spawnSync('git', ['init', '-b', 'develop', remRepo], { encoding: 'utf8' });
            spawnSync('git', ['-C', remRepo, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' });
            spawnSync('git', ['-C', remRepo, 'config', 'user.name', 'Test'], { encoding: 'utf8' });
            writeFileSync(join(remRepo, 'src', 'app.txt'), 'base\n');
            writeFileSync(join(remRepo, 'spec.md'), '# Spec\n');
            writeFileSync(join(remRepo, 'ladstack.json'), JSON.stringify({ base: 'develop', defaultProfile: 'anthropic-opus-5.5', gate: ['true'] }));
            const plRem = join(remRepo, 'pl-rem.json');
            writeFileSync(plRem, JSON.stringify({
                schemaVersion: 2, id: 'rem-prompt', kind: 'feature', title: 'Remediation prompt durable findings', goal: 'Test durable formal finding in remediation prompt', authority: [{ path: 'spec.md', governs: 'behavior' }], after: 'hold',
                tasks: [
                    { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Build', steps: ['Change app'], outcomes: ['Done'], checks: ['true'] },
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', allowed: 'read-only', profile: 'openai-gpt-6-astra', goal: 'Audit', steps: ['Audit app'], outcomes: ['Audited'] },
                    { id: 'remediate', title: 'Remediate', mode: 'REMEDIATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Remediate', steps: ['Fix'], outcomes: ['Fixed'], checks: ['true'] },
                ],
            }));
            spawnSync('git', ['-C', remRepo, 'add', '.'], { encoding: 'utf8' });
            spawnSync('git', ['-C', remRepo, 'commit', '-m', ':sparkles: Init rem repo'], { encoding: 'utf8' });
            const remGit = new Git(remRepo);
            const remDigest = sha256Hex(readFileSync(plRem, 'utf8'));
            const remParsed = validatePunchListText(readFileSync(plRem, 'utf8'), { repositoryRoot: remRepo }).punchList!;
            const remReqs = requirementsToJudge(remParsed, 'audit', { listDigest: remDigest });
            const remStore = new RunStore(join(tmp, 'store-rem'), 'run-rem');
            const formalA1: FormalFindingEnvelope = {
                findingId: 'A-1', attempt: ['run-rem', 0, 'audit', 1], lens: 'SECURITY', severity: 'critical', likelihood: 'routine',
                confidence: 'confirmed', modality: 'must_not', triggerRef: 'trig-1', frequencyBasisRef: 'freq-1', subjectOid: 'a'.repeat(40), location: null,
                payload: {
                    rule: 'no_double_pay', actorRef: 'actor-1', actionRef: 'act-1', inputs: [{ slot: 'hours', unit: 'hours', value: '8' }],
                    observed: { decision: 'allow', facts: [{ slot: 'hours', unit: 'hours', value: '16' }] },
                    expected: { decision: 'refuse', facts: [{ slot: 'hours', unit: 'hours', value: '8' }] },
                    consequenceRef: 'cons-1', evidenceRefs: [{ ref: 'ev-1', basis: 'observed' }], unresolvedChoiceIds: [],
                },
            };
            const remState: RunState = {
                runId: 'run-rem', repository: remRepo, createdAt: new Date().toISOString(), status: 'running', reason: null,
                punchLists: [{
                    file: plRem, digest: remDigest, id: 'rem-prompt', occurrence: 0, branch: 'feature/rem-prompt', base: 'develop', status: 'pending', after: 'hold',
                    tasks: [
                        { id: 'build', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 'audit', profile: 'openai-gpt-6-astra', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 'remediate', profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                    ],
                }],
            };
            remStore.save(remState);
            const mkSteps = (mode: string) => Array.from({ length: playbookStepCount(mode) }, (_, idx) => ({ step: idx + 1, status: 'done' as const, evidence: 'Verified.' }));
            let remBuildCalls = 0;
            let remAuditCalls = 0;
            let capturedRemediationPrompt = '';
            const remDriver: Driver = {
                canEnforceReadOnly: true,
                turn: async (req) => {
                    if (!req.readOnly) {
                        remBuildCalls += 1;
                        if (remBuildCalls === 1) {
                            writeFileSync(join(req.cwd, 'src', 'app.txt'), 'changed\n');
                            spawnSync('git', ['-C', req.cwd, 'add', 'src/app.txt'], { encoding: 'utf8' });
                            spawnSync('git', ['-C', req.cwd, 'commit', '-m', ':sparkles: Change app'], { encoding: 'utf8' });

                            return { sessionId: 'sb', output: { reply: { status: 'done', summary: 'Built', steps: mkSteps('FEATURE_IMPLEMENTATION'), guidanceUsed: [], decisions: [], noChange: null, dependenciesAdded: [] } }, error: null };
                        }
                        capturedRemediationPrompt = req.message;

                        return {
                            sessionId: 'sr',
                            output: {
                                reply: {
                                    status: 'done', summary: 'Disputed A-1', steps: mkSteps('REMEDIATION'), guidanceUsed: [],
                                    findings: [], findingReview: [{ finding: 'A-1', status: 'disputed', evidence: 'Disputed.' }],
                                    noChange: 'disputed', dependenciesAdded: [],
                                },
                            },
                            error: null,
                        };
                    }
                    remAuditCalls += 1;
                    if (remAuditCalls === 1) {
                        return {
                            sessionId: 'sa',
                            output: {
                                reply: {
                                    status: 'done', summary: 'Found A-1', steps: [{ step: 1, status: 'done', evidence: 'Incomplete' }],
                                    guidanceUsed: [], findings: [], formalFindings: [formalA1],
                                    coverage: [{ path: 'src/app.txt', units: ['app'], checks: 'checked', result: 'clean' }],
                                    requirementReview: remReqs.map((r) => ({ requirement: r, verdict: 'broken', evidence: 'src/app.txt:1', proves: 'obs', finding: 'A-1' })),
                                    walk: [{ step: 'step 1', verdict: 'holds', evidence: 'src/app.txt:1', finding: null }],
                                },
                            },
                            error: null,
                        };
                    }

                    return {
                        sessionId: 'sa',
                        output: {
                            reply: {
                                status: 'done', summary: 'Repaired steps', steps: mkSteps('CLOSING_AUDIT'),
                                guidanceUsed: [], findings: [], formalFindings: [],
                                coverage: [{ path: 'src/app.txt', units: ['app'], checks: 'checked', result: 'clean' }],
                                requirementReview: remReqs.map((r) => ({ requirement: r, verdict: 'unproven', evidence: 'src/app.txt:1', proves: 'obs', finding: null })),
                                walk: [{ step: 'step 1', verdict: 'holds', evidence: 'src/app.txt:1', finding: null }],
                            },
                        },
                        error: null,
                    };
                },
            };
            await drive(remState, {
                root: remRepo, config: loadRepositoryConfig(remRepo), store: remStore, git: remGit,
                print: () => {}, interrupted: false,
                drivers: { claude: remDriver, codex: remDriver, agy: remDriver, endpoint: remDriver },
            });
            assert.ok(capturedRemediationPrompt.includes('A-1'), 'remediation prompt must include durably recorded formal finding ID A-1');
            assert.ok(capturedRemediationPrompt.includes('no_double_pay'), 'remediation prompt must include formal finding rule no_double_pay');
            assert.ok(!capturedRemediationPrompt.includes('It listed no finding that the risk bar sends to a fix.'), 'remediation prompt must not claim zero findings when durable A-1 exists');

            // --- 4. Item 5 (PL-2 R-1): Real CLI `lad resume` binds EndpointScope and dispatches real HTTP POST to local server! ---
            let serverPosts = 0;
            const srv = http.createServer((req, res) => {
                const chunks: Buffer[] = [];
                req.on('data', (c: Buffer) => chunks.push(c));
                req.on('end', () => {
                    serverPosts += 1;
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({
                        model: validQual.model,
                        choices: [{
                            finish_reason: 'stop',
                            message: {
                                content: JSON.stringify({
                                    tool: 'finish',
                                    output: {
                                        reply: {
                                            status: 'done',
                                            summary: 'Completed via real CLI endpoint',
                                            steps: mkSteps('AUDIT'),
                                            guidanceUsed: [],
                                            findings: [],
                                            coverage: [],
                                        },
                                    },
                                }),
                            },
                        }],
                        usage: { prompt_tokens: 100, completion_tokens: 40 },
                    }));
                });
            });
            await new Promise<void>((resolveListen) => srv.listen(0, '127.0.0.1', resolveListen));
            try {
                const addr = srv.address();
                const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
                const cliRepo = join(tmp, 'cli-ep-repo');
                const cliStateHome = join(tmp, 'cli-ep-state');
                mkdirSync(join(cliRepo, '.ladstack'), { recursive: true });
                spawnSync('git', ['init', '-b', 'develop', cliRepo], { encoding: 'utf8' });
                spawnSync('git', ['-C', cliRepo, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' });
                spawnSync('git', ['-C', cliRepo, 'config', 'user.name', 'Test'], { encoding: 'utf8' });
                writeFileSync(join(cliRepo, 'spec.md'), '# Spec\n');
                const cliOw: OpenWeightsConfig = {
                    ...owCfg,
                    bindings: { gpu: { origin: `http://127.0.0.1:${port}`, credentialEnv: null, qualification: p5Digest, requestsPerMinute: 60 } },
                    allowedOrigins: [`http://127.0.0.1:${port}`],
                };
                const cliQual: QualificationRecord = { ...validQual, maxContextTokens: 32768, roles: ['audit'] };
                writeFileSync(join(cliRepo, 'ladstack.json'), JSON.stringify({
                    base: 'develop', defaultProfile: 'anthropic-opus-5.5', gate: ['true'], openWeights: cliOw,
                }));
                writeFileSync(join(cliRepo, '.ladstack', 'qualifications.json'), JSON.stringify({ [p5Digest]: cliQual }));
                const cliPlPath = join(cliRepo, 'pl-cli-ep.json');
                writeFileSync(cliPlPath, JSON.stringify({
                    schemaVersion: 2, id: 'cli-ep', kind: 'feature', title: 'CLI endpoint resume', goal: 'Test real lad resume on endpoint', authority: [{ path: 'spec.md', governs: 'behavior' }], after: 'hold',
                    tasks: [{ id: 'audit-ep', title: 'Endpoint audit', mode: 'AUDIT', allowed: 'read-only', profile: 'gemma-local-leaf', effort: 'fixed', goal: 'Audit', steps: ['Inspect'], outcomes: ['Audited'] }],
                }));
                spawnSync('git', ['-C', cliRepo, 'add', '.'], { encoding: 'utf8' });
                spawnSync('git', ['-C', cliRepo, 'commit', '-m', ':sparkles: Init CLI endpoint repo'], { encoding: 'utf8' });
                const cliPlDigest = sha256Hex(readFileSync(cliPlPath, 'utf8'));
                const cliEnv = { ...process.env, XDG_STATE_HOME: cliStateHome };
                // Seed a stopped run in XDG_STATE_HOME via RunStore.create in a tiny child-matched dir or via RunStore directly!
                const prevXdg = process.env['XDG_STATE_HOME'];
                process.env['XDG_STATE_HOME'] = cliStateHome;
                try {
                    const st = RunStore.reserve(cliRepo);
                    st.save({
                        runId: st.runId, repository: cliRepo, createdAt: new Date().toISOString(), status: 'stopped', reason: 'paused before turn 1',
                        punchLists: [{
                            file: cliPlPath, digest: cliPlDigest, id: 'cli-ep', occurrence: 0, branch: 'develop', base: 'develop', status: 'pending', after: 'hold',
                            tasks: [{ id: 'audit-ep', profile: 'gemma-local-leaf', effort: 'fixed', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false }],
                        }],
                    });
                    st.activate();
                } finally {
                    if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
                    else process.env['XDG_STATE_HOME'] = prevXdg;
                }
                const cliOut = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
                    const child = spawn(process.execPath, [join(process.cwd(), 'runner/src/cli.ts'), 'resume', '--repo', cliRepo], {
                        env: cliEnv, stdio: ['ignore', 'pipe', 'pipe'],
                    });
                    let stdout = '';
                    let stderr = '';
                    child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
                    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
                    child.on('error', rejectRun);
                    child.on('close', (status) => resolveRun({ status, stdout, stderr }));
                });
                assert.equal(cliOut.status, 0, `real lad resume on qualified gemma-local-leaf must exit 0, got ${cliOut.status}\nstdout: ${cliOut.stdout}\nstderr: ${cliOut.stderr}`);
                assert.equal(serverPosts, 1, 'real lad resume must bind EndpointScope and POST to local endpoint server');
            } finally {
                srv.close();
            }
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('closes all 7 Pass 6 Astra regression findings across Waves 1 and 2', async () => {
        const tmp = mkdtempSync(join(tmpdir(), 'lad-pass6-probes-'));

        try {
            // --- Finding 5 (PL-1 R-5): Live WarmModeController observes confirmed quarantine recovery written by another controller ---
            const qDir = join(tmp, 'p6-q-state');
            const ctl1 = new WarmModeController({ stateDir: qDir });
            const ctl2 = new WarmModeController({ stateDir: qDir });
            const mk = {
                subjectOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), vendorCacheKey: 'v1',
                imageDigest: 'img-1', registryDigest: 'c'.repeat(64), environmentId: 'env-p6',
            };
            ctl2.tripOnFault('fault tripped by ctl2');
            assert.equal(ctl1.isQuarantined, true);
            assert.equal(ctl1.canRunQualificationTrial(mk), false);
            ctl2.confirmQuiescence();
            assert.equal(ctl1.isQuarantined, false, 'live controller 1 must see confirmed quarantine clear from disk');
            assert.equal(ctl1.isWarmEnabled, false, 'clearing quarantine must still require re-qualification before warm mode');
            assert.equal(ctl1.canRunQualificationTrial(mk), true, 'live controller 1 must permit qualification trial after quiescence is confirmed');

            // --- Finding 1 (PL-2 R-2): Retry compaction NEVER discards the original assignment or required source tickets ---
            const p6Digest = 'e'.repeat(64);
            const owCfg: OpenWeightsConfig = {
                mode: 'hybrid',
                bindings: { gpu: { origin: 'http://127.0.0.1:8080', credentialEnv: null, qualification: p6Digest, requestsPerMinute: 60 } },
                allowedOrigins: ['http://127.0.0.1:8080'],
                maxLocalInferenceConcurrency: 1, maxHostedInferenceConcurrency: 1, maxVerifierConcurrency: 1,
                maxCandidates: 2, maxCalls: 8, maxOutputTokensPerCall: 512, maxElapsedMs: 60_000, maxSpendMicroUsd: 100_000,
                gpuReserveMiB: 256, hostReserveMiB: 256,
            };
            const validQual: QualificationRecord = {
                deploymentDigest: p6Digest, model: 'gemma-4-e4b', producer: 'google', hostingProvider: 'local',
                family: 'gemma-4', revision: 'r1', quantization: 'Q4', tokenizerDigest: '1'.repeat(64), chatTemplateDigest: '2'.repeat(64),
                serverBuild: 'b1', structuredMode: 'json_schema', maxContextTokens: 2560, maxOutputTokensField: 'max_completion_tokens',
                cancellationAdapter: 'http-abort-status', roles: ['edit', 'audit'], priceRevision: '2026-11-29',
                inputMicroUsdPerMillion: 0, cachedInputMicroUsdPerMillion: 0, outputMicroUsdPerMillion: 0,
                measuredPeakVramBytes: 1024 * 1024, measuredPeakHostBytes: 1024 * 1024,
            };
            const boundEp = resolveEndpointProfile(findProfile('gemma-local-leaf')!, owCfg, { [p6Digest]: validQual });
            assert.equal(boundEp.ok, true);
            const leaseDir = join(tmp, 'p6-lease');
            mkdirSync(leaseDir, { recursive: true });

            // Build exact 6,060-byte schema!
            const baseSchema: Record<string, unknown> = {
                type: 'object', additionalProperties: false, required: ['status'],
                properties: { status: { type: 'string', enum: ['done'], description: '' } },
            };
            const padLen = 6060 - Buffer.byteLength(JSON.stringify(baseSchema), 'utf8');
            const exact6060Schema: Record<string, unknown> = {
                type: 'object', additionalProperties: false, required: ['status'],
                properties: { status: { type: 'string', enum: ['done'], description: 'S'.repeat(padLen) } },
            };
            assert.equal(Buffer.byteLength(JSON.stringify(exact6060Schema), 'utf8'), 6060);
            const assignment34 = 'Fix the exact greeting bug in app.';
            assert.equal(Buffer.byteLength(assignment34, 'utf8'), 34);
            const seenBodies: { messages: { role: string; content: string }[] }[] = [];
            const retryRes = await runEndpointTurn({
                attempt: ['r-p6', 0, 't1', 1], epoch: 1, sessionId: 's-p6-retry', expectedSessionId: 's-p6-retry',
                bindingName: 'gpu', binding: owCfg.bindings['gpu']!, openWeights: owCfg, qualification: validQual,
                budget: new EndpointBudgetLedger(owCfg), seenRequestIds: new Set(), auditLog: [],
                localWorkstation: {
                    memorySnapshot: { gpuUuid: 'GPU-P6-RETRY', freeVramBytes: 12 * 1024 * 1024 * 1024, availableHostBytes: 32 * 1024 * 1024 * 1024, outstandingDbPeakBytes: 0 },
                    leaseDir, preLoadBaselineVramBytes: 1024 * 1024,
                },
                fetchImpl: async (_url, init) => {
                    seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as { messages: { role: string; content: string }[] });

                    return new Response(JSON.stringify({
                        model: validQual.model,
                        choices: [{ finish_reason: 'stop', message: { content: 'bad json {' } }],
                        usage: { prompt_tokens: 1500, completion_tokens: 5 },
                    }), { status: 200 });
                },
            }, {
                cwd: tmp, message: assignment34, sessionId: null, profile: boundEp.profile,
                effort: 'fixed', subagentModel: null, subagentEffort: null, schema: exact6060Schema, allowed: 'read-only',
                readOnly: true, environment: {}, readDirectories: [], writableDirectories: [],
                caps: { memoryMax: '1G', cpuQuota: '100%' }, feed: () => {}, transcript: () => {},
                signal: new AbortController().signal,
            });
            assert.equal(seenBodies.length, 1, 'retry that cannot fit both original assignment and correction must fail closed before transport');
            assert.equal(seenBodies[0]!.messages[0]!.content, assignment34);
            assert.match(retryRes.error ?? '', /without discarding required context/);

            // --- Finding 4 (PL-2 R-1): Recreating default scope factory for the same store directory preserves budget & seenRequestIds ---
            const budgetStoreDir = join(tmp, 'p6-budget-store');
            const fac1 = createDefaultEndpointScopeFactory({ runId: 'run-p6-b', openWeights: owCfg, storeDirectory: budgetStoreDir, workspaceRoot: tmp });
            const scope1 = fac1({
                profile: boundEp.profile, binding: owCfg.bindings['gpu']!, qualification: validQual,
                run: { id: 'pl-b' }, task: { id: 't1', mode: 'AUDIT' }, taskRun: { sessionId: null, attempt: 1, turns: 0 }, occurrence: 0,
            });
            assert.equal(scope1.phase, 'audit', 'default scope factory must populate canonical phase for task mode');
            const rev1 = scope1.budget.reserve({ bindingName: 'gpu', requestsPerMinute: 60, maxCallMicroUsd: 100 });
            assert.equal(rev1.ok, true);
            scope1.seenRequestIds.add('req-persisted-1');
            // Recreate factory for the same run store (as `lad resume` does)!
            const fac2 = createDefaultEndpointScopeFactory({ runId: 'run-p6-b', openWeights: owCfg, storeDirectory: budgetStoreDir, workspaceRoot: tmp });
            const scope2 = fac2({
                profile: boundEp.profile, binding: owCfg.bindings['gpu']!, qualification: validQual,
                run: { id: 'pl-b' }, task: { id: 't1', mode: 'AUDIT' }, taskRun: { sessionId: 's1', attempt: 1, turns: 1 }, occurrence: 0,
            });
            assert.equal(scope2.budget.callsDispatched, 1, 'resumed budget must retain prior call count');
            assert.equal(scope2.budget.totalCommittedMicroUsd, 100, 'resumed budget must retain prior committed microUSD');
            assert.equal(scope2.budget.openReservationCount, 1, 'resumed budget must retain open reservations');
            assert.equal(scope2.seenRequestIds.has('req-persisted-1'), true, 'resumed scope must retain prior seenRequestIds');

            // --- Finding 6 (PL-2 R-2): Default cancellation adapter sends /v1/cancel and confirms genuinely stopped worker via /slots ---
            let cancelCalls = 0;
            let slotsProcessing = false;
            const cancelSrv = http.createServer((req, res) => {
                if (req.method === 'POST' && req.url === '/v1/cancel') {
                    cancelCalls += 1;
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ ok: true }));

                    return;
                }
                if (req.method === 'GET' && (req.url ?? '').startsWith('/slots')) {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify([{ id: 0, is_processing: slotsProcessing }]));

                    return;
                }
                res.writeHead(404);
                res.end();
            });
            await new Promise<void>((resolveListen) => cancelSrv.listen(0, '127.0.0.1', resolveListen));
            try {
                const cAddr = cancelSrv.address();
                const cPort = typeof cAddr === 'object' && cAddr !== null ? cAddr.port : 0;
                const cancelAdapter = createDefaultCancellationAdapter({
                    binding: { origin: `http://127.0.0.1:${cPort}`, credentialEnv: null, qualification: p6Digest, requestsPerMinute: 60 },
                    tier: '2B',
                    probeLocal: () => ({
                        memorySnapshot: { gpuUuid: 'GPU-CANCEL', freeVramBytes: 10e9, availableHostBytes: 20e9, outstandingDbPeakBytes: 0 },
                        preLoadBaselineVramBytes: 2_000_000_000,
                    }),
                });
                const cCtl = new CancellationController();
                const stoppedVerify = await cCtl.cancelAndVerify({
                    workerId: 'w-stopped', requestId: 'req-c1', adapter: cancelAdapter,
                    preLoadBaselineVramBytes: 2_000_000_000, pollIntervalMs: 10, maxConfirmMs: 200,
                });
                assert.equal(cancelCalls, 1, 'default cancellation adapter must issue POST /v1/cancel');
                assert.equal(stoppedVerify.confirmed, true, 'stopped worker with idle /slots and baseline VRAM must confirm cancellation');
                assert.equal(stoppedVerify.quarantined, false);

                // While slot is actively processing, cancellation MUST NOT confirm and MUST quarantine!
                slotsProcessing = true;
                const activeVerify = await cCtl.cancelAndVerify({
                    workerId: 'w-busy', requestId: 'req-c2', adapter: cancelAdapter,
                    preLoadBaselineVramBytes: 2_000_000_000, pollIntervalMs: 10, maxConfirmMs: 60,
                });
                assert.equal(activeVerify.confirmed, false);
                assert.equal(activeVerify.quarantined, true);
            } finally {
                cancelSrv.close();
            }

            // --- Finding 7 (PL-2 R-2): Default workstation telemetry measures outstanding DB peak bytes ---
            const liveDbBytes = measureOutstandingDbPeakBytes();
            assert.equal(Number.isInteger(liveDbBytes) && liveDbBytes >= 0, true);
            const explicitDbBytes = 2 * 1024 * 1024 * 1024;
            const snapWithDb = probeLocalWorkstationSnapshot({ ...process.env, LAD_OUTSTANDING_DB_PEAK_BYTES: String(explicitDbBytes) });
            if (snapWithDb !== undefined) {
                assert.equal(snapWithDb.memorySnapshot.outstandingDbPeakBytes, explicitDbBytes);
            } else {
                assert.equal(measureOutstandingDbPeakBytes({ LAD_OUTSTANDING_DB_PEAK_BYTES: String(explicitDbBytes) }), explicitDbBytes);
            }

            // --- Findings 2 & 3 (PL-2 R-1): Real CLI `lad resume` completes read-only `search` in 1 turn AND rejects edit-only qualification on AUDIT ---
            const mkSteps = (mode: string) => Array.from({ length: playbookStepCount(mode) }, (_, idx) => ({ step: idx + 1, status: 'done' as const, evidence: 'Verified.' }));
            let searchServerPosts = 0;
            let sawSearchResultInPost2 = false;
            const searchSrv = http.createServer((req, res) => {
                const chunks: Buffer[] = [];
                req.on('data', (c: Buffer) => chunks.push(c));
                req.on('end', () => {
                    searchServerPosts += 1;
                    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages: { role: string; content: string }[] };
                    if (searchServerPosts === 1) {
                        res.writeHead(200, { 'content-type': 'application/json' });
                        res.end(JSON.stringify({
                            model: validQual.model,
                            choices: [{
                                finish_reason: 'stop',
                                message: { content: JSON.stringify({ tool: 'search', scopeId: '.', literal: 'NEEDLE_P6_VALUE' }) },
                            }],
                            usage: { prompt_tokens: 100, completion_tokens: 20 },
                        }));

                        return;
                    }
                    const lastMsg = body.messages[body.messages.length - 1]?.content ?? '';
                    if (lastMsg.includes('"toolResult":"search"') && lastMsg.includes('NEEDLE_P6_VALUE')) {
                        sawSearchResultInPost2 = true;
                    }
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({
                        model: validQual.model,
                        choices: [{
                            finish_reason: 'stop',
                            message: {
                                content: JSON.stringify({
                                    tool: 'finish',
                                    output: {
                                        reply: {
                                            status: 'done', summary: 'Searched and audited',
                                            steps: mkSteps('AUDIT'), guidanceUsed: [], findings: [], coverage: [],
                                        },
                                    },
                                }),
                            },
                        }],
                        usage: { prompt_tokens: 120, completion_tokens: 30 },
                    }));
                });
            });
            await new Promise<void>((resolveListen) => searchSrv.listen(0, '127.0.0.1', resolveListen));
            try {
                const sAddr = searchSrv.address();
                const sPort = typeof sAddr === 'object' && sAddr !== null ? sAddr.port : 0;
                const runCliResume = async (roles: string[], repoName: string) => {
                    const cliRepo = join(tmp, repoName);
                    const cliStateHome = join(tmp, `${repoName}-state`);
                    mkdirSync(join(cliRepo, '.ladstack'), { recursive: true });
                    spawnSync('git', ['init', '-b', 'develop', cliRepo], { encoding: 'utf8' });
                    spawnSync('git', ['-C', cliRepo, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' });
                    spawnSync('git', ['-C', cliRepo, 'config', 'user.name', 'Test'], { encoding: 'utf8' });
                    writeFileSync(join(cliRepo, 'spec.md'), '# Spec\nContains NEEDLE_P6_VALUE here.\n');
                    const cliOw: OpenWeightsConfig = {
                        ...owCfg,
                        bindings: { gpu: { origin: `http://127.0.0.1:${sPort}`, credentialEnv: null, qualification: p6Digest, requestsPerMinute: 60 } },
                        allowedOrigins: [`http://127.0.0.1:${sPort}`],
                    };
                    const cliQual: QualificationRecord = { ...validQual, maxContextTokens: 32768, roles };
                    writeFileSync(join(cliRepo, 'ladstack.json'), JSON.stringify({
                        base: 'develop', defaultProfile: 'anthropic-opus-5.5', gate: ['true'], openWeights: cliOw,
                    }));
                    writeFileSync(join(cliRepo, '.ladstack', 'qualifications.json'), JSON.stringify({ [p6Digest]: cliQual }));
                    const cliPlPath = join(cliRepo, 'pl-p6.json');
                    writeFileSync(cliPlPath, JSON.stringify({
                        schemaVersion: 2, id: repoName, kind: 'feature', title: 'P6 CLI endpoint', goal: 'Test search & role check', authority: [{ path: 'spec.md', governs: 'behavior' }], after: 'hold',
                        tasks: [{ id: 'audit-ep', title: 'Endpoint audit', mode: 'AUDIT', allowed: 'read-only', profile: 'gemma-local-leaf', effort: 'fixed', goal: 'Audit', steps: ['Inspect'], outcomes: ['Audited'] }],
                    }));
                    spawnSync('git', ['-C', cliRepo, 'add', '.'], { encoding: 'utf8' });
                    spawnSync('git', ['-C', cliRepo, 'commit', '-m', ':sparkles: Init P6 CLI repo'], { encoding: 'utf8' });
                    const cliPlDigest = sha256Hex(readFileSync(cliPlPath, 'utf8'));
                    const prevXdg = process.env['XDG_STATE_HOME'];
                    process.env['XDG_STATE_HOME'] = cliStateHome;
                    let runId = '';
                    try {
                        const st = RunStore.reserve(cliRepo);
                        runId = st.runId;
                        st.save({
                            runId, repository: cliRepo, createdAt: new Date().toISOString(), status: 'stopped', reason: 'paused before turn 1',
                            punchLists: [{
                                file: cliPlPath, digest: cliPlDigest, id: repoName, occurrence: 0, branch: 'develop', base: 'develop', status: 'pending', after: 'hold',
                                tasks: [{ id: 'audit-ep', profile: 'gemma-local-leaf', effort: 'fixed', subagentProfile: null, subagentEffort: null, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false }],
                            }],
                        });
                        st.activate();
                    } finally {
                        if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
                        else process.env['XDG_STATE_HOME'] = prevXdg;
                    }
                    const out = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
                        const child = spawn(process.execPath, [join(process.cwd(), 'runner/src/cli.ts'), 'resume', '--repo', cliRepo], {
                            env: { ...process.env, XDG_STATE_HOME: cliStateHome }, stdio: ['ignore', 'pipe', 'pipe'],
                        });
                        let stdout = '';
                        let stderr = '';
                        child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
                        child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
                        child.on('error', rejectRun);
                        child.on('close', (status) => resolveRun({ status, stdout, stderr }));
                    });
                    process.env['XDG_STATE_HOME'] = cliStateHome;
                    let finalState: RunState | null = null;
                    try {
                        finalState = RunStore.latest(cliRepo)?.load() ?? null;
                    } finally {
                        if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
                        else process.env['XDG_STATE_HOME'] = prevXdg;
                    }

                    return { out, finalState };
                };

                // Finding 3: Edit-only qualification MUST be rejected on AUDIT with 0 server POSTs!
                const wrongRole = await runCliResume(['edit'], 'cli-p6-wrong-role');
                assert.equal(wrongRole.out.status, 1, 'edit-only qualification must fail on AUDIT task');
                assert.equal(searchServerPosts, 0, 'unqualified role must be rejected before any HTTP POST');
                assert.match(wrongRole.finalState?.reason ?? wrongRole.out.stdout, /not qualified for phase "audit"/);

                // Finding 2: Audit-qualified endpoint executes `search` -> receives real hits -> emits `finish` in 1 task turn!
                const goodSearch = await runCliResume(['audit'], 'cli-p6-search');
                assert.equal(goodSearch.out.status, 0, `audit-qualified search turn must exit 0\nstdout: ${goodSearch.out.stdout}\nstderr: ${goodSearch.out.stderr}`);
                assert.equal(searchServerPosts, 2, 'search action + finish must complete in 2 POSTs within 1 turn');
                assert.equal(sawSearchResultInPost2, true, 'server must receive real bounded search hits in POST 2');
                assert.equal(goodSearch.finalState?.punchLists[0]?.tasks[0]?.turns, 1, 'search + finish must complete in a single task turn');
            } finally {
                searchSrv.close();
            }
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('closes all 7 Pass 7 Astra endpoint findings (DB telemetry, slot parser, bearer auth, phase map, missing scope, optional retry eviction, corrupt budget preservation)', async () => {
        const tmp = mkdtempSync(join(tmpdir(), 'lad-pass7-probes-'));

        try {
            // 1. Phase alignment with phaseContractForTask
            assert.equal(modeToEndpointPhase('REVIEW_AND_FIX'), 'edit');
            assert.equal(modeToEndpointPhase('POST_REVIEW'), 'edit');
            assert.equal(modeToEndpointPhase('AUDIT'), 'audit');
            assert.equal(modeToEndpointPhase('CLOSING_AUDIT'), 'audit');
            assert.equal(modeToEndpointPhase('AUDIT_BRIEF'), 'audit');
            assert.equal(modeToEndpointPhase('REMEDIATION'), 'remediate');
            assert.equal(modeToEndpointPhase('NOTES_REVIEW'), 'notesReview');

            // 2. Missing search scope fails closed (never widens to workspace root)
            writeFileSync(join(tmp, 'root-file.txt'), 'SECRET_ROOT_HIT\n');
            assert.deepEqual(executeBoundedLiteralSearch(tmp, 'no-such-project-folder', 'SECRET_ROOT_HIT'), []);
            const p7Digest = 'f'.repeat(64);
            const owCfg: OpenWeightsConfig = {
                mode: 'hybrid',
                bindings: { gpu: { origin: 'http://127.0.0.1:8080', credentialEnv: 'TEST_P7_BEARER', qualification: p7Digest, requestsPerMinute: 60 } },
                allowedOrigins: ['http://127.0.0.1:8080'],
                maxLocalInferenceConcurrency: 1, maxHostedInferenceConcurrency: 1, maxVerifierConcurrency: 1,
                maxCandidates: 2, maxCalls: 8, maxOutputTokensPerCall: 512, maxElapsedMs: 60_000, maxSpendMicroUsd: 100_000,
                gpuReserveMiB: 256, hostReserveMiB: 256,
            };
            const validQual: QualificationRecord = {
                deploymentDigest: p7Digest, model: 'gemma-4-e4b', producer: 'google', hostingProvider: 'local',
                family: 'gemma-4', revision: 'r1', quantization: 'Q4', tokenizerDigest: '1'.repeat(64), chatTemplateDigest: '2'.repeat(64),
                serverBuild: 'b1', structuredMode: 'json_schema', maxContextTokens: 2560, maxOutputTokensField: 'max_completion_tokens',
                cancellationAdapter: 'http-abort-status', roles: ['edit', 'audit'], priceRevision: '2026-11-29',
                inputMicroUsdPerMillion: 0, cachedInputMicroUsdPerMillion: 0, outputMicroUsdPerMillion: 0,
                measuredPeakVramBytes: 1024 * 1024, measuredPeakHostBytes: 1024 * 1024,
            };
            const boundEp = resolveEndpointProfile(findProfile('gemma-local-leaf')!, owCfg, { [p7Digest]: validQual });
            assert.equal(boundEp.ok, true);
            const fac = createDefaultEndpointScopeFactory({ runId: 'run-p7', openWeights: owCfg, storeDirectory: join(tmp, 'store-s'), workspaceRoot: tmp });
            const scope = fac({
                profile: boundEp.profile, binding: owCfg.bindings['gpu']!, qualification: validQual,
                run: { id: 'pl' }, task: { id: 't1', mode: 'AUDIT' }, taskRun: { sessionId: null, attempt: 1, turns: 0 }, occurrence: 0, cwd: tmp,
            });
            const badScopeRes = await scope.onAction!({ tool: 'search', scopeId: 'no-such-project-folder', literal: 'SECRET_ROOT_HIT' });
            assert.equal(badScopeRes.ok, false);
            assert.match(badScopeRes.error ?? '', /does not exist/);

            // 3. Corrupt persisted budget ledger is NEVER overwritten by seenRequestIds.add() during refusal
            const corruptPath = join(tmp, 'corrupt-budget.json');
            writeFileSync(corruptPath, '{not valid json!!!');
            const corruptLedger = new EndpointBudgetLedger(owCfg, Date.now(), { statePath: corruptPath });
            const corruptSeen = corruptLedger.createPersistentSeenRequestIds();
            corruptSeen.add('req-refused-1');
            assert.equal(readFileSync(corruptPath, 'utf8'), '{not valid json!!!', 'corrupt ledger file must remain intact on disk');
            const reserveRes = corruptLedger.reserve({ bindingName: 'gpu', requestsPerMinute: 60, maxCallMicroUsd: 10 });
            assert.equal(reserveRes.ok, false);
            const reloadedLedger = new EndpointBudgetLedger(owCfg, Date.now(), { statePath: corruptPath });
            assert.equal(reloadedLedger.reserve({ bindingName: 'gpu', requestsPerMinute: 60, maxCallMicroUsd: 10 }).ok, false, 'subsequent resume must still fail closed on corrupt ledger');

            // 4. Cancellation adapter forwards binding bearer credential AND rejects ambiguous slot arrays (`[{}]` / `[]`)
            let sawAuthCancel = false;
            let sawAuthSlots = false;
            let slotsBody: unknown = [{}];
            const authSrv = http.createServer((req, res) => {
                if (req.headers['authorization'] !== 'Bearer synth-p7-secret') {
                    res.writeHead(401);
                    res.end('unauthorized');

                    return;
                }
                if (req.method === 'POST' && req.url === '/v1/cancel') {
                    sawAuthCancel = true;
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ ok: true }));

                    return;
                }
                if (req.method === 'GET' && (req.url ?? '').startsWith('/slots')) {
                    sawAuthSlots = true;
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify(slotsBody));

                    return;
                }
                res.writeHead(404);
                res.end();
            });
            await new Promise<void>((resolveListen) => authSrv.listen(0, '127.0.0.1', resolveListen));
            try {
                const addr = authSrv.address();
                const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
                const adapter = createDefaultCancellationAdapter({
                    binding: { origin: `http://127.0.0.1:${port}`, credentialEnv: 'TEST_P7_BEARER', qualification: p7Digest, requestsPerMinute: 60 },
                    tier: '2B',
                    env: { TEST_P7_BEARER: 'synth-p7-secret' },
                    probeLocal: () => ({
                        memorySnapshot: { gpuUuid: 'GPU-P7', freeVramBytes: 10e9, availableHostBytes: 20e9, outstandingDbPeakBytes: 0 },
                        preLoadBaselineVramBytes: 2_000_000_000,
                    }),
                });
                const ctl = new CancellationController();
                // Ambiguous `[{}]` slot row MUST NOT confirm cancellation!
                const ambig = await ctl.cancelAndVerify({
                    workerId: 'w-ambig', requestId: 'req-a1', adapter,
                    preLoadBaselineVramBytes: 2_000_000_000, pollIntervalMs: 10, maxConfirmMs: 50,
                });
                assert.equal(sawAuthCancel, true, 'POST /v1/cancel must forward binding bearer credential');
                assert.equal(sawAuthSlots, true, 'GET /slots must forward binding bearer credential');
                assert.equal(ambig.confirmed, false, 'ambiguous slot record without boolean is_processing must fail closed');
                assert.equal(ambig.quarantined, true);

                // Explicit `[{ id: 0, is_processing: false }]` WITH valid bearer token MUST confirm!
                slotsBody = [{ id: 0, is_processing: false }];
                const confirmed = await ctl.cancelAndVerify({
                    workerId: 'w-ok', requestId: 'req-a2', adapter,
                    preLoadBaselineVramBytes: 2_000_000_000, pollIntervalMs: 10, maxConfirmMs: 200,
                });
                assert.equal(confirmed.confirmed, true);
                assert.equal(confirmed.quarantined, false);
            } finally {
                authSrv.close();
            }

            // 5. Optional ticket is evicted on retry while keeping assignment + required ticket intact, letting retry succeed in 2 POSTs!
            const leaseDir = join(tmp, 'p7-lease');
            mkdirSync(leaseDir, { recursive: true });
            const smallSchema: Record<string, unknown> = {
                type: 'object', additionalProperties: false, required: ['status'],
                properties: { status: { type: 'string', enum: ['done'] } },
            };
            const retryPosts: { messages: { role: string; content: string }[] }[] = [];
            const optRes = await runEndpointTurn({
                attempt: ['r-p7', 0, 't1', 1], epoch: 1, sessionId: 's-opt', expectedSessionId: 's-opt',
                bindingName: 'gpu', binding: { ...owCfg.bindings['gpu']!, credentialEnv: null }, openWeights: owCfg, qualification: validQual,
                budget: new EndpointBudgetLedger(owCfg), seenRequestIds: new Set(), auditLog: [],
                localWorkstation: {
                    memorySnapshot: { gpuUuid: 'GPU-P7-OPT', freeVramBytes: 12e9, availableHostBytes: 32e9, outstandingDbPeakBytes: 0 },
                    leaseDir, preLoadBaselineVramBytes: 1024 * 1024,
                },
                promptParts: {
                    keyInputs: {
                        modelBuild: 'b1', tokenizerDigest: '1'.repeat(64), chatTemplateDigest: '2'.repeat(64),
                        toolsDigest: '3'.repeat(64), grammarDigest: '4'.repeat(64), backendSettingsDigest: '5'.repeat(64), visibilityNamespace: 'v1',
                    },
                    parts: {
                        securityPolicy: 'P'.repeat(5050),
                        toolVocabulary: 'tools',
                        phaseGrammar: JSON.stringify(smallSchema),
                        frozenContract: 'contract',
                        sourceTickets: [
                            { id: 'req-ticket', content: 'REQUIRED_TICKET_BODY', optional: false },
                            { id: 'opt-ticket', content: 'O'.repeat(900), optional: true },
                        ],
                        deltaRequest: 'ASSIGNMENT_BODY',
                    },
                },
                fetchImpl: async (_url, init) => {
                    retryPosts.push(JSON.parse(String(init?.body ?? '{}')) as { messages: { role: string; content: string }[] });
                    if (retryPosts.length === 1) {
                        return new Response(JSON.stringify({
                            model: validQual.model,
                            choices: [{ finish_reason: 'stop', message: { content: 'invalid json {' } }],
                            usage: { prompt_tokens: 1500, completion_tokens: 5 },
                        }), { status: 200 });
                    }

                    return new Response(JSON.stringify({
                        model: validQual.model,
                        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ tool: 'finish', output: { status: 'done' } }) } }],
                        usage: { prompt_tokens: 1300, completion_tokens: 10 },
                    }), { status: 200 });
                },
            }, {
                cwd: tmp, message: 'ignored when promptParts is set', sessionId: null, profile: boundEp.profile,
                effort: 'fixed', subagentModel: null, subagentEffort: null, schema: smallSchema, allowed: 'read-only',
                readOnly: true, environment: {}, readDirectories: [], writableDirectories: [],
                caps: { memoryMax: '1G', cpuQuota: '100%' }, feed: () => {}, transcript: () => {},
                signal: new AbortController().signal,
            });
            assert.equal(optRes.error, null, `evicting optional ticket must let retry succeed, got: ${String(optRes.error)}`);
            assert.equal(retryPosts.length, 2, 'should complete in 2 POSTs after evicting optional ticket');
            const post2Joined = retryPosts[1]!.messages.map((m) => m.content).join('\n');
            assert.ok(post2Joined.includes('REQUIRED_TICKET_BODY'), 'retry POST 2 must retain required ticket');
            assert.ok(post2Joined.includes('ASSIGNMENT_BODY'), 'retry POST 2 must retain original assignment');
            assert.ok(!post2Joined.includes('O'.repeat(100)), 'retry POST 2 must have evicted optional ticket');

            // 6. Live DB demand measurement completes cleanly without timing out on 1.5s cap
            const measuredDb = measureOutstandingDbPeakBytes();
            assert.equal(Number.isInteger(measuredDb) && measuredDb >= 0, true);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
