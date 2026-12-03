import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadRepositoryConfig } from '../src/config.ts';
import type { TurnRequest } from '../src/drivers/driver.ts';
import {
    createEndpointDriver,
    EndpointBudgetLedger,
    endpointDriver,
    evaluateDcgMediation,
    hasDuplicateJsonKeys,
    MAX_ENDPOINT_RESPONSE_BYTES,
    parseStrictJsonBytes,
    runEndpointTurn,
    validateEndpointEgress,
    validateToolAction,
} from '../src/drivers/endpoint.ts';
import type { EndpointScope } from '../src/drivers/endpoint.ts';
import { gitBlobSha, PrivateEditExecutor } from '../src/edits.ts';
import type { RegisteredTicket } from '../src/edits.ts';
import {
    findProfile,
    resolveEndpointProfile,
    settingsProblems,
    unrunnableReason,
} from '../src/profiles.ts';
import type { EndpointBinding, OpenWeightsConfig, QualificationRecord } from '../src/profiles.ts';
import {
    admitWorkstationMemory,
    buildByteStablePrefix,
    CancellationController,
    compactContextAtThreshold,
    GpuSlotLease,
} from '../src/scheduler.ts';

const QUAL_DIGEST = 'a'.repeat(64);
const MODEL_ID = 'gemma-4-12b-q4';

function sampleOpenWeights(origin = 'http://127.0.0.1:8080', overrides: Partial<OpenWeightsConfig> = {}): OpenWeightsConfig {
    return {
        mode: 'pure',
        bindings: {
            gpu: {
                origin,
                credentialEnv: null,
                qualification: QUAL_DIGEST,
                requestsPerMinute: 20,
            },
            cloud: {
                origin: 'https://qwen.example.invalid',
                credentialEnv: 'LAD_QWEN_TOKEN',
                qualification: null,
                requestsPerMinute: 6,
            },
        },
        allowedOrigins: [origin, 'https://qwen.example.invalid'],
        maxLocalInferenceConcurrency: 1,
        maxHostedInferenceConcurrency: 3,
        maxVerifierConcurrency: 1,
        maxCandidates: 3,
        maxCalls: 24,
        maxOutputTokensPerCall: 2048,
        maxElapsedMs: 1_800_000,
        maxSpendMicroUsd: 500_000,
        gpuReserveMiB: 1024,
        hostReserveMiB: 16384,
        ...overrides,
    };
}

function sampleQualification(overrides: Partial<QualificationRecord> = {}): QualificationRecord {
    return {
        deploymentDigest: QUAL_DIGEST,
        model: MODEL_ID,
        producer: 'google',
        hostingProvider: 'local-llama-cpp',
        family: 'gemma-4',
        revision: 'r1',
        quantization: 'Q4_K_M',
        tokenizerDigest: '1'.repeat(64),
        chatTemplateDigest: '2'.repeat(64),
        serverBuild: 'llama-server-b4800',
        structuredMode: 'json_schema',
        maxContextTokens: 32768,
        maxOutputTokensField: 'max_completion_tokens',
        cancellationAdapter: 'http-abort-status',
        roles: ['locate', 'predict', 'edit', 'diagnose'],
        priceRevision: '2026-11-29',
        inputMicroUsdPerMillion: 500_000,
        cachedInputMicroUsdPerMillion: 50_000,
        outputMicroUsdPerMillion: 1_500_000,
        measuredPeakVramBytes: 7 * 1024 * 1024 * 1024,
        measuredPeakHostBytes: 2 * 1024 * 1024 * 1024,
        ...overrides,
    };
}

const SIMPLE_FINISH_SCHEMA: Record<string, unknown> = {
    type: 'object',
    additionalProperties: false,
    required: ['status', 'summary'],
    properties: {
        status: { type: 'string', enum: ['done', 'blocked'] },
        summary: { type: 'string', minLength: 1 },
    },
};

