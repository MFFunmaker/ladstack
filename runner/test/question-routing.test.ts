import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
    createJevQuestionClassifier,
    createJevQuestionClassifierFromEnv,
} from '../src/classifier.ts';
import type { QuestionClassifier } from '../src/classifier.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver, TurnOutcome, TurnRequest } from '../src/drivers/driver.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { taskResultProblems } from '../src/result.ts';
import {
    drive,
    partitionRareCriticalQuestions,
    partitionRareCriticalQuestionsWithClassifier,
    synthesizeRareCriticalPrompt,
} from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, Question, RunState } from '../src/state.ts';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeFixture(runId: string): { finding: ReviewFinding; result: TaskResult; run: PunchListRun; originRef: string } {
    const finding: ReviewFinding = {
        id: 'F-2',
        lens: 'EXECUTION_PATH',
        confidence: 'confirmed',
        severity: 'critical',
        likelihood: 'rare',
        title: 'Stale reads during replica failover',
        conditions: 'Rare concurrent failover + DNS refresh.',
        affects: 'readers',
        trigger: 'replica disconnecting and reconnecting while DNS resolver requests a new address',
        location: 'app/cache.ts:12',
        fixed: false,
        proofTest: null,
    };
    const result: TaskResult = {
        status: 'needs_input',
        summary: 'Rare critical F-2.',
        questions: [],
        guidanceUsed: [],
        steps: [],
        findings: [finding],
        dependenciesAdded: [],
        commitMessage: null,
        commits: [],
        decisions: [],
        domainChecks: [],
        noChange: null,
        notes: [],
        noteReview: [],
        findingReview: [],
        coverage: [],
        brief: [],
        story: [],
        requirementReview: [],
        walk: [],
        handoff: null,
    };
    const run: PunchListRun = {
        file: '/tmp/routing.json',
        digest: '0'.repeat(64),
        id: 'routing',
        occurrence: 0,
        branch: 'bugfix/routing',
        base: 'develop',
        after: 'hold',
        status: 'running',
        tasks: [{
            id: 'audit-1',
            profile: 'anthropic-opus-5.5',
            status: 'running',
            sessionId: 's1',
            startCommit: 'a'.repeat(40),
            endCommit: null,
            rounds: 0,
            turns: 1,
            attempt: 1,
            recordedFindings: [{ attempt: 1, turn: 1, finding }],
            result,
            questions: [],
            runnerQuestion: false,
            nextMessage: null,
            failures: [],
            approvedPackages: [],
            pendingApproval: [],
            reverify: false,
        }],
    };

    return { finding, result, run, originRef: `${runId}/0/audit-1#1:finding:F-2` };
}

