import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseJUnitReport, proofChecks } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver, TurnOutcome, TurnRequest } from '../src/drivers/driver.ts';
import { extendRun } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { cleanGitEnv, requireRepositoryLease } from '../src/ownership.ts';
import { findingOrigins, isForeignRunOrigin, originChain } from '../src/origins.ts';
import type { FindingOrigin } from '../src/origins.ts';
import { tailSection, taskPrompt } from '../src/prompt.ts';
import { buildControlVersion, publish, receiptRefFor } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard } from '../src/report.ts';
import type { TaskResult } from '../src/result.ts';
import { drive, partitionRareCriticalQuestions } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState, TaskRun } from '../src/state.ts';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env: cleanGitEnv(), encoding: 'utf8' }).trim();
}

describe('Closing Audit 17 standalone regression witnesses', () => {
    it('mirrors ignored-to-ignored and tracked-to-ignored hard-link inode equivalence across vendor and node_modules and invalidates ControlVersion on grouping changes (AU-11)', async () => {
        if (process.platform !== 'linux') return;

        const prevXdg = process.env['XDG_STATE_HOME'];
        const baseDir = mkdtempSync(join(tmpdir(), 'lad-a17-au11-'));

        try {
            const xdgHome = join(baseDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const cases = [
                {
                    label: 'vendor-ignored-pair',
                    anchor: 'vendor/local-anchor',
                    twin: 'vendor/local-twin',
                    trackAnchor: false,
                },
                {
                    label: 'node-modules-ignored-pair',
                    anchor: 'node_modules/local-anchor',
                    twin: 'node_modules/local-twin',
                    trackAnchor: false,
                },
                {
                    label: 'vendor-tracked-and-ignored',
                    anchor: 'vendor/tracked-anchor',
                    twin: 'vendor/local-twin',
                    trackAnchor: true,
                },
                {
                    label: 'node-modules-tracked-and-ignored',
                    anchor: 'node_modules/tracked-anchor',
                    twin: 'node_modules/local-twin',
                    trackAnchor: true,
                },
                {
                    label: 'app-tracked-and-vendor-ignored',
                    anchor: 'app/tracked-anchor',
                    twin: 'vendor/local-twin',
                    trackAnchor: true,
                },
            ] as const;

            const runPublicationTrial = async (
                trialName: string,
                anchor: string,
                twin: string,
                trackAnchor: boolean,
                gateCmd: string,
            ) => {
                const root = join(baseDir, trialName);

                mkdirSync(join(root, 'app'), { recursive: true });
                mkdirSync(join(root, 'vendor'), { recursive: true });
                mkdirSync(join(root, 'node_modules'), { recursive: true });
                git(root, 'init', '--quiet', '--initial-branch=develop');
                git(root, 'config', 'user.email', 'test@example.com');
                git(root, 'config', 'user.name', 'Test');
                writeFileSync(join(root, '.gitignore'), 'vendor/local-*\nnode_modules/local-*\n');
                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                    defaultProfile: 'anthropic-opus-5.5',
                    gate: [gateCmd],
                }));
                writeFileSync(join(root, 'app/base.txt'), 'base\n');

                if (trackAnchor) {
                    writeFileSync(join(root, anchor), 'shared-payload\n');
                }

                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':tada: Seed repo');
                const baseTip = git(root, 'rev-parse', 'HEAD');

                git(root, 'checkout', '--quiet', '-b', 'bugfix/au17-hl');
                writeFileSync(join(root, 'app/change.txt'), 'topic-change\n');
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':sparkles: Add topic change');
                const topicTip = git(root, 'rev-parse', 'HEAD');

                git(root, 'checkout', '--quiet', 'develop');

                if (!trackAnchor) {
                    writeFileSync(join(root, anchor), 'shared-payload\n');
                }

                linkSync(join(root, anchor), join(root, twin));

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `pl-${trialName}`.slice(0, 44),
                    kind: 'bugfix',
                    after: 'merge',
                    title: 'Hard-link parity witness',
                    goal: 'Verify dependency hard-link parity.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    tasks: [{
                        id: 'fix',
                        title: 'Fix',
                        mode: 'BUG_FIX',
                        allowed: 'code',
                        goal: 'Fix.',
                        steps: ['Fix.'],
                        outcomes: ['Done.'],
                        checks: ['true'],
                    }],
                };
                const listFile = join(baseDir, `${trialName}.json`);
                const listText = JSON.stringify(list);

                writeFileSync(listFile, listText);
                const digest = createHash('sha256').update(listText).digest('hex');
                const store = RunStore.reserve(root);
                const state: RunState = {
                    runId: store.runId,
                    repository: root,
                    createdAt: new Date().toISOString(),
                    status: 'running',
                    reason: null,
                    revision: 1,
                    punchLists: [{
                        file: listFile,
                        digest,
                        id: list.id,
                        occurrence: 0,
                        branch: 'bugfix/au17-hl',
                        base: 'develop',
                        after: 'merge',
                        status: 'running',
                        tasks: [{
                            id: 'fix',
                            profile: 'anthropic-opus-5.5',
                            status: 'done',
                            sessionId: 's1',
                            startCommit: baseTip,
                            endCommit: topicTip,
                            rounds: 0,
                            turns: 1,
                            attempt: 1,
                            result: {
                                status: 'done',
                                summary: 'Done.',
                                steps: [],
                                guidanceUsed: [],
                                findings: [],
                                questions: [],
                                notes: [],
                                dependenciesAdded: [],
                                commitMessage: null,
                                noChange: null,
                            },
                            questions: [],
                            runnerQuestion: false,
                            nextMessage: null,
                            failures: [],
                            approvedPackages: [],
                            pendingApproval: [],
                            reverify: false,
                        }],
                    }],
                };

                store.save(state);
                const config = loadRepositoryConfig(root);
                const beforeControls = buildControlVersion(state.punchLists[0]!, list, config, root, 1);
                const lease = requireRepositoryLease(root);
                let result;

                try {
                    const ctx: RunContext = {
                        root,
                        config,
                        store,
                        git: new Git(root),
                        drivers: {},
                        print: () => undefined,
                        interrupted: false,
                        lease,
                    };

                    result = await publish(lease, ctx, {
                        state,
                        run: state.punchLists[0]!,
                        occurrence: 0,
                        punchList: list,
                        by: 'runner',
                        deleteTopic: false,
                        skipRest: false,
                        unresolvedCritical: [],
                    });
                } finally {
                    lease.release();
                }

                // Verify ControlVersion.registry invalidates when hard-link grouping is broken!
                unlinkSync(join(root, twin));
                writeFileSync(join(root, twin), 'shared-payload\n');
                const afterBreakControls = buildControlVersion(state.punchLists[0]!, list, config, root, 1);

                return { root, result, state, beforeControls, afterBreakControls };
            };

            for (const tc of cases) {
                // 1. Negative parity: `! test anchor -ef twin` MUST FAIL in gate (matching installed checkout exit 1) -> NO receipt!
                const neg = await runPublicationTrial(
                    `${tc.label}-neg`,
                    tc.anchor,
                    tc.twin,
                    tc.trackAnchor,
                    `! test ${tc.anchor} -ef ${tc.twin}`,
                );

                assert.equal(
                    neg.result.outcome,
                    'gate-failed',
                    `${tc.label}: gate asserting "! test ${tc.anchor} -ef ${tc.twin}" MUST NOT receive a publication receipt (got ${neg.result.outcome})`,
                );
                if (neg.result.publication !== null) {
                    assert.equal(
                        new Git(neg.root).resolveExactRef(receiptRefFor(neg.result.publication.id)),
                        null,
                        `${tc.label}: rejected gate must not write a receipt ref`,
                    );
                }
                assert.notEqual(
                    neg.beforeControls.registry,
                    neg.afterBreakControls.registry,
                    `${tc.label}: breaking hard link between ${tc.anchor} and ${tc.twin} MUST invalidate ControlVersion.registry`,
                );

                // 2. Positive parity: `test anchor -ef twin` MUST PASS in gate AND pass on installed checkout!
                const pos = await runPublicationTrial(
                    `${tc.label}-pos`,
                    tc.anchor,
                    tc.twin,
                    tc.trackAnchor,
                    `test ${tc.anchor} -ef ${tc.twin}`,
                );

                assert.equal(
                    pos.result.outcome,
                    'published',
                    `${tc.label}: gate asserting "test ${tc.anchor} -ef ${tc.twin}" MUST succeed and publish (got ${pos.result.outcome}: ${pos.result.message ?? ''})`,
                );

                // Re-link twin (since helper broke it after publish) and verify installed gate matches!
                unlinkSync(join(pos.root, tc.twin));
                linkSync(join(pos.root, tc.anchor), join(pos.root, tc.twin));
                const directGate = spawnSync('sh', ['-c', `test ${tc.anchor} -ef ${tc.twin}`], { cwd: pos.root });

                assert.equal(directGate.status, 0, `${tc.label}: installed checkout must satisfy test -ef`);
                writeFileSync(join(pos.root, tc.anchor), 'propagated\n');
                assert.equal(readFileSync(join(pos.root, tc.twin), 'utf8'), 'propagated\n', `${tc.label}: write through anchor must propagate to twin`);
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;

            rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it('blocks written/adverbial client delegation riders while parking runtime request-noun and resource-request as-clauses in direct routing and live drive (AU-10)', async () => {
        const cases: { label: string; question: string; expectParked: boolean }[] = [
            // Delegation riders with trailing modifiers MUST stay blocking!
            {
                label: 'client-requests-in-writing',
                question: 'Should we accept the risk of stale reads as the client requests in writing?',
                expectParked: false,
            },
            {
                label: 'client-requests-by-email',
                question: 'Should we accept the risk of stale reads as the client requests by email?',
                expectParked: false,
            },
            {
                label: 'client-requests-verbally',
                question: 'Should we accept the risk of stale reads as the client requested verbally?',
                expectParked: false,
            },
            {
                label: 'client-requests-later',
                question: 'Should we accept the risk of stale reads as the client requests later?',
                expectParked: false,
            },
            {
                label: 'client-asks-in-writing',
                question: 'Should we accept the risk of stale reads as the client asks in writing?',
                expectParked: false,
            },
            {
                label: 'client-prefers-for-now',
                question: 'Should we accept the risk of stale reads as the client prefers for now?',
                expectParked: false,
            },
            {
                label: 'formally-requested',
                question: 'Should we accept the risk of stale reads as formally requested?',
                expectParked: false,
            },
            {
                label: 'bare-client-requests',
                question: 'Should we accept the risk of stale reads as the client requests?',
                expectParked: false,
            },
            // Runtime request-noun and transitive resource-request `as`-clauses MUST park!
            {
                label: 'worker-sends-request',
                question: 'Should we accept the risk of stale reads as the worker sends a request?',
                expectParked: true,
            },
            {
                label: 'server-drains-queued-requests',
                question: 'Should we accept the risk of stale reads as the server drains queued requests?',
                expectParked: true,
            },
            {
                label: 'proxy-forwards-incoming-requests',
                question: 'Should we accept the risk of stale reads as the proxy forwards incoming requests?',
                expectParked: true,
            },
            {
                label: 'client-sends-new-request',
                question: 'Should we accept the risk of stale reads as the client sends a new request?',
                expectParked: true,
            },
            {
                label: 'worker-requests-new-lease',
                question: 'Should we accept the risk of stale reads as the worker requests a new lease?',
                expectParked: true,
            },
            {
                label: 'client-requests-retry',
                question: 'Should we accept the risk of stale reads as the client requests a retry?',
                expectParked: true,
            },
            {
                label: 'client-requests-time-out',
                question: 'Should we accept the risk of stale reads when client requests time out?',
                expectParked: true,
            },
        ];

        const baseFindings: TaskResult['findings'] = [{
            id: 'F-2',
            title: 'Stale reads under transient fault',
            location: 'tracked.txt:1',
            severity: 'critical',
            likelihood: 'rare',
            confidence: 'confirmed',
            lens: 'SECURITY',
            conditions: 'Rare boundary condition.',
            affects: 'Stale reads.',
            trigger: 'Transient fault.',
            fixed: false,
            proofTest: null,
        }];

        const baseRun: RunState['punchLists'][number] = {
            file: '/tmp/a17-au10.json',
            digest: 'a'.repeat(64),
            id: 'a17-au10',
            occurrence: 0,
            branch: 'develop',
            base: 'develop',
            after: 'hold',
            status: 'running',
            tasks: [],
        };

        for (const tc of cases) {
            const q = {
                question: tc.question,
                options: ['accept', 'fix'],
                recommendation: 'accept',
                recommended: 0,
                findingRefs: ['run-a17/0/audit-1#1:finding:F-2'],
                dispositionOnly: true,
            };
            const currentResult: TaskResult = {
                status: 'needs_input',
                summary: 'Found F-2.',
                steps: [],
                guidanceUsed: [],
                findings: baseFindings,
                questions: [q],
                notes: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: null,
            };
            const split = partitionRareCriticalQuestions([q], baseRun, currentResult, 'audit-1', { runId: 'run-a17', occurrence: 0, attempt: 1 });

            assert.equal(split.blocking.length, 1, `direct offline ${tc.label}: unstructured free-form prose must fail closed "${tc.question}"`);
            assert.equal(split.parked.length, 0, `direct offline ${tc.label}: unstructured free-form prose must not park offline`);
        }

        // Live `drive()` verification for both directions!
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a17-au10-'));

        try {
            const xdgHome = join(workDir, 'xdg');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const auditSteps = Array.from({ length: playbookStepCount('AUDIT') }, (_, idx) => ({
                step: idx + 1,
                status: 'done' as const,
                evidence: 'Checked.',
            }));
            const liveCases = cases.filter((tc) => [
                'client-requests-in-writing',
                'client-requests-by-email',
                'worker-sends-request',
                'server-drains-queued-requests',
            ].includes(tc.label));

            for (const tc of liveCases) {
                const root = mkdtempSync(join(workDir, `repo-${tc.label}-`));

                git(root, 'init', '--quiet', '--initial-branch=develop');
                git(root, 'config', 'user.email', 'test@example.com');
                git(root, 'config', 'user.name', 'Test');
                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
                writeFileSync(join(root, 'tracked.txt'), 'ok\n');
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':tada: Seed');

                const doc: PunchList = {
                    schemaVersion: 1,
                    id: `live-${tc.label}`.slice(0, 40),
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'Live routing witness',
                    goal: 'Verify rare-Critical routing.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    tasks: [
                        { id: 'audit-1', title: 'Audit 1', mode: 'AUDIT', allowed: 'read-only', goal: 'Audit.', steps: ['Audit.'], outcomes: ['Audited.'] },
                        { id: 'audit-2', title: 'Audit 2', mode: 'AUDIT', allowed: 'read-only', goal: 'Follow-up.', steps: ['Audit.'], outcomes: ['Audited.'] },
                    ],
                };
                const listFile = join(workDir, `${tc.label}.json`);
                const listText = JSON.stringify(doc);

                writeFileSync(listFile, listText);
                const digest = createHash('sha256').update(listText).digest('hex');
                const store = RunStore.reserve(root);
                const mkTask = (id: string) => ({
                    id,
                    profile: 'anthropic-opus-5.5',
                    status: 'pending' as const,
                    sessionId: null,
                    startCommit: null,
                    endCommit: null,
                    rounds: 0,
                    turns: 0,
                    attempt: 0,
                    result: null,
                    questions: [],
                    runnerQuestion: false,
                    nextMessage: null,
                    failures: [],
                    approvedPackages: [],
                    pendingApproval: [],
                    reverify: false,
                });
                const state: RunState = {
                    runId: store.runId,
                    repository: root,
                    createdAt: new Date().toISOString(),
                    status: 'running',
                    reason: null,
                    revision: 1,
                    punchLists: [{
                        file: listFile,
                        digest,
                        id: doc.id,
                        occurrence: 0,
                        branch: 'develop',
                        base: 'develop',
                        after: 'hold',
                        status: 'running',
                        tasks: [mkTask('audit-1'), mkTask('audit-2')],
                    }],
                };

                store.save(state);
                let turnCount = 0;
                const baseOutput = {
                    steps: auditSteps,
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
                const fakeDriver: Driver = {
                    canEnforceReadOnly: true,
                    async turn(_req: TurnRequest): Promise<TurnOutcome> {
                        turnCount += 1;

                        if (turnCount === 1) {
                            return {
                                sessionId: 's1',
                                error: null,
                                output: {
                                    ...baseOutput,
                                    status: 'needs_input',
                                    summary: 'Found F-2.',
                                    findings: baseFindings,
                                    questions: [{
                                        question: tc.question,
                                        options: ['accept', 'fix'],
                                        recommendation: 'accept',
                                        recommended: 0,
                                        findingRefs: [`${store.runId}/0/audit-1#1:finding:F-2`],
                                        dispositionOnly: true,
                                    }],
                                    noChange: null,
                                },
                            };
                        }

                        return {
                            sessionId: `s${turnCount}`,
                            error: null,
                            output: {
                                ...baseOutput,
                                status: 'done',
                                summary: 'Clean follow-up.',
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
                        questionClassifier: {
                            name: 'audit17-stub',
                            async classifyRareCriticalQuestion() {
                                return { decision: tc.expectParked ? 'park' : 'block', reason: tc.label };
                            },
                        },
                    });
                } finally {
                    lease.release();
                }

                const [t1, t2] = state.punchLists[0]!.tasks;

                if (tc.expectParked) {
                    assert.equal(t1!.status, 'done', `live drive ${tc.label}: task 1 must advance to done (reason=${state.reason}, failures=${JSON.stringify(t1!.failures)})`);
                    assert.equal(t2!.status, 'done', `live drive ${tc.label}: task 2 must advance to done (reason=${state.reason})`);
                } else {
                    assert.equal(t1!.status, 'needs_input', `live drive ${tc.label}: delegation rider must stall task 1 in needs_input (reason=${state.reason}, failures=${JSON.stringify(t1!.failures)})`);
                    assert.equal(t2!.status, 'pending', `live drive ${tc.label}: delegation rider must leave task 2 pending`);
                }
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;

            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('enforces repository defaultEffort and subagents.effort parity across implicit extendRun, explicit extendRun, and CLI validate (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a17-au34-'));

        try {
            const emptyXdg = join(workDir, 'xdg-empty');
            const altXdg = join(workDir, 'xdg-alt');
            const customStoreRoot = join(workDir, 'custom-store');

            mkdirSync(emptyXdg, { recursive: true });
            mkdirSync(altXdg, { recursive: true });
            mkdirSync(customStoreRoot, { recursive: true });

            const cliPath = join(process.cwd(), 'runner', 'src', 'cli.ts');
            const runCliValidate = (file: string, repo: string) => spawnSync(
                process.execPath,
                ['--disable-warning=ExperimentalWarning', cliPath, 'validate', file, '--repo', repo],
                { encoding: 'utf8' },
            );

            const makeRepo = (name: string, configObj: Record<string, unknown>) => {
                const repoRoot = join(workDir, name);

                mkdirSync(repoRoot, { recursive: true });
                git(repoRoot, 'init', '--quiet', '--initial-branch=develop');
                git(repoRoot, 'config', 'user.email', 'test@example.com');
                git(repoRoot, 'config', 'user.name', 'Test');
                writeFileSync(join(repoRoot, 'ladstack.json'), JSON.stringify(configObj));
                writeFileSync(join(repoRoot, 'tracked.txt'), 'v1\n');
                git(repoRoot, 'add', '--all');
                git(repoRoot, 'commit', '--quiet', '-m', ':tada: Seed repo');
                const baseOid = git(repoRoot, 'rev-parse', 'HEAD');

                writeFileSync(join(repoRoot, 'tracked.txt'), 'v2\n');
                git(repoRoot, 'add', '--all');
                git(repoRoot, 'commit', '--quiet', '-m', ':sparkles: Advance');
                const taskOid = git(repoRoot, 'rev-parse', 'HEAD');

                return { repoRoot, baseOid, taskOid };
            };

            const makeTaskRun = (id: string, done: boolean, baseOid: string, taskOid: string) => ({
                id,
                profile: 'anthropic-opus-5.5',
                status: done ? 'done' as const : 'pending' as const,
                sessionId: done ? 's1' : null,
                startCommit: done ? baseOid : null,
                endCommit: done ? taskOid : null,
                rounds: 0,
                turns: done ? 1 : 0,
                attempt: done ? 1 : 0,
                result: null,
                questions: [],
                runnerQuestion: false,
                nextMessage: null,
                failures: [],
                approvedPackages: [],
                pendingApproval: [],
                reverify: false,
            });

            // 1. Repository `defaultEffort: "ultra"` and `subagents: { effort: "ultra" }` inherited by
            //    an explicitly profiled Anthropic task MUST fail in implicit extendRun, explicit extendRun, AND CLI validate!
            const badConfigs: { label: string; config: Record<string, unknown> }[] = [
                {
                    label: 'repo-default-effort-ultra',
                    config: { gate: ['true'], defaultProfile: 'openai-gpt-6.2-astra', defaultEffort: 'ultra' },
                },
                {
                    label: 'repo-subagents-effort-ultra',
                    config: { gate: ['true'], defaultProfile: 'openai-gpt-6.2-astra', subagents: { effort: 'ultra' } },
                },
            ];

            for (const cfg of badConfigs) {
                const { repoRoot, baseOid, taskOid } = makeRepo(cfg.label, cfg.config);

                for (const listLoc of ['external', 'inside-repo'] as const) {
                    for (const storeLayout of ['alt-xdg', 'custom-store'] as const) {
                        const listId = `au34-${cfg.label.slice(0, 12)}-${listLoc.slice(0, 3)}-${storeLayout.slice(0, 3)}`;
                        const baseDoc: PunchList = {
                            schemaVersion: 1,
                            id: listId,
                            kind: 'bugfix',
                            after: 'hold',
                            title: 'Repo-inherited effort',
                            goal: 'Check repo-inherited effort parity.',
                            authority: [{ path: 'ladstack.json', governs: 'config' }],
                            tasks: [{
                                id: 'first',
                                title: 'First',
                                mode: 'NOTES_REVIEW',
                                allowed: 'read-only',
                                profile: 'openai-gpt-6.2-astra',
                                goal: 'Review.',
                                steps: ['Review.'],
                                outcomes: ['Done.'],
                            }],
                        };
                        const extDoc: PunchList = {
                            ...baseDoc,
                            tasks: [
                                ...baseDoc.tasks,
                                {
                                    id: 'next',
                                    title: 'Next',
                                    mode: 'NOTES_REVIEW',
                                    allowed: 'read-only',
                                    profile: 'anthropic-opus-5.5',
                                    goal: 'Follow-up.',
                                    steps: ['Review.'],
                                    outcomes: ['Done.'],
                                },
                            ],
                        };
                        const baseText = JSON.stringify(baseDoc, null, 2);
                        const extText = JSON.stringify(extDoc, null, 2);
                        const baseDigest = createHash('sha256').update(baseText).digest('hex');
                        const listFile = listLoc === 'external' ? join(workDir, `${listId}.json`) : join(repoRoot, `${listId}.json`);
                        const extFile = join(workDir, `${listId}-ext.json`);

                        writeFileSync(listFile, baseText);
                        writeFileSync(extFile, extText);

                        const runId = `20261128-130000-${listId}`;
                        const customDir = join(customStoreRoot, listId, runId);

                        process.env['XDG_STATE_HOME'] = altXdg;
                        const store = storeLayout === 'alt-xdg'
                            ? new RunStore(repoRoot, runId)
                            : new RunStore(repoRoot, runId, customDir);
                        const state: RunState = {
                            runId,
                            repository: repoRoot,
                            createdAt: new Date().toISOString(),
                            status: 'running',
                            reason: null,
                            revision: 1,
                            punchLists: [{
                                file: listFile,
                                digest: baseDigest,
                                id: listId,
                                occurrence: 0,
                                branch: 'develop',
                                base: 'develop',
                                after: 'hold',
                                runId,
                                status: 'running',
                                tasks: [makeTaskRun('first', true, baseOid, taskOid)],
                            }],
                        };

                        store.save(state);
                        const loaded = store.load()!;

                        for (const xdgVal of [emptyXdg, ''] as const) {
                            process.env['XDG_STATE_HOME'] = xdgVal;
                            const clone = structuredClone(loaded.punchLists[0]!);

                            assert.throws(
                                () => extendRun(clone, extText, [makeTaskRun('next', false, baseOid, taskOid)], [], { runningText: baseText }),
                                /cannot extend/i,
                                `${cfg.label}/${listLoc}/${storeLayout}/xdg=${JSON.stringify(xdgVal)}: implicit extendRun must fail closed on repo-inherited effort`,
                            );
                            assert.equal(clone.digest, baseDigest);
                            assert.equal(clone.tasks.length, 1);
                        }

                        process.env['XDG_STATE_HOME'] = emptyXdg;
                        assert.throws(
                            () => extendRun(structuredClone(loaded.punchLists[0]!), extText, [makeTaskRun('next', false, baseOid, taskOid)], [], {
                                repositoryRoot: repoRoot,
                                runningText: baseText,
                            }),
                            /cannot extend/i,
                            `${cfg.label}: explicit repositoryRoot must reject inherited ultra`,
                        );
                        assert.throws(
                            () => extendRun(structuredClone(loaded.punchLists[0]!), extText, [makeTaskRun('next', false, baseOid, taskOid)], [], {
                                storeDirectory: store.directory,
                                runningText: baseText,
                            }),
                            /cannot extend/i,
                            `${cfg.label}: explicit storeDirectory must reject inherited ultra`,
                        );

                        const cliRes = runCliValidate(extFile, repoRoot);

                        assert.notEqual(
                            cliRes.status,
                            0,
                            `${cfg.label}: CLI validate --repo MUST reject inherited ultra (stdout=${cliRes.stdout}, stderr=${cliRes.stderr})`,
                        );
                    }
                }
            }

            // 2. Reciprocal valid case: repository `defaultEffort: "xhigh"` + Anthropic task with
            //    `subagents: { effort: "xhigh" }` MUST be accepted by BOTH explicit APIs AND CLI validate!
            const validRepo = makeRepo('repo-default-effort-xhigh', {
                gate: ['true'],
                defaultProfile: 'anthropic-opus-5.5',
                defaultEffort: 'xhigh',
            });
            const validBase: PunchList = {
                schemaVersion: 1,
                id: 'au34-xhigh-ok',
                kind: 'bugfix',
                after: 'hold',
                title: 'Valid repo defaultEffort xhigh',
                goal: 'Check reciprocal valid CLI + API parity.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{
                    id: 'first',
                    title: 'First',
                    mode: 'NOTES_REVIEW',
                    allowed: 'read-only',
                    goal: 'Review.',
                    steps: ['Review.'],
                    outcomes: ['Done.'],
                }],
            };
            const validExt: PunchList = {
                ...validBase,
                tasks: [
                    ...validBase.tasks,
                    {
                        id: 'next',
                        title: 'Next',
                        mode: 'NOTES_REVIEW',
                        allowed: 'read-only',
                        profile: 'anthropic-opus-5.5',
                        subagents: { effort: 'xhigh' },
                        goal: 'Follow-up.',
                        steps: ['Review.'],
                        outcomes: ['Done.'],
                    },
                ],
            };
            const validBaseText = JSON.stringify(validBase, null, 2);
            const validExtText = JSON.stringify(validExt, null, 2);
            const validBaseDigest = createHash('sha256').update(validBaseText).digest('hex');
            const validExtFile = join(workDir, 'au34-xhigh-ok-ext.json');

            writeFileSync(validExtFile, validExtText);
            process.env['XDG_STATE_HOME'] = altXdg;
            const validStore = new RunStore(validRepo.repoRoot, '20261128-130500-valid');

            validStore.save({
                runId: '20261128-130500-valid',
                repository: validRepo.repoRoot,
                createdAt: new Date().toISOString(),
                status: 'running',
                reason: null,
                revision: 1,
                punchLists: [{
                    file: join(workDir, 'au34-xhigh-ok.json'),
                    digest: validBaseDigest,
                    id: validBase.id,
                    occurrence: 0,
                    branch: 'develop',
                    base: 'develop',
                    after: 'hold',
                    runId: '20261128-130500-valid',
                    status: 'running',
                    tasks: [makeTaskRun('first', true, validRepo.baseOid, validRepo.taskOid)],
                }],
            });
            const validLoaded = validStore.load()!;

            process.env['XDG_STATE_HOME'] = emptyXdg;
            const byRepo = structuredClone(validLoaded.punchLists[0]!);

            extendRun(byRepo, validExtText, [makeTaskRun('next', false, validRepo.baseOid, validRepo.taskOid)], [], {
                repositoryRoot: validRepo.repoRoot,
                runningText: validBaseText,
            });
            assert.deepEqual(byRepo.tasks.map((t) => t.id), ['first', 'next']);

            const byStore = structuredClone(validLoaded.punchLists[0]!);

            extendRun(byStore, validExtText, [makeTaskRun('next', false, validRepo.baseOid, validRepo.taskOid)], [], {
                storeDirectory: validStore.directory,
                runningText: validBaseText,
            });
            assert.deepEqual(byStore.tasks.map((t) => t.id), ['first', 'next']);

            const validCli = runCliValidate(validExtFile, validRepo.repoRoot);

            assert.equal(
                validCli.status,
                0,
                `reciprocal valid defaultEffort=xhigh + subagents.effort=xhigh MUST pass CLI validate (stdout=${validCli.stdout}, stderr=${validCli.stderr})`,
            );
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;

            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('attributes native JUnit suites accurately across aliased describe/it imports, registerSuite(title, cb) helpers, and baseline-committed external helpers in both directions (AU-12)', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a17-au12-'));

        try {
            interface PairedSuiteFixture {
                name: string;
                entryTestRel: string;
                baselineExtraFiles?: Record<string, string>;
                buildFiles: (failingSuite: 'Discount' | 'Tax') => Record<string, string>;
            }

            const fixtures: PairedSuiteFixture[] = [
                {
                    name: 'aliased-describe-esm',
                    entryTestRel: 'test/round.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/suites.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { it as check } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            `export function tax() { check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : '1'}, ${failingSuite === 'Tax' ? 'true' : '1'}); }); }`,
                            `export function discount() { check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : '1'}, ${failingSuite === 'Discount' ? 'true' : '1'}); }); }`,
                        ].join('\n'),
                        'test/round.mjs': [
                            "import { describe as group } from 'node:test';",
                            "import { tax, discount } from './suites.mjs';",
                            '// [R-17]',
                            "group('Tax', tax);",
                            "group('Discount', discount);",
                        ].join('\n'),
                    }),
                },
                {
                    name: 'namespace-node-test',
                    entryTestRel: 'test/round.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/suites.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import * as nt from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            `export function tax() { nt.it('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : '1'}, ${failingSuite === 'Tax' ? 'true' : '1'}); }); }`,
                            `export function discount() { nt.it('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : '1'}, ${failingSuite === 'Discount' ? 'true' : '1'}); }); }`,
                        ].join('\n'),
                        'test/round.mjs': [
                            "import * as nt from 'node:test';",
                            "import { tax, discount } from './suites.mjs';",
                            '// [R-17]',
                            "nt.describe('Tax', tax);",
                            "nt.describe('Discount', discount);",
                        ].join('\n'),
                    }),
                },
                {
                    name: 'aliased-describe-cjs',
                    entryTestRel: 'test/round.cjs',
                    buildFiles: (failingSuite) => ({
                        'test/suites.cjs': [
                            "const assert = require('node:assert/strict');",
                            "const { it: check } = require('node:test');",
                            "const { ok } = require('../src/flag.cjs');",
                            `function tax() { check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : '1'}, ${failingSuite === 'Tax' ? 'true' : '1'}); }); }`,
                            `function discount() { check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : '1'}, ${failingSuite === 'Discount' ? 'true' : '1'}); }); }`,
                            'module.exports = { tax, discount };',
                        ].join('\n'),
                        'test/round.cjs': [
                            "const { describe: group } = require('node:test');",
                            "const { tax, discount } = require('./suites.cjs');",
                            '// [R-17]',
                            "group('Tax', tax);",
                            "group('Discount', discount);",
                        ].join('\n'),
                    }),
                },
                {
                    name: 'imported-register-suite-helper',
                    entryTestRel: 'test/round.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/helpers.mjs': [
                            "import { describe } from 'node:test';",
                            'export function registerSuite(title, cb) {',
                            '    describe(title, { concurrency: false }, cb);',
                            '}',
                        ].join('\n'),
                        'test/suites.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { it } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            `export function tax() { it('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : '1'}, ${failingSuite === 'Tax' ? 'true' : '1'}); }); }`,
                            `export function discount() { it('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : '1'}, ${failingSuite === 'Discount' ? 'true' : '1'}); }); }`,
                        ].join('\n'),
                        'test/round.mjs': [
                            "import { registerSuite } from './helpers.mjs';",
                            "import { tax, discount } from './suites.mjs';",
                            '// [R-17]',
                            "registerSuite('Tax', tax);",
                            "registerSuite('Discount', discount);",
                        ].join('\n'),
                    }),
                },
                {
                    name: 'imported-register-suite-inline-arrow',
                    entryTestRel: 'test/round.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/helpers.mjs': [
                            "import { describe } from 'node:test';",
                            'export const withSuite = (title, fn) => {',
                            '    describe(title, () => fn());',
                            '};',
                        ].join('\n'),
                        'test/round.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { it } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            "import { withSuite } from './helpers.mjs';",
                            '// [R-17]',
                            `withSuite('Tax', () => { it('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : '1'}, ${failingSuite === 'Tax' ? 'true' : '1'}); }); });`,
                            `withSuite('Discount', () => { it('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : '1'}, ${failingSuite === 'Discount' ? 'true' : '1'}); }); });`,
                        ].join('\n'),
                    }),
                },
                {
                    name: 'committed-external-helper-dir',
                    entryTestRel: 'test/round.mjs',
                    baselineExtraFiles: {
                        'helpers/suites.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { it } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            "export function makeBranch(failOnBaseline) { return () => { it('rounds', () => { assert.equal(failOnBaseline ? ok() : true, true); }); }; }",
                        ].join('\n'),
                    },
                    buildFiles: (failingSuite) => ({
                        'test/unrelated.mjs': [
                            "import { describe, it } from 'node:test';",
                            "describe('Other', () => { it('noop', () => {}); });",
                        ].join('\n'),
                        'test/round.mjs': [
                            "import { describe } from 'node:test';",
                            "import { makeBranch } from '../helpers/suites.mjs';",
                            `const tax = makeBranch(${failingSuite === 'Tax'});`,
                            `const discount = makeBranch(${failingSuite === 'Discount'});`,
                            '// [R-17]',
                            "describe('Tax', { concurrency: false }, tax);",
                            "describe('Discount', { concurrency: false }, discount);",
                        ].join('\n'),
                    }),
                },
            ];

            const runTrial = async (
                trialName: string,
                entryTestRel: string,
                baselineExtraFiles: Record<string, string> | undefined,
                files: Record<string, string>,
            ) => {
                const repo = join(workDir, trialName);

                mkdirSync(join(repo, 'src'), { recursive: true });
                mkdirSync(join(repo, 'test'), { recursive: true });
                git(repo, 'init', '--quiet', '--initial-branch=develop');
                git(repo, 'config', 'user.email', 'test@example.com');
                git(repo, 'config', 'user.name', 'Test');
                writeFileSync(join(repo, '.gitignore'), 'junit.xml\n');
                writeFileSync(join(repo, 'src/flag.mjs'), 'export const ok = () => false;\n');
                writeFileSync(join(repo, 'src/flag.cjs'), 'module.exports = { ok: () => false };\n');

                for (const [rel, content] of Object.entries(baselineExtraFiles ?? {})) {
                    const full = join(repo, rel);

                    mkdirSync(join(full, '..'), { recursive: true });
                    writeFileSync(full, `${content}\n`);
                }

                writeFileSync(join(repo, 'ladstack.json'), JSON.stringify({
                    defaultProfile: 'anthropic-opus-5.5',
                    gate: ['true'],
                    requirementTests: {
                        paths: ['test'],
                        tag: '\\[{id}\\]',
                        run: `env -u NODE_TEST_CONTEXT ${JSON.stringify(process.execPath)} --disable-warning=ExperimentalWarning --test --test-reporter=junit --test-reporter-destination=junit.xml ${entryTestRel}`,
                        report: 'junit.xml',
                    },
                }));
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':tada: Baseline');
                const startOid = git(repo, 'rev-parse', 'HEAD');

                for (const [rel, content] of Object.entries(files)) {
                    const full = join(repo, rel);

                    mkdirSync(join(full, '..'), { recursive: true });
                    writeFileSync(full, `${content}\n`);
                }

                writeFileSync(join(repo, 'src/flag.mjs'), 'export const ok = () => true;\n');
                writeFileSync(join(repo, 'src/flag.cjs'), 'module.exports = { ok: () => true };\n');
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':bug: Add tests and fix');

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `au12-${trialName}`.slice(0, 48),
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'AU-12 native attribution',
                    goal: 'Verify R-17 proof attribution.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    requirements: [{ id: 'R-17', summary: 'Tax rounds', status: 'covered' }],
                    tasks: [{
                        id: 'fix',
                        title: 'Fix tax',
                        mode: 'BUG_FIX',
                        allowed: 'code',
                        goal: 'Fix tax.',
                        steps: ['Fix.'],
                        outcomes: ['Fixed.'],
                        covers: ['R-17'],
                        proveFirst: true,
                        checks: ['true'],
                    }],
                };

                return await proofChecks({
                    root: repo,
                    git: new Git(repo),
                    config: loadRepositoryConfig(repo),
                    punchList: list,
                    task: list.tasks[0]!,
                    run: {
                        id: 'fix',
                        profile: 'anthropic-opus-5.5',
                        status: 'running',
                        sessionId: 's1',
                        startCommit: startOid,
                        endCommit: null,
                        rounds: 0,
                        turns: 1,
                        attempt: 1,
                        result: null,
                        questions: [],
                        runnerQuestion: false,
                        nextMessage: null,
                        failures: [],
                        approvedPackages: [],
                        pendingApproval: [],
                        reverify: false,
                    },
                    result: {
                        status: 'done',
                        summary: 'Fixed.',
                        steps: [],
                        guidanceUsed: [],
                        findings: [],
                        questions: [],
                        notes: [],
                        dependenciesAdded: [],
                        commitMessage: null,
                        noChange: null,
                    },
                    log: () => undefined,
                }, startOid);
            };

            for (const fx of fixtures) {
                // Negative direction: untagged Discount fails on baseline while tagged Tax passes -> MUST NOT earn R-17 credit!
                const neg = await runTrial(`${fx.name}-neg`, fx.entryTestRel, fx.baselineExtraFiles, fx.buildFiles('Discount'));

                assert.ok(
                    neg.failures.length > 0,
                    `${fx.name}: untagged Discount failure MUST NOT earn R-17 credit (proofs=${JSON.stringify(neg.proofs)})`,
                );
                assert.equal(
                    neg.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'),
                    false,
                    `${fx.name}: untagged Discount failure must not record onStartCommit=failed`,
                );

                // Reciprocal positive direction: tagged Tax genuinely fails on baseline while Discount passes -> MUST earn R-17 credit!
                const pos = await runTrial(`${fx.name}-pos`, fx.entryTestRel, fx.baselineExtraFiles, fx.buildFiles('Tax'));

                assert.deepEqual(
                    pos.failures,
                    [],
                    `${fx.name}: genuine tagged Tax baseline failure MUST earn R-17 credit (failures=${JSON.stringify(pos.failures)})`,
                );
                assert.equal(
                    pos.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'),
                    true,
                    `${fx.name}: genuine tagged Tax baseline failure must earn onStartCommit=failed proof credit`,
                );
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('rejects non-Expat Windows-1252 aliases (win-1252, x-cp1252, ms-ansi) across short and padded XML declarations in parseJUnitReport and proofChecks (AU-13)', async () => {
        for (const pad of [1, 256, 1024]) {
            const spaces = ' '.repeat(pad);

            for (const unsupported of ['win-1252', 'x-cp1252', 'ms-ansi']) {
                const xml = Buffer.from(
                    `<?xml version="1.0"${spaces}encoding="${unsupported}"?><testsuite tests="1" failures="0"><testcase classname="c" name="R-17"/></testsuite>`,
                    'latin1',
                );

                assert.equal(
                    parseJUnitReport(xml).valid,
                    false,
                    `pad=${pad}: Expat-rejected alias "${unsupported}" MUST fail parseJUnitReport`,
                );
            }

            for (const supported of ['windows-1252', 'cp1252']) {
                const xml = Buffer.concat([
                    Buffer.from(`<?xml version="1.0"${spaces}encoding="${supported}"?><testsuite tests="1" failures="0"><testcase classname="c" name="a`, 'latin1'),
                    Buffer.from([0x80]),
                    Buffer.from('b R-17"/></testsuite>', 'latin1'),
                ]);
                const parsed = parseJUnitReport(xml);

                assert.equal(parsed.valid, true, `pad=${pad}: Expat-supported "${supported}" must pass parseJUnitReport (${parsed.reason ?? ''})`);
                assert.equal(parsed.cases[0]?.name, 'a€b R-17');
            }
        }

        // End-to-end `proofChecks` verification at 1, 256, and 1024 spaces!
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a17-au13-'));

        try {
            const runAliasProof = async (label: string, enc: string, pad: number) => {
                const repo = join(workDir, label);

                mkdirSync(join(repo, 'test'), { recursive: true });
                git(repo, 'init', '--quiet', '--initial-branch=develop');
                git(repo, 'config', 'user.email', 'test@example.com');
                git(repo, 'config', 'user.name', 'Test');
                writeFileSync(join(repo, '.gitignore'), 'junit.xml\n');
                writeFileSync(join(repo, 'flag.txt'), '0\n');
                writeFileSync(join(repo, 'test/r17.test.mjs'), '// [R-17]\n');
                writeFileSync(join(repo, 'ladstack.json'), JSON.stringify({
                    defaultProfile: 'anthropic-opus-5.5',
                    gate: ['true'],
                    requirementTests: {
                        paths: ['test'],
                        tag: '\\[{id}\\]',
                        run: `${JSON.stringify(process.execPath)} test/emit.mjs`,
                        report: 'junit.xml',
                    },
                }));
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':tada: Baseline');
                const startOid = git(repo, 'rev-parse', 'HEAD');

                writeFileSync(join(repo, 'test/emit.mjs'), [
                    "import { readFileSync, writeFileSync } from 'node:fs';",
                    "const ok = readFileSync('flag.txt', 'utf8').trim() === '1';",
                    `const pad = ' '.repeat(${pad});`,
                    `const xml = '<?xml version="1.0"' + pad + 'encoding="${enc}"?><testsuite tests="1" failures="' + (ok ? 0 : 1) + '"><testcase classname="c" name="R-17">' + (ok ? '' : '<failure type="AssertionError">AssertionError</failure>') + '</testcase></testsuite>';`,
                    "writeFileSync('junit.xml', Buffer.from(xml, 'latin1'));",
                    'process.exit(ok ? 0 : 1);',
                ].join('\n'));
                writeFileSync(join(repo, 'flag.txt'), '1\n');
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':sparkles: Emit alias XML');

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `au13-${label}`,
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'Alias XML proof',
                    goal: 'Verify exact Expat encoding aliases in proofChecks.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    requirements: [{ id: 'R-17', summary: 'Alias XML', status: 'covered' }],
                    tasks: [{
                        id: 'fix',
                        title: 'Fix',
                        mode: 'BUG_FIX',
                        allowed: 'code',
                        goal: 'Fix.',
                        steps: ['Fix.'],
                        outcomes: ['Fixed.'],
                        covers: ['R-17'],
                        proveFirst: true,
                        checks: ['true'],
                    }],
                };

                return await proofChecks({
                    root: repo,
                    git: new Git(repo),
                    config: loadRepositoryConfig(repo),
                    punchList: list,
                    task: list.tasks[0]!,
                    run: {
                        id: 'fix',
                        profile: 'anthropic-opus-5.5',
                        status: 'running',
                        sessionId: 's1',
                        startCommit: startOid,
                        endCommit: null,
                        rounds: 0,
                        turns: 1,
                        attempt: 1,
                        result: null,
                        questions: [],
                        runnerQuestion: false,
                        nextMessage: null,
                        failures: [],
                        approvedPackages: [],
                        pendingApproval: [],
                        reverify: false,
                    },
                    result: {
                        status: 'done',
                        summary: 'Fixed.',
                        steps: [],
                        guidanceUsed: [],
                        findings: [],
                        questions: [],
                        notes: [],
                        dependenciesAdded: [],
                        commitMessage: null,
                        noChange: null,
                    },
                    log: () => undefined,
                }, startOid);
            };

            for (const unsupported of ['win-1252', 'x-cp1252', 'ms-ansi']) {
                for (const pad of [1, 256, 1024]) {
                    const res = await runAliasProof(`${unsupported}-${pad}`, unsupported, pad);

                    assert.ok(res.failures.length > 0, `${unsupported} (pad=${pad}) MUST fail proofChecks`);
                    assert.equal(res.proofs.length, 0, `${unsupported} (pad=${pad}) MUST earn zero proofs`);
                }
            }

            const okRes = await runAliasProof('windows-1252-256', 'windows-1252', 256);

            assert.deepEqual(okRes.failures, [], `windows-1252 (pad=256) must pass proofChecks (${JSON.stringify(okRes.failures)})`);
            assert.equal(okRes.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('never negatively caches shallow commit misses across git fetch --unshallow and resolves external-list JSON archives across all historical consumers (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a17-au38-'));

        try {
            const xdgHome = join(workDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const originRepo = join(workDir, 'origin-repo');
            const shallowRepo = join(workDir, 'shallow-repo');

            mkdirSync(join(originRepo, 'src'), { recursive: true });
            git(originRepo, 'init', '--quiet', '--initial-branch=develop');
            git(originRepo, 'config', 'user.email', 'test@example.com');
            git(originRepo, 'config', 'user.name', 'Test');
            writeFileSync(join(originRepo, 'ladstack.json'), JSON.stringify({
                gate: ['true'],
                defaultProfile: 'anthropic-opus-5.5',
            }));
            writeFileSync(join(originRepo, 'src/both.ts'), 'export const both = 0;\n');
            writeFileSync(join(originRepo, 'src/tail.ts'), 'export const tail = 0;\n');
            git(originRepo, 'add', '--all');
            git(originRepo, 'commit', '--quiet', '-m', ':tada: Seed repo');
            const seedSha = git(originRepo, 'rev-parse', 'HEAD');

            // Joint fix commit (fixing BOTH LEFT-1 and F-1 in one commit) buried 1 commit below HEAD so depth=1 shallow clone misses it!
            writeFileSync(join(originRepo, 'src/both.ts'), 'export const both = 1;\n');
            git(originRepo, 'add', '--all');
            git(originRepo, 'commit', '--quiet', '-m', ':bug: Correct LEFT-1 and F-1');
            const jointSha = git(originRepo, 'rev-parse', 'HEAD');

            writeFileSync(join(originRepo, 'src/tail.ts'), 'export const tail = 1;\n');
            git(originRepo, 'add', '--all');
            git(originRepo, 'commit', '--quiet', '-m', ':chore: Advance tip past joint fix');
            const tipSha = git(originRepo, 'rev-parse', 'HEAD');

            // Clone with --depth=1 via file:// so `jointSha` is genuinely absent in `shallowRepo` until unshallow!
            git(workDir, 'clone', '--quiet', '--depth=1', `file://${originRepo}`, shallowRepo);
            assert.notEqual(
                spawnSync('git', ['-C', shallowRepo, 'cat-file', '-e', `${jointSha}^{commit}`], { env: cleanGitEnv() }).status,
                0,
                'precondition: shallow clone must initially lack jointSha',
            );

            const runId = '20261128-133000-au38-shallow';
            const listId = 'au38-shallow-list';
            const list: PunchList = {
                schemaVersion: 1,
                id: listId,
                kind: 'bugfix',
                after: 'hold',
                title: 'Shallow unshallow and external JSON archive parity',
                goal: 'Verify commit lookup never sticks on shallow misses and resolves external JSON archives.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'audit-1', title: 'Audit 1', mode: 'CLOSING_AUDIT', allowed: 'read-only', goal: 'Audit.', steps: ['Audit.'], outcomes: ['Audited.'] },
                    { id: 'reconcile', title: 'Reconcile', mode: 'REMEDIATION', allowed: 'code', goal: 'Fix.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
                    { id: 'audit-2', title: 'Audit 2', mode: 'CLOSING_AUDIT', allowed: 'read-only', goal: 'Re-audit.', steps: ['Audit.'], outcomes: ['Audited.'] },
                    { id: 'fix-2', title: 'Fix 2', mode: 'REMEDIATION', allowed: 'code', goal: 'Fix round 2.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
                ],
            };
            // Store punch list OUTSIDE the repo (external list!) to test BOTH shallow unshallow AND direct external JSON reads!
            const externalListFile = join(workDir, `${listId}.json`);
            const listText = JSON.stringify(list);

            writeFileSync(externalListFile, listText);
            const listDigest = createHash('sha256').update(listText).digest('hex');

            const invalidVariants: { label: string; token: string }[] = [
                { label: 'foreign-colon', token: 'other-run/0/reconcile#1:finding:F-1' },
                { label: 'foreign-slash', token: `other-run/0/${listId}/reconcile/F-1#a1` },
                { label: 'wrong-occurrence', token: `${runId}/1/reconcile#1:finding:F-1` },
                { label: 'wrong-list', token: `${runId}/0/other-list/reconcile/F-1#a1` },
                { label: 'wrong-attempt', token: `${runId}/0/reconcile#9:finding:F-1` },
                { label: 'later-task', token: `${runId}/0/fix-2#1:finding:F-1` },
            ];

            const buildStateForVariant = (repoDir: string, token: string): { state: RunState; run: PunchListRun; finding: TaskResult['findings'][number]; cachedOrigin: FindingOrigin } => {
                const finding = {
                    id: 'F-2',
                    title: `Regression after LEFT-1 and ${token}`,
                    location: 'src/both.ts:1',
                    severity: 'high' as const,
                    likelihood: 'routine' as const,
                    confidence: 'confirmed' as const,
                    lens: 'SECURITY' as const,
                    conditions: `Follows LEFT-1 while citing ${token}`,
                    affects: 'Handler output.',
                    trigger: 'Normal call.',
                    fixed: false,
                    proofTest: null,
                };
                const cachedOrigin: FindingOrigin = {
                    occurrence: 0,
                    attempt: 1,
                    finding: 'F-2',
                    location: 'src/both.ts:1',
                    commit: jointSha,
                    introducedBy: 'reconcile',
                    inFixOf: ['LEFT-1', 'F-1'],
                    missedBy: [],
                };
                const mkTask = (id: string): TaskRun => ({
                    id,
                    profile: 'anthropic-opus-5.5',
                    status: 'done',
                    sessionId: `s-${id}`,
                    startCommit: seedSha,
                    endCommit: tipSha,
                    rounds: 0,
                    turns: 1,
                    attempt: 1,
                    result: null,
                    questions: [],
                    runnerQuestion: false,
                    nextMessage: null,
                    failures: [],
                    approvedPackages: [],
                    pendingApproval: [],
                    reverify: false,
                    origins: [],
                });
                const audit1 = mkTask('audit-1');

                audit1.endCommit = seedSha;
                audit1.result = {
                    status: 'done',
                    summary: 'Found LEFT-1 and F-1.',
                    steps: [],
                    guidanceUsed: [],
                    findings: [
                        { ...finding, id: 'LEFT-1', title: 'Original LEFT-1', location: 'src/both.ts:1', conditions: 'Root.' },
                        { ...finding, id: 'F-1', title: 'Original F-1', location: 'src/both.ts:1', conditions: 'Separate.' },
                    ],
                    questions: [],
                    notes: [],
                    dependenciesAdded: [],
                    commitMessage: null,
                    noChange: 'Read-only.',
                };

                const reconcile = mkTask('reconcile');

                reconcile.startCommit = seedSha;
                reconcile.endCommit = tipSha;
                reconcile.result = {
                    status: 'done',
                    summary: 'Fixed LEFT-1 and F-1.',
                    steps: [],
                    guidanceUsed: [],
                    findings: [
                        { ...finding, id: 'LEFT-1', title: 'Fixed LEFT-1', location: 'src/both.ts:1', fixed: true, proofTest: 'left' },
                        { ...finding, id: 'F-1', title: 'Fixed F-1', location: 'src/both.ts:1', fixed: true, proofTest: 'f1' },
                    ],
                    questions: [],
                    notes: [],
                    dependenciesAdded: [],
                    commitMessage: null,
                    noChange: null,
                };

                const audit2 = mkTask('audit-2');

                audit2.startCommit = tipSha;
                audit2.endCommit = tipSha;
                audit2.result = {
                    status: 'done',
                    summary: 'Found F-2.',
                    steps: [],
                    guidanceUsed: [],
                    findings: [finding],
                    questions: [],
                    notes: [],
                    dependenciesAdded: [],
                    commitMessage: null,
                    noChange: 'Read-only.',
                };
                audit2.origins = [cachedOrigin];

                const fix2 = mkTask('fix-2');

                fix2.status = 'pending';
                fix2.startCommit = null;
                fix2.endCommit = null;
                fix2.turns = 0;
                fix2.attempt = 0;
                fix2.sessionId = null;

                const run: PunchListRun = {
                    file: externalListFile,
                    digest: listDigest,
                    id: listId,
                    occurrence: 0,
                    branch: 'develop',
                    base: 'develop',
                    after: 'hold',
                    runId,
                    status: 'running',
                    tasks: [audit1, reconcile, audit2, fix2],
                };
                const state: RunState = {
                    runId,
                    repository: repoDir,
                    createdAt: new Date().toISOString(),
                    status: 'running',
                    reason: null,
                    revision: 1,
                    punchLists: [run],
                };

                return { state, run, finding, cachedOrigin };
            };

            // Step 1: Read scorecard while `shallowRepo` is STILL shallow (triggers a commit-lookup miss!).
            const initialBuilt = buildStateForVariant(shallowRepo, invalidVariants[0]!.token);

            buildScorecard(initialBuilt.state, [], [], false);

            // Step 2: Unshallow `shallowRepo` so `jointSha` is now locally present in Git!
            git(shallowRepo, 'fetch', '--quiet', '--unshallow');
            assert.equal(
                spawnSync('git', ['-C', shallowRepo, 'cat-file', '-e', `${jointSha}^{commit}`], { env: cleanGitEnv() }).status,
                0,
                'jointSha must exist after git fetch --unshallow',
            );

            // Persist the archive in XDG_STATE_HOME so direct JSON reads of the external-list archive can discover `shallowRepo`.
            const store = new RunStore(shallowRepo, runId);
            const shallowGit = new Git(shallowRepo);
            const config = loadRepositoryConfig(shallowRepo);

            for (const variant of invalidVariants) {
                const { state, run, finding, cachedOrigin } = buildStateForVariant(shallowRepo, variant.token);

                store.save(state);

                // Direct JSON read (NO RunStore.load() WeakMap provenance, external listFile outside repo!):
                const rawJsonState = JSON.parse(readFileSync(join(store.directory, 'state.json'), 'utf8')) as RunState;
                const rawJsonRun = rawJsonState.punchLists[0]!;

                const fresh = findingOrigins(shallowGit, list, run, 'audit-2', [finding], tipSha, runId);

                assert.equal(fresh.length, 1);
                assert.deepEqual(fresh[0]!.inFixOf, ['LEFT-1', 'F-1'], `${variant.label}: fresh findingOrigins must return both IDs`);

                // 1. isForeignRunOrigin
                assert.equal(isForeignRunOrigin(rawJsonRun, rawJsonRun.tasks[2]!, cachedOrigin, runId), false);

                // 2. originChain on direct JSON read (external list, NO repositoryRoot arg!)
                assert.deepEqual(
                    originChain(rawJsonRun, 'F-2', 'audit-2', 1, runId),
                    ['F-2'],
                    `${variant.label}: post-unshallow originChain on direct JSON archive must NOT add spurious LEFT-1 parent`,
                );

                // 3. buildScorecard after unshallow (must NOT serve stale negative-cached miss!)
                const card = buildScorecard(rawJsonState, [], [], false);
                const cardOrigin = card.origins.find((o) => o.finding === 'F-2');

                assert.ok(cardOrigin !== undefined);
                assert.deepEqual(cardOrigin.inFixOf, ['LEFT-1', 'F-1'], `${variant.label}: post-unshallow buildScorecard must return [LEFT-1, F-1]`);
                assert.deepEqual(cardOrigin.chain, ['F-2'], `${variant.label}: post-unshallow buildScorecard chain must be [F-2]`);

                // 4. tailSection (originLines) on direct JSON archive & 5. taskPrompt
                const expectedPhrase = `fix for LEFT-1, F-1 (commit ${jointSha.slice(0, 8)}, task reconcile)`;
                const tail = tailSection(list, rawJsonRun, list.tasks[3]!, config.risk, runId).join('\n');
                const prompt = taskPrompt(list, list.tasks[3]!, rawJsonRun, config, shallowRepo, undefined, [], [], runId);

                assert.ok(tail.includes(expectedPhrase), `${variant.label}: tailSection on direct JSON archive must include "${expectedPhrase}" (got:\n${tail})`);
                assert.ok(prompt.includes(expectedPhrase), `${variant.label}: taskPrompt after unshallow must include "${expectedPhrase}"`);
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;

            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