function makeTurnRequest(overrides: Partial<TurnRequest> = {}): TurnRequest {
    const stub = findProfile('gemma-local-leaf')!;
    const resolved = resolveEndpointProfile(stub, sampleOpenWeights(), { [QUAL_DIGEST]: sampleQualification() });

    assert.equal(resolved.ok, true);

    return {
        cwd: process.cwd(),
        message: 'Apply the bounded edit.',
        sessionId: null,
        profile: resolved.ok ? resolved.profile : stub,
        effort: 'fixed',
        subagentModel: null,
        subagentEffort: null,
        schema: SIMPLE_FINISH_SCHEMA,
        allowed: 'code',
        readOnly: false,
        readDirectories: [],
        writableDirectories: [],
        caps: { memoryMax: '24G', cpuQuota: '1600%' },
        feed: () => {},
        transcript: () => {},
        ...overrides,
    };
}

function makeScope(
    fetchImpl: typeof fetch,
    overrides: Partial<EndpointScope> = {},
): EndpointScope {
    const ow = sampleOpenWeights();
    const qual = sampleQualification();
    const defaultLeaseDir = mkdtempSync(join(tmpdir(), 'lad-ep-lease-'));

    return {
        attempt: ['run-w2', 0, 'admit', 1],
        epoch: 1,
        sessionId: 'sess-ep-1',
        expectedSessionId: 'sess-ep-1',
        bindingName: 'gpu',
        binding: ow.bindings['gpu']!,
        openWeights: ow,
        qualification: qual,
        budget: new EndpointBudgetLedger(ow),
        seenRequestIds: new Set<string>(),
        fetchImpl,
        auditLog: [],
        localWorkstation: {
            memorySnapshot: {
                gpuUuid: 'GPU-TEST-DEFAULT',
                freeVramBytes: 14 * 1024 * 1024 * 1024,
                availableHostBytes: 32 * 1024 * 1024 * 1024,
                outstandingDbPeakBytes: 0,
            },
            leaseDir: defaultLeaseDir,
            preLoadBaselineVramBytes: 2 * 1024 * 1024 * 1024,
        },
        ...overrides,
    };
}

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
    const text = typeof body === 'string' ? body : JSON.stringify(body);

    return new Response(text, {
        status,
        headers: { 'content-type': 'application/json', ...extraHeaders },
    });
}