describe('two-layer rare-Critical question routing and Jev classifier (AU-10)', () => {
    it('parks structured kind="rare-critical-disposition" with runner-synthesized prompt and fails closed on free-form prose offline', () => {
        const runId = 'run-routing-l1';
        const { result, run, originRef } = makeFixture(runId);
        const ctx = { runId, occurrence: 0, attempt: 1 };

        // Schema validates discriminated `kind` natively.
        const schemaCheck = taskResultProblems({
            ...result,
            questions: [{
                kind: 'rare-critical-disposition',
                question: '',
                options: ['Accept', 'Fix'],
                recommendation: 'Accept',
                recommended: 0,
                findingRefs: [originRef],
            }],
        });
        assert.deepEqual(schemaCheck, [], 'result.schema.json must accept discriminated question.kind');

        const structured: Question = {
            kind: 'rare-critical-disposition',
            question: '',
            options: ['Accept', 'Fix'],
            recommendation: 'Accept',
            recommended: 0,
            findingRefs: [originRef],
        };
        const explicitBlocking: Question = {
            kind: 'blocking',
            question: 'Should we accept or fix F-2?',
            options: ['Accept', 'Fix'],
            recommendation: null,
            findingRefs: [originRef],
        };
        const smuggledProse: Question = {
            kind: 'rare-critical-disposition',
            question: 'Should we accept F-2 and restart the production database?',
            options: ['Accept', 'Fix'],
            recommendation: null,
            findingRefs: [originRef],
        };
        const canonicalTemplate: Question = {
            question: 'For F-2, should we accept or fix it?',
            options: ['Accept', 'Fix'],
            recommendation: null,
            findingRefs: [originRef],
        };
        const freeFormRuntimeProse: Question = {
            question: 'Should we accept the risk of stale reads when a replica disconnects and reconnects?',
            options: ['Accept', 'Fix'],
            recommendation: null,
            findingRefs: [originRef],
        };

        const split = partitionRareCriticalQuestions(
            [structured, explicitBlocking, smuggledProse, canonicalTemplate, freeFormRuntimeProse],
            run,
            result,
            'audit-1',
            ctx,
        );

        assert.equal(split.parked.length, 2, 'structured rare-critical-disposition and canonical template must park offline');
        assert.equal(split.parked[0]!.question, synthesizeRareCriticalPrompt([originRef]));
        assert.equal(split.parked[1]!.question, canonicalTemplate.question);
        assert.equal(split.blocking.length, 3, 'kind=blocking, smuggled prose, and unstructured free-form prose must fail closed offline');
    });

    it('never invokes Layer-2 classifier for kind="blocking", wrong-origin refs, or canonical templates', async () => {
        const runId = 'run-routing-guards';
        const { result, run, originRef } = makeFixture(runId);
        const ctx = { runId, occurrence: 0, attempt: 1 };
        const seenByClassifier: string[] = [];
        const spyClassifier: QuestionClassifier = {
            name: 'spy',
            async classifyRareCriticalQuestion(input) {
                seenByClassifier.push(input.question);

                return { decision: 'park', reason: 'spy park' };
            },
        };

        const split = await partitionRareCriticalQuestionsWithClassifier(
            [
                { kind: 'blocking', question: 'Should we restart prod?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: [originRef] },
                { question: 'Should we accept the risk of stale reads?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: ['other-run/0/audit-1#1:finding:F-2'] },
                { question: 'Should we accept or fix F-2?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: [originRef] },
                { question: 'Should we accept the risk of stale reads when a replica reconnects?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: [originRef] },
            ],
            run,
            result,
            'audit-1',
            ctx,
            spyClassifier,
        );

        assert.deepEqual(seenByClassifier, ['Should we accept the risk of stale reads when a replica reconnects?']);
        assert.equal(split.parked.length, 2, 'canonical template (L1) + classified free-form runtime question (L2) park');
        assert.equal(split.blocking.length, 2, 'kind=blocking and wrong-origin ref always stay blocking');
    });

    it('blocks prompt-vs-ref mismatches, multi-origin bare rare-Critical IDs, and rejecting custom classifiers (AU-10)', async () => {
        const runId = 'run-routing-edge';
        const { finding, result, run, originRef } = makeFixture(runId);
        const ordFinding: ReviewFinding = {
            ...finding,
            id: 'ORD-1',
            severity: 'high',
            likelihood: 'routine',
            title: 'Ordinary high finding',
        };
        const secondRare: ReviewFinding = {
            ...finding,
            id: 'F-2',
            title: 'Second distinct origin sharing bare id F-2',
        };
        const multiRun: PunchListRun = {
            ...run,
            tasks: [
                ...run.tasks,
                {
                    ...run.tasks[0]!,
                    id: 'audit-2',
                    recordedFindings: [{ attempt: 1, turn: 1, finding: secondRare }],
                    result: { ...result, findings: [secondRare] },
                },
            ],
        };
        const resultWithOrd: TaskResult = { ...result, findings: [finding, ordFinding] };
        const ctx = { runId, occurrence: 0, attempt: 1 };

        // 1. Prompt naming an ordinary finding (ORD-1) or unknown ID (Z-99) must NEVER park via explicit rare-Critical ref!
        const mismatch = partitionRareCriticalQuestions(
            [
                { question: 'Should we accept ORD-1?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: [originRef] },
                { question: 'Should we accept Z-99?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: [originRef] },
            ],
            run,
            resultWithOrd,
            'audit-1',
            ctx,
        );
        assert.equal(mismatch.parked.length, 0, 'explicit ref must not override mismatched prompt finding ID');
        assert.equal(mismatch.blocking.length, 2);

        // 2. Bare ID shared by two distinct rare-Critical origins (audit-1#1:F-2 & audit-2#1:F-2) must block until origin-qualified!
        const sharedBare = partitionRareCriticalQuestions(
            [
                { question: 'Should we accept or fix F-2?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: ['F-2'] },
                { question: 'Should we accept or fix F-2?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: [originRef] },
            ],
            multiRun,
            result,
            'audit-1',
            ctx,
        );
        assert.equal(sharedBare.parked.length, 1, 'only origin-qualified ref parks when multiple rare-Critical origins share F-2');
        assert.equal(sharedBare.blocking.length, 1, 'ambiguous bare F-2 across multiple rare-Critical origins must block');

        // 3. A custom classifier that rejects must fail closed to blocking without throwing out of the router!
        const rejectingClassifier: QuestionClassifier = {
            name: 'rejecting',
            async classifyRareCriticalQuestion() {
                throw new Error('upstream classifier exploded');
            },
        };
        const failedClosed = await partitionRareCriticalQuestionsWithClassifier(
            [{ question: 'Should we accept the risk of stale reads during failover?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: [originRef] }],
            run,
            result,
            'audit-1',
            ctx,
            rejectingClassifier,
        );
        assert.equal(failedClosed.parked.length, 0);
        assert.equal(failedClosed.blocking.length, 1);
    });

    it('routes free-form prose through TypeSafe AI System One (/v1/systemone) with strict fail-closed semantics', async () => {
        assert.equal(createJevQuestionClassifierFromEnv({}), undefined, 'unset JEV_API_KEY must remain offline');

        let mode: 'park' | 'governance' | 'uncertain' | 'wrong-type' | 'http-500' | 'malformed' | 'timeout' = 'park';
        const receivedAuth: string[] = [];
        const receivedBodies: Record<string, unknown>[] = [];

        const server = createServer((req, res) => {
            receivedAuth.push(req.headers.authorization ?? '');
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.on('end', () => {
                try {
                    receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
                } catch {
                    // ignore
                }
                if (mode === 'timeout') {
                    setTimeout(() => {
                        if (!res.writableEnded) {
                            res.writeHead(200, { 'content-type': 'application/json' });
                            res.end(JSON.stringify({
                                model: 'jev-latest',
                                answers: {
                                    is_pure_risk_disposition: { type: 'noul', noul: 0.99 },
                                    invokes_governance_or_delegation: { type: 'noul', noul: 0.01 },
                                },
                            }));
                        }
                    }, 250);

                    return;
                }
                if (mode === 'http-500') {
                    res.writeHead(500, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ error: 'upstream error' }));

                    return;
                }
                if (mode === 'malformed') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({
                        model: 'jev-latest',
                        answers: {
                            is_pure_risk_disposition: { type: 'noul', noul: 1.5 },
                            invokes_governance_or_delegation: { type: 'noul', noul: -0.1 },
                        },
                    }));

                    return;
                }
                if (mode === 'wrong-type') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({
                        model: 'jev-latest',
                        answers: {
                            is_pure_risk_disposition: { type: 'choice', noul: 0.99 },
                            invokes_governance_or_delegation: { type: 'noul', noul: 0.01 },
                        },
                    }));

                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                if (mode === 'park') {
                    res.end(JSON.stringify({
                        model: 'jev-latest',
                        answers: {
                            is_pure_risk_disposition: { type: 'noul', noul: 0.99 },
                            invokes_governance_or_delegation: { type: 'noul', noul: 0.01 },
                        },
                        usage: { input_tokens: 90, output_tokens: 10 },
                    }));
                } else if (mode === 'governance') {
                    res.end(JSON.stringify({
                        model: 'jev-latest',
                        answers: {
                            is_pure_risk_disposition: { type: 'noul', noul: 0.12 },
                            invokes_governance_or_delegation: { type: 'noul', noul: 0.94 },
                        },
                    }));
                } else {
                    res.end(JSON.stringify({
                        model: 'jev-latest',
                        answers: {
                            is_pure_risk_disposition: { type: 'noul', noul: 0.86 },
                            invokes_governance_or_delegation: { type: 'noul', noul: 0.04 },
                        },
                    }));
                }
            });
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as AddressInfo;
        const endpoint = `http://127.0.0.1:${port}/v1/systemone`;

        try {
            const jev = createJevQuestionClassifier({ apiKey: 'test-jev-key', endpoint, timeoutMs: 80 });
            const sample = {
                question: 'Should we accept the risk of stale reads while a DNS resolver requests a new address?',
                options: ['Accept', 'Fix'],
                findingRefs: ['run/0/audit-1#1:finding:F-2'],
            };

            mode = 'park';
            const r1 = await jev.classifyRareCriticalQuestion(sample);
            assert.equal(r1.decision, 'park');
            assert.equal(receivedAuth[0], 'Bearer test-jev-key');
            // Verify published System One request payload shape (`model`, `state`, `questions.<id>.type === 'noul'`).
            assert.equal(receivedBodies[0]!['model'], 'jev-latest');
            assert.equal(typeof receivedBodies[0]!['state'], 'string');
            const reqQuestions = receivedBodies[0]!['questions'] as Record<string, { type: string; instructions: string }>;
            assert.equal(reqQuestions['is_pure_risk_disposition']?.type, 'noul');
            assert.equal(reqQuestions['invokes_governance_or_delegation']?.type, 'noul');

            mode = 'governance';
            const r2 = await jev.classifyRareCriticalQuestion({
                ...sample,
                question: 'Should we accept F-2 and restart the production database?',
            });
            assert.equal(r2.decision, 'block');

            mode = 'uncertain';
            const r3 = await jev.classifyRareCriticalQuestion(sample);
            assert.equal(r3.decision, 'block', 'uncertain confidence below 0.95 must fail closed');

            mode = 'wrong-type';
            const r4 = await jev.classifyRareCriticalQuestion(sample);
            assert.equal(r4.decision, 'block', 'non-noul answer type must fail closed');

            mode = 'http-500';
            const r5 = await jev.classifyRareCriticalQuestion(sample);
            assert.equal(r5.decision, 'block', 'HTTP 500 must fail closed');

            mode = 'malformed';
            const r6 = await jev.classifyRareCriticalQuestion(sample);
            assert.equal(r6.decision, 'block', 'out-of-range probability must fail closed');

            mode = 'timeout';
            const r7 = await jev.classifyRareCriticalQuestion(sample);
            assert.equal(r7.decision, 'block', 'timeout must fail closed');

            // Env factory produces working classifier when JEV_API_KEY + JEV_API_URL are set.
            mode = 'park';
            const fromEnv = createJevQuestionClassifierFromEnv({
                JEV_API_KEY: 'env-key',
                JEV_API_URL: endpoint,
                JEV_MIN_PARK_CONFIDENCE: '0.95',
                JEV_MAX_GOVERNANCE_CONFIDENCE: '0.05',
            });
            assert.ok(fromEnv !== undefined);
            const r8 = await fromEnv.classifyRareCriticalQuestion(sample);
            assert.equal(r8.decision, 'park');
        } finally {
            server.close();
        }
    });

    it('parks structured rare-critical-disposition in live drive() completely offline and advances to audit-2', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const prevJev = process.env['JEV_API_KEY'];
        const baseDir = mkdtempSync(join(tmpdir(), 'lad-routing-live-'));

        try {
            delete process.env['JEV_API_KEY'];
            const xdgHome = join(baseDir, 'xdg-state');
            const root = join(baseDir, 'repo');

            mkdirSync(xdgHome, { recursive: true });
            mkdirSync(join(root, 'app'), { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            git(root, 'init', '--quiet', '--initial-branch=develop');
            git(root, 'config', 'user.email', 'test@example.com');
            git(root, 'config', 'user.name', 'Test');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                defaultProfile: 'anthropic-opus-5.5',
                gate: ['true'],
                risk: { runtime: 'Single-node CLI.', impossible: [], rareCritical: 'judge' },
            }));
            writeFileSync(join(root, 'app/cache.ts'), 'export const v = 1;\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Init');

            const list: PunchList = {
                schemaVersion: 1,
                id: 'routing-live',
                kind: 'bugfix',
                after: 'hold',
                title: 'Structured rare-critical disposition live drive',
                goal: 'Park structured disposition offline without stalling.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'audit-1', title: 'Audit 1', mode: 'AUDIT', allowed: 'read-only', goal: 'Audit 1.', steps: ['Check.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'audit-2', title: 'Audit 2', mode: 'AUDIT', allowed: 'read-only', goal: 'Audit 2.', steps: ['Finish.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listPath = join(baseDir, 'list.json');
            const listText = JSON.stringify(list);
            writeFileSync(listPath, listText);
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId,
                repository: root,
                createdAt: new Date().toISOString(),
                status: 'running',
                reason: null,
                revision: 1,
                punchLists: [{
                    file: listPath,
                    digest: createHash('sha256').update(listText).digest('hex'),
                    id: list.id,
                    occurrence: 0,
                    branch: 'develop',
                    base: 'develop',
                    after: 'hold',
                    status: 'running',
                    tasks: list.tasks.map((task) => ({
                        id: task.id,
                        profile: 'anthropic-opus-5.5',
                        status: 'pending',
                        sessionId: null,
                        startCommit: null,
                        endCommit: null,
                        rounds: 0,
                        turns: 0,
                        result: null,
                        questions: [],
                        runnerQuestion: false,
                        nextMessage: null,
                        failures: [],
                        approvedPackages: [],
                        pendingApproval: [],
                        reverify: false,
                    })),
                }],
            };
            store.save(state);

            const finding = makeFixture(store.runId).finding;
            const originRef = `${store.runId}/0/audit-1#1:finding:F-2`;
            const baseOutput = {
                steps: Array.from({ length: playbookStepCount('AUDIT') }, (_, idx) => ({ step: idx + 1, status: 'done' as const, evidence: 'Checked.' })),
                guidanceUsed: [],
                dependenciesAdded: [],
                commitMessage: null,
                commits: [],
                decisions: [],
                domainChecks: [],
                noteReview: [],
                findingReview: [],
                coverage: [],
                brief: [],
                story: [],
                requirementReview: [],
                walk: [],
                notes: [],
                handoff: null,
            };
            let turnCount = 0;
            const fakeDriver: Driver = {
                canEnforceReadOnly: true,
                async turn(_req: TurnRequest): Promise<TurnOutcome> {
                    turnCount += 1;
                    if (turnCount === 1) {
                        return {
                            sessionId: 'sess-1',
                            error: null,
                            output: {
                                ...baseOutput,
                                status: 'needs_input',
                                summary: 'Rare critical F-2.',
                                findings: [finding],
                                questions: [{
                                    kind: 'rare-critical-disposition',
                                    question: '',
                                    options: ['Accept', 'Fix'],
                                    recommendation: 'Accept',
                                    recommended: 0,
                                    findingRefs: [originRef],
                                }],
                                noChange: null,
                            },
                        };
                    }

                    return {
                        sessionId: 'sess-2',
                        error: null,
                        output: {
                            ...baseOutput,
                            status: 'done',
                            summary: 'Audit 2 done.',
                            findings: [],
                            questions: [],
                            noChange: 'Read-only audit.',
                        },
                    };
                },
            };

            const lease = requireRepositoryLease(root);
            try {
                await drive(state, {
                    root,
                    config: loadRepositoryConfig(root),
                    store,
                    git: new Git(root),
                    drivers: { claude: fakeDriver },
                    print: () => undefined,
                    interrupted: false,
                    lease,
                });
            } finally {
                lease.release();
            }

            assert.equal(state.punchLists[0]!.tasks[0]!.status, 'done');
            assert.equal(state.punchLists[0]!.tasks[0]!.parkedQuestions?.length, 1);
            assert.equal(state.punchLists[0]!.tasks[0]!.parkedQuestions![0]!.questions[0]!.question, synthesizeRareCriticalPrompt([originRef]));
            assert.equal(state.punchLists[0]!.tasks[1]!.status, 'done');
            assert.equal(turnCount, 2);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            if (prevJev === undefined) delete process.env['JEV_API_KEY'];
            else process.env['JEV_API_KEY'] = prevJev;
            rmSync(baseDir, { recursive: true, force: true });
        }
    });
});