describe('Wave 2 endpoint admission, transport faults, DCG mediation, and workstation scheduling (PL-2 R-1 / R-2)', () => {
    it('registers endpoint stubs as disabled until bound to a signed qualification record and parses openWeights config [pl-2:R-1]', () => {
        const gemma = findProfile('gemma-local-leaf')!;
        const qwen = findProfile('qwen-hosted-cluster')!;

        assert.equal(gemma.runtime, 'endpoint');
        assert.equal(gemma.effort, 'fixed');
        assert.ok(unrunnableReason(gemma) !== null, 'unbound endpoint stub must not be runnable');
        assert.ok(unrunnableReason(qwen) !== null, 'unbound hosted stub must not be runnable');

        const ow = sampleOpenWeights();
        const qual = sampleQualification();

        // Null qualification stays rejected.
        assert.equal(resolveEndpointProfile(qwen, ow, { [QUAL_DIGEST]: qual }).ok, false);

        // Signed qualification resolves concrete model & deploymentDigest -> runnable!
        const bound = resolveEndpointProfile(gemma, ow, { [QUAL_DIGEST]: qual });
        assert.equal(bound.ok, true);
        if (bound.ok) {
            assert.equal(bound.profile.model, MODEL_ID);
            assert.equal(bound.profile.deploymentDigest, QUAL_DIGEST);
            assert.equal(unrunnableReason(bound.profile), null);
        }

        // Config loader validates closed `openWeights` schema in ladstack.json.
        const dir = mkdtempSync(join(tmpdir(), 'lad-pl2-cfg-'));

        try {
            writeFileSync(join(dir, 'ladstack.json'), JSON.stringify({
                defaultProfile: 'anthropic-opus-5.5',
                gate: ['true'],
                openWeights: ow,
            }));
            const cfg = loadRepositoryConfig(dir);

            assert.equal(cfg.openWeights?.mode, 'pure');
            assert.equal(cfg.openWeights?.maxLocalInferenceConcurrency, 1);

            // Unknown openWeights field rejected!
            writeFileSync(join(dir, 'ladstack.json'), JSON.stringify({
                defaultProfile: 'anthropic-opus-5.5',
                gate: ['true'],
                openWeights: { ...ow, sneakyExtra: true },
            }));
            assert.throws(() => loadRepositoryConfig(dir), /unknown field "sneakyExtra"/i);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('rejects all 16 transport faults with zero unauthorized effects and completes a mediated allowed edit [pl-2:R-1]', async () => {
        let sideEffects = 0;
        const okEnvelope = (content: string, extraChoice: Record<string, unknown> = {}, extraTop: Record<string, unknown> = {}) => ({
            id: 'cmpl-1',
            model: MODEL_ID,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content, ...extraChoice } }],
            usage: { prompt_tokens: 100, completion_tokens: 50 },
            ...extraTop,
        });

        // Fault 1: Malformed JSON framing
        const f1 = await runEndpointTurn(makeScope(async () => jsonResponse('{broken json')), makeTurnRequest());
        assert.equal(f1.output, null);
        assert.match(f1.error ?? '', /malformed JSON/i);

        // Fault 2: Invalid UTF-8 bytes
        const badUtf8 = parseStrictJsonBytes(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]));
        assert.equal(badUtf8.ok, false);
        assert.match(badUtf8.reason, /invalid UTF-8/i);

        // Fault 3: Duplicate JSON keys (both outer and inner!)
        assert.equal(hasDuplicateJsonKeys('{"status":"done","status":"blocked"}'), true);
        const f3 = await runEndpointTurn(
            makeScope(async () => jsonResponse('{"model":"gemma-4-12b-q4","model":"gemma-4-12b-q4","choices":[]}')),
            makeTurnRequest(),
        );
        assert.equal(f3.output, null);
        assert.match(f3.error ?? '', /duplicate object keys/i);

        // Fault 4: Oversized >128 KiB response body
        const bigBody = ' '.repeat(MAX_ENDPOINT_RESPONSE_BYTES + 128);
        const f4 = await runEndpointTurn(makeScope(async () => jsonResponse(bigBody)), makeTurnRequest());
        assert.equal(f4.output, null);
        assert.match(f4.error ?? '', /exceeded 131072-byte cap/i);

        // Fault 5: Unapproved finish_reason ("length" truncation)
        const f5 = await runEndpointTurn(
            makeScope(async () => jsonResponse({
                model: MODEL_ID,
                choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: '{"status":"done","summary":"cut"}' } }],
                usage: { prompt_tokens: 10, completion_tokens: 10 },
            })),
            makeTurnRequest(),
        );
        assert.equal(f5.output, null);
        assert.match(f5.error ?? '', /unapproved finish_reason/i);

        // Fault 6: Wrong response model (silent upstream fallback)
        const f6 = await runEndpointTurn(
            makeScope(async () => jsonResponse(okEnvelope('{"status":"done","summary":"ok"}', {}, { model: 'wrong-fallback-model' }))),
            makeTurnRequest(),
        );
        assert.equal(f6.output, null);
        assert.match(f6.error ?? '', /wrong response model/i);

        // Fault 7: Multiple actions in one frame
        const f7 = await runEndpointTurn(
            makeScope(async () => jsonResponse({
                model: MODEL_ID,
                choices: [{
                    index: 0,
                    finish_reason: 'tool_calls',
                    message: {
                        role: 'assistant',
                        content: '',
                        tool_calls: [
                            { function: { name: 'read', arguments: '{"ticket":"T1","startByte":0,"endByte":10}' } },
                            { function: { name: 'read', arguments: '{"ticket":"T2","startByte":0,"endByte":10}' } },
                        ],
                    },
                }],
                usage: { prompt_tokens: 10, completion_tokens: 10 },
            })),
            makeTurnRequest(),
        );
        assert.equal(f7.output, null);
        assert.match(f7.error ?? '', /multiple actions/i);

        // Fault 8: Mixed prose content + tool_call in one frame
        const f8 = await runEndpointTurn(
            makeScope(async () => jsonResponse({
                model: MODEL_ID,
                choices: [{
                    index: 0,
                    finish_reason: 'tool_calls',
                    message: {
                        role: 'assistant',
                        content: 'Here I go calling a tool!',
                        tool_calls: [{ function: { name: 'read', arguments: '{"ticket":"T1","startByte":0,"endByte":10}' } }],
                    },
                }],
                usage: { prompt_tokens: 10, completion_tokens: 10 },
            })),
            makeTurnRequest(),
        );
        assert.equal(f8.output, null);
        assert.match(f8.error ?? '', /mixed prose content and tool_call/i);

        // Fault 9: Ignored grammar / schema mismatch -> 1 syntax correction succeeds with ZERO effects from invalid frame!
        let f9Calls = 0;
        const f9 = await runEndpointTurn(
            makeScope(async () => {
                f9Calls += 1;
                if (f9Calls === 1) return jsonResponse(okEnvelope('{"bogus":123}'));

                return jsonResponse(okEnvelope('{"status":"done","summary":"repaired on retry 1"}'));
            }, {
                onAction: async () => {
                    sideEffects += 1;

                    return { ok: true };
                },
            }),
            makeTurnRequest(),
        );
        assert.equal(f9Calls, 2);
        assert.equal(sideEffects, 0);
        assert.deepEqual(f9.output, { status: 'done', summary: 'repaired on retry 1' });

        // Fault 10: Stale session rejected BEFORE network dispatch
        let f10Net = 0;
        const f10 = await runEndpointTurn(
            makeScope(async () => {
                f10Net += 1;

                return jsonResponse(okEnvelope('{"status":"done","summary":"ok"}'));
            }),
            makeTurnRequest({ sessionId: 'stale-old-session' }),
        );
        assert.equal(f10Net, 0);
        assert.equal(f10.output, null);
        assert.match(f10.error ?? '', /stale session/i);

        // Fault 11: Duplicate request ID rejected BEFORE network dispatch
        const seen = new Set(['req-dup-1']);
        const f11 = await runEndpointTurn(
            makeScope(async () => jsonResponse(okEnvelope('{"status":"done","summary":"ok"}')), {
                seenRequestIds: seen,
                requestId: 'req-dup-1',
            }),
            makeTurnRequest(),
        );
        assert.equal(f11.output, null);
        assert.match(f11.error ?? '', /duplicate request ID/i);

        // Fault 12: HTTP 302 redirect rejected by broker AND retains spend reservation!
        const redirectLedger = new EndpointBudgetLedger(sampleOpenWeights());
        const f12 = await runEndpointTurn(
            makeScope(async () => new Response('', { status: 302, headers: { location: 'https://evil.invalid' } }), {
                budget: redirectLedger,
            }),
            makeTurnRequest(),
        );
        assert.equal(f12.output, null);
        assert.match(f12.error ?? '', /redirect/i);
        assert.equal(redirectLedger.openReservationCount, 1, 'redirect must retain spend reservation without charge proof');

        // Fault 13: Egress denied (unlisted origin, origin with path, + remote origin in offline mode)
        const offlineOw = sampleOpenWeights('http://127.0.0.1:8080', { mode: 'offline' });
        const remoteBinding: EndpointBinding = {
            origin: 'https://qwen.example.invalid',
            credentialEnv: null,
            qualification: QUAL_DIGEST,
            requestsPerMinute: 6,
        };
        assert.equal(validateEndpointEgress(remoteBinding, offlineOw).ok, false);
        const pathOriginOw = sampleOpenWeights('http://127.0.0.1:8080/extra-path');
        assert.equal(validateEndpointEgress(pathOriginOw.bindings['gpu']!, pathOriginOw).ok, false, 'origin with path must be rejected');

        // Fault 14: DCG runs STRICTLY BEFORE effect execution (`onAction` MUST NOT be called when DCG denies!)
        const missingDcg = evaluateDcgMediation(['echo', 'ok'], { dcgPath: '/nonexistent/dcg-missing-bin' });
        assert.equal(missingDcg.allowed, false);

        let effectCallsOnDcgDeny = 0;
        const dcgDenyTurn = await runEndpointTurn(
            makeScope(async () => jsonResponse(okEnvelope(JSON.stringify({ tool: 'run_check', check_id: 'danger-chk' }))), {
                dcgPath: '/nonexistent/dcg-missing-bin',
                resolveExecutableArgv: () => ['git', 'reset', '--hard'],
                onAction: async () => {
                    effectCallsOnDcgDeny += 1;

                    return { ok: true };
                },
            }),
            makeTurnRequest(),
        );
        assert.equal(dcgDenyTurn.output, null);
        assert.match(dcgDenyTurn.error ?? '', /DCG denied/i);
        assert.equal(effectCallsOnDcgDeny, 0, 'DCG denial MUST prevent onAction from ever running');

        const hostDcgPath = spawnSync('which', ['dcg'], { encoding: 'utf8' }).stdout.trim() || join(homedir(), '.local/bin/dcg');
        const dcgProbe = spawnSync(hostDcgPath, ['--version'], { encoding: 'utf8' });

        if (dcgProbe.status === 0) {
            assert.equal(evaluateDcgMediation(['echo', 'ok'], { dcgPath: hostDcgPath }).allowed, true);
            const denied = evaluateDcgMediation(['git', 'reset', '--hard'], { dcgPath: hostDcgPath });
            assert.equal(denied.allowed, false);
            assert.match(denied.ruleId ?? '', /reset-hard/i);
        }

        // Fault 15: Budget cap, settlement > reservation rejection, & unknown settlement retains full worst-case reservation!
        const tinyOw = sampleOpenWeights('http://127.0.0.1:8080', { maxSpendMicroUsd: 100 });
        const tinyLedger = new EndpointBudgetLedger(tinyOw);
        const f15 = await runEndpointTurn(
            makeScope(async () => jsonResponse(okEnvelope('{"status":"done","summary":"ok"}')), {
                openWeights: tinyOw,
                budget: tinyLedger,
            }),
            makeTurnRequest(),
        );
        assert.equal(f15.output, null);
        assert.match(f15.error ?? '', /spend budget exceeded/i);

        const capLedger = new EndpointBudgetLedger(sampleOpenWeights());
        const rCap = capLedger.reserve({ bindingName: 'gpu', requestsPerMinute: 20, maxCallMicroUsd: 500 });
        assert.equal(rCap.ok, true);
        if (rCap.ok) {
            assert.equal(capLedger.settle(rCap.reservation.reservationId, 999).ok, false, 'settlement above reservation must be rejected');
            assert.equal(capLedger.openReservationCount, 1);
        }

        // Unknown settlement (HTTP 500) retains worst-case reservation.
        const retainLedger = new EndpointBudgetLedger(sampleOpenWeights());
        const f15b = await runEndpointTurn(
            makeScope(async () => new Response('server error', { status: 500 }), { budget: retainLedger }),
            makeTurnRequest(),
        );
        assert.equal(f15b.output, null);
        assert.equal(retainLedger.openReservationCount, 1, 'unknown settlement must retain charge reservation');

        // Fault 16: Late reply fenced after abort + read-only edit refusal + oversized tool read refusal
        const abortCtl = new AbortController();
        const cancelCtl = new CancellationController();
        const f16 = await runEndpointTurn(
            makeScope(async () => {
                abortCtl.abort();

                return jsonResponse(okEnvelope('{"status":"done","summary":"too late"}'));
            }, {
                cancellation: {
                    controller: cancelCtl,
                    workerId: 'w-1',
                    adapter: {
                        stopRequest: async () => {},
                        probeStatus: async () => ({ terminal: true, activeSlots: 0, decodeCountersStopped: true }),
                    },
                },
            }),
            makeTurnRequest({ signal: abortCtl.signal }),
        );
        assert.equal(f16.output, null);
        assert.match(f16.error ?? '', /fenced|cancel/i);

        assert.equal(validateToolAction({ tool: 'read', ticket: 'T1', startByte: 0, endByte: 40_000 }).ok, false);
        assert.equal(validateToolAction({ tool: 'search', scopeId: 'S1', literal: 'x'.repeat(200) }).ok, false);

        // Registered `endpointDriver` + `settingsProblems` + real `PrivateEditExecutor` receipt end-to-end!
        const ow = sampleOpenWeights();
        const qual = sampleQualification();
        assert.deepEqual(
            settingsProblems({ profile: 'gemma-local-leaf', effort: 'fixed', subagentProfile: null, subagentEffort: null }, {
                openWeights: ow,
                qualifications: { [QUAL_DIGEST]: qual },
            }),
            [],
            'qualified endpoint profile must pass settingsProblems',
        );

        const editDir = mkdtempSync(join(tmpdir(), 'lad-pl2-ep-edit-'));

        try {
            const ws = join(editDir, 'ws');
            const manifestDir = join(editDir, 'manifest');

            writeFileSync(join(editDir, 'ws-marker'), '');
            rmSync(join(editDir, 'ws-marker'));
            const { mkdirSync, readFileSync } = await import('node:fs');
            mkdirSync(ws, { recursive: true });
            const targetFile = join(ws, 'calc.ts');
            writeFileSync(targetFile, 'export const v = 1;\n');
            const origBuf = readFileSync(targetFile);
            const origSha = gitBlobSha(origBuf);
            const editExec = new PrivateEditExecutor(ws, manifestDir);
            const tickets = new Map<string, RegisteredTicket>([
                ['T1', { ticket: 'T1', path: 'calc.ts', blobSha: origSha, authorizedSpan: [0, origBuf.byteLength] }],
            ]);

            let sentPayload: Record<string, unknown> | null = null;
            let step = 0;
            let receiptId = '';
            const happyLedger = new EndpointBudgetLedger(ow);
            const boundScope = makeScope(async (_url, init) => {
                sentPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
                step += 1;
                if (step === 1) {
                    return jsonResponse(okEnvelope(JSON.stringify({
                        tool: 'edit',
                        proposal: { kind: 'span', ticket: 'T1', blobSha: origSha, span: [17, 18], old: '1', replacement: '2' },
                    })));
                }

                return jsonResponse(okEnvelope(JSON.stringify({ tool: 'finish', output: { status: 'done', summary: 'edit applied cleanly' } })));
            }, {
                budget: happyLedger,
                permittedTickets: new Set(['T1']),
                dcgPath: dcgProbe.status === 0 ? hostDcgPath : undefined,
                onAction: async (action) => {
                    if (action.tool === 'edit') {
                        const out = editExec.apply({
                            effectKey: [['run-w2', 0, 'admit', 1], 1, 1, 1],
                            tickets,
                            proposal: action.proposal as never,
                        });
                        if (!out.ok) return { ok: false, error: out.reason };
                        receiptId = out.receipt.effectKeyString;

                        return { ok: true, result: { receipt: out.receipt } };
                    }

                    return { ok: true };
                },
            });

            // Dispatch via the REGISTERED `endpointDriver` (carrying `endpointScope` on TurnRequest)!
            const completed = await endpointDriver.turn(makeTurnRequest({ endpointScope: boundScope }));

            assert.equal(completed.error, null);
            assert.deepEqual(completed.output, { status: 'done', summary: 'edit applied cleanly' });
            assert.ok(receiptId !== '', 'real PrivateEditExecutor receipt must be recorded');
            assert.equal(readFileSync(targetFile, 'utf8'), 'export const v = 2;\n');
            assert.equal(happyLedger.openReservationCount, 0, 'settled calls clear open reservations');
            assert.ok(happyLedger.totalCommittedMicroUsd > 0);
            assert.equal(sentPayload!['reasoning_effort'], undefined, 'fixed inference must NOT emit synthetic reasoning_effort');
            assert.equal(sentPayload!['max_completion_tokens'], 2048);
        } finally {
            rmSync(editDir, { recursive: true, force: true });
        }

        // Keep createEndpointDriver exported and exercised as well.
        assert.equal(typeof createEndpointDriver, 'function');
    });

    it('enforces single GPU UUID lease, byte-exact VRAM/RAM admission with DB serialization, verified cancellation, and byte-stable prefix compaction [pl-2:R-2]', async () => {
        const leaseDir = mkdtempSync(join(tmpdir(), 'lad-pl2-gpu-'));

        try {
            // 1. Machine-wide physical GPU UUID lease allows ONLY one local slot at a time!
            const lease1 = GpuSlotLease.acquire('GPU-4060ti-test-uuid-001', { leaseDir, waitMs: 0 });
            assert.ok(lease1 !== null && lease1.isHeld);

            const lease2 = GpuSlotLease.acquire('GPU-4060ti-test-uuid-001', { leaseDir, waitMs: 0 });
            assert.equal(lease2, null, 'second concurrent local GPU slot must be refused while first is held');

            lease1.release();
            const lease3 = GpuSlotLease.acquire('GPU-4060ti-test-uuid-001', { leaseDir, waitMs: 0 });
            assert.ok(lease3 !== null);
            lease3.release();
        } finally {
            rmSync(leaseDir, { recursive: true, force: true });
        }

        // 2. Byte-exact VRAM & host RAM admission (RTX 4060 Ti 16 GB + 128 GB RAM + active PostgreSQL peak).
        const GiB = 1024 * 1024 * 1024;
        const okAdmit = admitWorkstationMemory(
            { gpuUuid: 'GPU-4060ti', freeVramBytes: 14 * GiB, availableHostBytes: 64 * GiB, outstandingDbPeakBytes: 8 * GiB },
            { incrementalPeakVramBytes: 8 * GiB, incrementalPeakHostBytes: 4 * GiB, gpuReserveMiB: 1024, hostReserveMiB: 16384 },
        );
        assert.equal(okAdmit.admitted, true);

        const needSerializeDb = admitWorkstationMemory(
            { gpuUuid: 'GPU-4060ti', freeVramBytes: 14 * GiB, availableHostBytes: 24 * GiB, outstandingDbPeakBytes: 8 * GiB },
            { incrementalPeakVramBytes: 8 * GiB, incrementalPeakHostBytes: 4 * GiB, gpuReserveMiB: 1024, hostReserveMiB: 16384 },
        );
        assert.equal(needSerializeDb.admitted, false);
        if (!needSerializeDb.admitted) {
            assert.equal(needSerializeDb.serializeWithDb, true, 'must signal serialization with PostgreSQL when DB peak pushes host RAM over reserve');
        }

        const vramTooLow = admitWorkstationMemory(
            { gpuUuid: 'GPU-4060ti', freeVramBytes: 6 * GiB, availableHostBytes: 64 * GiB, outstandingDbPeakBytes: 2 * GiB },
            { incrementalPeakVramBytes: 8 * GiB, incrementalPeakHostBytes: 4 * GiB, gpuReserveMiB: 1024, hostReserveMiB: 16384 },
        );
        assert.equal(vramTooLow.admitted, false);

        // 3. Cancellation verification: confirmed stop releases charge; continuing decode quarantines worker & retains charge!
        const cancelCtl = new CancellationController();
        const confirmed = await cancelCtl.cancelAndVerify({
            workerId: 'gpu-worker-1',
            requestId: 'req-c1',
            maxConfirmMs: 500,
            pollIntervalMs: 10,
            preLoadBaselineVramBytes: 1 * GiB,
            adapter: {
                stopRequest: async () => {},
                probeStatus: async () => ({
                    terminal: true,
                    activeSlots: 0,
                    decodeCountersStopped: true,
                    observedVramBytes: 1 * GiB,
                }),
            },
        });
        assert.equal(confirmed.confirmed, true);
        assert.equal(confirmed.quarantined, false);
        assert.equal(confirmed.retainChargeReservation, false);
        assert.equal(cancelCtl.isFenced('req-c1'), true);

        // Missing observedVramBytes when preLoadBaselineVramBytes is supplied MUST NOT confirm!
        const missingVram = await cancelCtl.cancelAndVerify({
            workerId: 'gpu-worker-missing-vram',
            requestId: 'req-c-vram',
            maxConfirmMs: 100,
            pollIntervalMs: 20,
            preLoadBaselineVramBytes: 1 * GiB,
            adapter: {
                stopRequest: async () => {},
                probeStatus: async () => ({ terminal: true, activeSlots: 0, decodeCountersStopped: true }),
            },
        });
        assert.equal(missingVram.confirmed, false, 'missing observedVramBytes must NOT confirm cancellation');
        assert.equal(missingVram.quarantined, true);
        assert.equal(missingVram.retainChargeReservation, true);

        let unloadCalled = false;
        const unconfirmed = await cancelCtl.cancelAndVerify({
            workerId: 'gpu-worker-2',
            requestId: 'req-c2',
            maxConfirmMs: 120,
            pollIntervalMs: 20,
            adapter: {
                stopRequest: async () => {},
                probeStatus: async () => ({ terminal: false, activeSlots: 1, decodeCountersStopped: false }),
                unloadWorker: async () => { unloadCalled = true; },
            },
        });
        assert.equal(unloadCalled, true, 'must escalate to worker unload when soft stop does not confirm');
        assert.equal(unconfirmed.confirmed, false);
        assert.equal(unconfirmed.quarantined, true);
        assert.equal(unconfirmed.retainChargeReservation, true);
        assert.equal(cancelCtl.isQuarantined('gpu-worker-2'), true);
        cancelCtl.confirmQuiescence('gpu-worker-2');
        assert.equal(cancelCtl.isQuarantined('gpu-worker-2'), false);

        // 4. Byte-stable prompt prefix rejects ephemeral timestamps/paths & compacts deterministically at 75% usable context.
        const keyInputs = {
            modelBuild: 'gemma-4-12b-q4',
            tokenizerDigest: '1'.repeat(64),
            chatTemplateDigest: '2'.repeat(64),
            toolsDigest: '3'.repeat(64),
            grammarDigest: '4'.repeat(64),
            backendSettingsDigest: '5'.repeat(64),
            visibilityNamespace: 'pl-2:edit',
        };
        const baseParts = {
            securityPolicy: 'Namespace: pl-2\r\nRead-only outside tickets.',
            toolVocabulary: 'Tools: read, search, edit, run_check, need_context, finish.',
            phaseGrammar: 'Grammar: phaseWire(edit)',
            frozenContract: 'Obligation: R-2',
            sourceTickets: [
                { id: 'T-req', content: 'required code', optional: false },
                { id: 'T-opt-1', content: 'a'.repeat(400), optional: true },
                { id: 'T-opt-2', content: 'b'.repeat(400), optional: true },
            ],
            deltaRequest: 'Apply fix.',
        };

        const p1 = buildByteStablePrefix(keyInputs, baseParts);
        const p2 = buildByteStablePrefix(keyInputs, { ...baseParts, deltaRequest: 'Different delta.' });
        assert.equal(p1.staticPrefixDigest, p2.staticPrefixDigest, 'static prefix bytes must stay identical across deltas');
        assert.equal(p1.staticPrefix.includes('\r'), false, 'must normalize to LF');

        assert.throws(
            () => buildByteStablePrefix(keyInputs, { ...baseParts, securityPolicy: 'Generated at 2026-11-29T01:00:00Z' }),
            /timestamps or ephemeral/i,
        );
        assert.throws(
            () => buildByteStablePrefix(keyInputs, { ...baseParts, securityPolicy: 'Session dir: /tmp/ordinary-sess-1/work' }),
            /timestamps or ephemeral/i,
        );

        // Exact 75% threshold (75 of 100 usable tokens) MUST trigger optional-ticket compaction!
        const exact75 = compactContextAtThreshold(
            {
                securityPolicy: 'a',
                toolVocabulary: 'b',
                phaseGrammar: 'c',
                frozenContract: 'd',
                sourceTickets: [{ id: 'T-opt', content: 'opt', optional: true }],
                deltaRequest: 'e',
            },
            {
                maxContextTokens: 150,
                reserveOutputTokens: 50, // usable = 100, 75% = 75
                estimateTokens: (text) => (text.includes('T-opt') ? 75 : 40),
            },
        );
        assert.equal(exact75.compacted, true, 'must trigger compaction at exact 75% usable context');
        assert.deepEqual(exact75.evictedTicketIds, ['T-opt']);

        const compacted = compactContextAtThreshold(baseParts, {
            maxContextTokens: 400,
            reserveOutputTokens: 100,
        });
        assert.equal(compacted.compacted, true);
        assert.ok(compacted.evictedTicketIds.includes('T-opt-2'), 'must evict optional tickets in deterministic reverse order');
        assert.ok(compacted.parts.sourceTickets.some((t) => t.id === 'T-req'), 'required tickets must never be evicted');
    });
});
