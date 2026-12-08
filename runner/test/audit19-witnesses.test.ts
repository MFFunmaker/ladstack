import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { decodeXmlBytes, parseJUnitReport, proofChecks } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver, TurnOutcome, TurnRequest } from '../src/drivers/driver.ts';
import { extendRun } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { originChain } from '../src/origins.ts';
import type { FindingOrigin } from '../src/origins.ts';
import { cleanGitEnv, requireRepositoryLease } from '../src/ownership.ts';
import { tailSection } from '../src/prompt.ts';
import { publish, receiptRefFor } from '../src/publisher.ts';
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

describe('Closing Audit 19 standalone regression witnesses', () => {
    it('materializes ignored dependency targets before validating tracked .bin/tool symlinks inside vendor and node_modules (AU-11)', async () => {
        if (process.platform !== 'linux') return;

        const prevXdg = process.env['XDG_STATE_HOME'];
        const baseDir = mkdtempSync(join(tmpdir(), 'lad-a19-au11-'));

        try {
            const xdgHome = join(baseDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            for (const depRoot of ['vendor', 'node_modules'] as const) {
                const root = join(baseDir, `repo-${depRoot}`);

                mkdirSync(join(root, depRoot, '.bin'), { recursive: true });
                mkdirSync(join(root, depRoot, 'pkg', 'bin'), { recursive: true });
                git(root, 'init', '--quiet', '--initial-branch=develop');
                git(root, 'config', 'user.email', 'test@example.com');
                git(root, 'config', 'user.name', 'Test');
                writeFileSync(join(root, '.gitignore'), `${depRoot}/pkg/\n`);

                const toolPath = join(root, depRoot, 'pkg', 'bin', 'tool');

                writeFileSync(toolPath, '#!/bin/sh\nexit 0\n');
                chmodSync(toolPath, 0o755);
                symlinkSync('../pkg/bin/tool', join(root, depRoot, '.bin', 'tool'));

                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                    defaultProfile: 'anthropic-opus-5.5',
                    gate: [`./${depRoot}/.bin/tool`],
                }));
                writeFileSync(join(root, 'app.txt'), 'base\n');
                git(root, 'add', '.gitignore', 'ladstack.json', 'app.txt', `${depRoot}/.bin/tool`);
                git(root, 'commit', '--quiet', '-m', ':tada: Seed tracked .bin/tool symlink');
                const baseTip = git(root, 'rev-parse', 'HEAD');

                git(root, 'checkout', '--quiet', '-b', 'bugfix/au19-dep-sym');
                writeFileSync(join(root, 'app.txt'), 'topic\n');
                git(root, 'add', 'app.txt');
                git(root, 'commit', '--quiet', '-m', ':sparkles: Topic change');
                const topicTip = git(root, 'rev-parse', 'HEAD');

                git(root, 'checkout', '--quiet', 'develop');

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `pl-au19-${depRoot.replace('_', '-')}`,
                    kind: 'bugfix',
                    after: 'merge',
                    title: 'Tracked bin symlink to ignored dep target',
                    goal: 'Verify private gate publishes tracked .bin/tool symlink to ignored target.',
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
                const listFile = join(baseDir, `${depRoot}.json`);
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
                        branch: 'bugfix/au19-dep-sym',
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
                const lease = requireRepositoryLease(root);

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
                    const res = await publish(lease, ctx, {
                        state,
                        run: state.punchLists[0]!,
                        occurrence: 0,
                        punchList: list,
                        by: 'runner',
                        deleteTopic: false,
                        skipRest: false,
                        unresolvedCritical: [],
                    });

                    assert.equal(
                        res.outcome,
                        'published',
                        `${depRoot}: tracked .bin/tool symlink -> ignored target MUST publish cleanly (got ${res.outcome}: ${res.message})`,
                    );
                    assert.ok(res.publication !== null, `${depRoot}: publication receipt expected`);
                    assert.ok(
                        git(root, 'show-ref', '--verify', '--hash', receiptRefFor(res.publication.id)).length >= 40,
                        `${depRoot}: receipt ref must exist`,
                    );
                } finally {
                    lease.release();
                }
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it('parks DNS resolver, technical client, runtime passive-by, and runtime conjunction clauses while blocking governance riders in direct routing and live drive (AU-10)', async () => {
        const runId = '20261128-au19-au10';
        const finding = {
            id: 'F-2',
            lens: 'EXECUTION_PATH' as const,
            confidence: 'confirmed' as const,
            severity: 'critical' as const,
            likelihood: 'rare' as const,
            title: 'Stale reads under rare resolver trigger',
            conditions: 'Rare runtime condition.',
            affects: 'readers',
            trigger: 'rare runtime condition',
            location: 'app/cache.ts:12',
            fixed: false,
            proofTest: null,
        };
        const baseResult: TaskResult = {
            status: 'needs_input',
            summary: 'Found rare critical F-2.',
            steps: [],
            guidanceUsed: [],
            findings: [finding],
            questions: [],
            notes: [],
            dependenciesAdded: [],
            commitMessage: null,
            noChange: null,
        };
        const syntheticRun: PunchListRun = {
            file: '/tmp/au19-au10.json',
            digest: '0'.repeat(64),
            id: 'au19-au10',
            occurrence: 0,
            branch: 'develop',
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
                result: baseResult,
                questions: [],
                runnerQuestion: false,
                nextMessage: null,
                failures: [],
                approvedPackages: [],
                pendingApproval: [],
                reverify: false,
            }],
        };

        const route = (question: string): 'park' | 'block' => {
            const partitioned = partitionRareCriticalQuestions(
                [{
                    question,
                    options: ['accept', 'fix'],
                    recommendation: 'accept',
                    recommended: 0,
                    findingRefs: [`${runId}/0/audit-1#1:finding:F-2`],
                    dispositionOnly: true,
                }],
                syntheticRun,
                baseResult,
                'audit-1',
                { runId, occurrence: 0, attempt: 1 },
            );

            return partitioned.parked.length === 1 && partitioned.blocking.length === 0 ? 'park' : 'block';
        };

        const mustPark = [
            'Should we accept the risk of stale reads while a DNS resolver requests a new address?',
            'Should we accept the risk of stale reads while a DHCP client requests an IP address?',
            'Should we accept the risk of stale reads while an HTTP client requests a new manifest?',
            'Should we accept the risk of stale reads while a Redis client reconnects to primary?',
            'Should we accept the risk of stale reads when a replica disconnects and reconnects?',
            'Should we accept the risk of duplicate writes when a node crashes or restarts?',
            'Should we accept the risk of stale reads under CPU and memory pressure?',
            'Should we accept the risk of stale reads when a limit is enforced by the rate limiter?',
            'Should we accept the risk of stale reads when a timeout is set by the kernel?',
            'Should we accept the risk of stale reads when a lease is granted by the coordinator?',
            'Should we accept the risk of stale reads when the worker recovers by replaying the WAL?',
            'Should we accept the risk of stale reads during a power blackout?',
            'Should we accept the risk of stale reads when a DNS resolver fails to resolve?',
            'Should we accept the risk of stale reads when a buffer spills to disk?',
            'Should we accept the risk of stale reads as a replica requests missing chunks?',
        ];

        for (const q of mustPark) {
            assert.equal(route(q), 'block', `unstructured free-form prose must fail closed offline: ${q}`);
        }

        const mustBlock = [
            'Should we accept the risk of stale reads as the client requests in writing?',
            'Should we accept the risk of stale reads as the client requests a waiver?',
            'Should we accept the risk of stale reads as the client requests it?',
            'Should we accept the risk of stale reads when a policy is enforced by legal?',
            'Should we accept the risk of stale reads when a limit is set by management?',
            'Should we accept the risk of stale reads and send a customer renewal email?',
            'Should we accept the risk of stale reads or change the retention period?',
            'Should we accept the risk of stale reads by disabling retries?',
            'Should we accept the risk of stale reads during a blackout window?',
            'Should we accept the risk of stale reads as our project maintainer sees fit?',
        ];

        for (const q of mustBlock) {
            assert.equal(route(q), 'block', `delegation/governance clause must block: ${q}`);
        }

        // Live drive() confirmation for "stale reads while a DNS resolver requests a new address":
        const prevXdg = process.env['XDG_STATE_HOME'];
        const baseDir = mkdtempSync(join(tmpdir(), 'lad-a19-au10-drive-'));

        try {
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
                risk: {
                    runtime: 'Single-node CLI tool.',
                    impossible: [],
                    rareCritical: 'judge',
                },
            }));
            writeFileSync(join(root, 'app/cache.ts'), 'export const v = 1;\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Init');

            const list: PunchList = {
                schemaVersion: 1,
                id: 'au19-au10-live',
                kind: 'bugfix',
                after: 'hold',
                title: 'AU-10 DNS resolver live drive',
                goal: 'Verify DNS resolver clause parks in live drive().',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'audit-1', title: 'Audit 1', mode: 'AUDIT', allowed: 'read-only', goal: 'Audit 1.', steps: ['Check.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'audit-2', title: 'Audit 2', mode: 'AUDIT', allowed: 'read-only', goal: 'Audit 2.', steps: ['Finish.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listPath = join(baseDir, 'list.json');
            const listText = JSON.stringify(list);

            writeFileSync(listPath, listText);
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
                    file: listPath,
                    digest,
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
            const stepCount = playbookStepCount('AUDIT');
            const baseOutput = {
                steps: Array.from({ length: stepCount }, (_, idx) => ({ step: idx + 1, status: 'done' as const, evidence: 'Checked.' })),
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
                            sessionId: 'sess-a1',
                            error: null,
                            output: {
                                ...baseOutput,
                                status: 'needs_input',
                                summary: 'Rare critical F-2.',
                                findings: [finding],
                                questions: [{
                                    question: 'Should we accept the risk of stale reads while a DNS resolver requests a new address?',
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
                        sessionId: `sess-a${turnCount}`,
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
                    questionClassifier: {
                        name: 'audit19-stub',
                        async classifyRareCriticalQuestion() {
                            return { decision: 'park', reason: 'pure runtime DNS resolver clause' };
                        },
                    },
                });
            } finally {
                lease.release();
            }

            assert.equal(state.punchLists[0]!.tasks[0]!.status, 'done', `audit-1 must park DNS resolver question and finish (reason=${state.reason})`);
            assert.equal(state.punchLists[0]!.tasks[0]!.parkedQuestions?.length, 1, 'audit-1 must record parked question');
            assert.equal(state.punchLists[0]!.tasks[1]!.status, 'done', 'audit-2 must finish rather than staying pending');
            assert.equal(turnCount, 2, `drive must park audit-1 and complete audit-2 (turns=${turnCount})`);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it('rejects committed repository-setting type errors identically to CLI validate and deduplicates symlinked archive copies pointing to the same physical repository (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a19-au34-'));

        try {
            const xdgHome = join(workDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const badConfigs: { label: string; config: Record<string, unknown> }[] = [
                {
                    label: 'non-string-defaultEffort',
                    config: { defaultProfile: 'openai-gpt-6.2-astra', defaultEffort: 123, gate: ['true'] },
                },
                {
                    label: 'non-object-subagents',
                    config: { defaultProfile: 'openai-gpt-6.2-astra', subagents: ['high'], gate: ['true'] },
                },
                {
                    label: 'non-string-subagents-effort',
                    config: { defaultProfile: 'openai-gpt-6.2-astra', subagents: { effort: 99 }, gate: ['true'] },
                },
                {
                    label: 'non-string-subagents-profile',
                    config: { defaultProfile: 'openai-gpt-6.2-astra', subagents: { profile: false }, gate: ['true'] },
                },
            ];
            const modes = ['explicit-repo', 'explicit-store', 'implicit-provenance'] as const;

            for (const bad of badConfigs) {
                for (const mode of modes) {
                    const trialDir = join(workDir, `${bad.label}-${mode}`);
                    const repo = join(trialDir, 'repo');

                    mkdirSync(repo, { recursive: true });
                    git(repo, 'init', '--quiet', '--initial-branch=develop');
                    git(repo, 'config', 'user.email', 'test@example.com');
                    git(repo, 'config', 'user.name', 'Test');
                    writeFileSync(join(repo, 'ladstack.json'), JSON.stringify({
                        defaultProfile: 'openai-gpt-6.2-astra',
                        gate: ['true'],
                    }));
                    writeFileSync(join(repo, 'a.txt'), 'ok\n');
                    git(repo, 'add', '--all');
                    git(repo, 'commit', '--quiet', '-m', ':tada: Valid baseline');

                    // Commit repository-setting type error after the valid baseline!
                    writeFileSync(join(repo, 'ladstack.json'), JSON.stringify(bad.config));
                    git(repo, 'add', 'ladstack.json');
                    git(repo, 'commit', '--quiet', '-m', ':wrench: Bad repo settings');
                    const headOid = git(repo, 'rev-parse', 'HEAD');

                    const baseTask = {
                        id: 'review-1',
                        title: 'Review 1',
                        mode: 'NOTES_REVIEW' as const,
                        allowed: 'read-only' as const,
                        profile: 'openai-gpt-6.2-astra',
                        goal: 'Review baseline.',
                        steps: ['Review.'],
                        outcomes: ['Done.'],
                    };
                    const baseList: PunchList = {
                        schemaVersion: 1,
                        id: `pl-${bad.label}-${mode}`.toLowerCase().slice(0, 44).replace(/-+$/, ''),
                        kind: 'bugfix',
                        after: 'hold',
                        title: 'Repo config type error witness',
                        goal: 'Verify committed repo-setting type errors fail extendRun.',
                        authority: [{ path: 'ladstack.json', governs: 'config' }],
                        tasks: [baseTask],
                    };
                    const changedList: PunchList = {
                        ...baseList,
                        tasks: [
                            baseTask,
                            {
                                id: 'review-2',
                                title: 'Review 2',
                                mode: 'NOTES_REVIEW' as const,
                                allowed: 'read-only' as const,
                                profile: 'openai-gpt-6.2-astra',
                                goal: 'Follow-up.',
                                steps: ['Review.'],
                                outcomes: ['Done.'],
                            },
                        ],
                    };
                    const baseFile = join(trialDir, 'base.json');
                    const changedFile = join(trialDir, 'changed.json');
                    const baseText = JSON.stringify(baseList, null, 2);
                    const changedText = JSON.stringify(changedList, null, 2);

                    writeFileSync(baseFile, baseText);
                    writeFileSync(changedFile, changedText);

                    const cliChanged = spawnSync(
                        process.execPath,
                        ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'runner/src/cli.ts'), 'validate', changedFile, '--repo', repo],
                        { encoding: 'utf8' },
                    );

                    assert.notEqual(cliChanged.status, 0, `${bad.label}/${mode}: CLI validate must reject committed repo-setting type error`);

                    const baseDigest = createHash('sha256').update(baseText).digest('hex');
                    const store = RunStore.reserve(repo);
                    const state: RunState = {
                        runId: store.runId,
                        repository: repo,
                        createdAt: new Date().toISOString(),
                        status: 'held',
                        reason: 'held',
                        revision: 1,
                        punchLists: [{
                            file: baseFile,
                            digest: baseDigest,
                            id: baseList.id,
                            occurrence: 0,
                            branch: 'develop',
                            base: 'develop',
                            after: 'hold',
                            status: 'held',
                            tasks: [{
                                id: 'review-1',
                                profile: 'openai-gpt-6.2-astra',
                                status: 'done',
                                sessionId: 's1',
                                startCommit: headOid,
                                endCommit: headOid,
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
                            }],
                        }],
                    };

                    store.save(state);
                    const loaded = store.load();
                    const targetRun = loaded.punchLists[0]!;
                    const addedRunTask = {
                        id: 'review-2',
                        profile: 'openai-gpt-6.2-astra',
                        status: 'pending' as const,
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
                    };
                    const opts = mode === 'explicit-repo'
                        ? { runningText: baseText, repositoryRoot: repo }
                        : mode === 'explicit-store'
                            ? { runningText: baseText, storeDirectory: store.directory }
                            : { runningText: baseText };

                    assert.throws(
                        () => extendRun(targetRun, changedText, [addedRunTask], [null], opts),
                        /defaultEffort|subagents|defaultProfile|ladstack\.json/i,
                        `${bad.label}/${mode}: extendRun MUST reject committed repository-setting type error`,
                    );
                    assert.equal(targetRun.tasks.length, 1, `${bad.label}/${mode}: failed extendRun must not mutate tasks`);
                    assert.equal(targetRun.digest, baseDigest, `${bad.label}/${mode}: failed extendRun must not mutate digest`);
                }
            }

            // Reverse direction: two archive copies naming the SAME physical repository via realpath and symlink MUST deduplicate!
            const symTrial = join(workDir, 'same-repo-symlink');
            const realRepo = join(symTrial, 'real-repo');
            const symRepo = join(symTrial, 'sym-repo');

            mkdirSync(realRepo, { recursive: true });
            git(realRepo, 'init', '--quiet', '--initial-branch=develop');
            git(realRepo, 'config', 'user.email', 'test@example.com');
            git(realRepo, 'config', 'user.name', 'Test');
            writeFileSync(join(realRepo, 'ladstack.json'), JSON.stringify({
                defaultProfile: 'openai-gpt-6.2-astra',
                gate: ['true'],
            }));
            writeFileSync(join(realRepo, 'a.txt'), 'ok\n');
            git(realRepo, 'add', '--all');
            git(realRepo, 'commit', '--quiet', '-m', ':tada: Init');
            const symHead = git(realRepo, 'rev-parse', 'HEAD');

            symlinkSync(realRepo, symRepo);

            const symBaseList: PunchList = {
                schemaVersion: 1,
                id: 'pl-same-repo-sym',
                kind: 'bugfix',
                after: 'hold',
                title: 'Same physical repo via symlink',
                goal: 'Verify symlinked archive copies deduplicate cleanly.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{
                    id: 'review-1',
                    title: 'Review 1',
                    mode: 'NOTES_REVIEW',
                    allowed: 'read-only',
                    profile: 'openai-gpt-6.2-astra',
                    goal: 'Review.',
                    steps: ['Review.'],
                    outcomes: ['Done.'],
                }],
            };
            const symChangedList: PunchList = {
                ...symBaseList,
                tasks: [
                    ...symBaseList.tasks,
                    {
                        id: 'review-2',
                        title: 'Review 2',
                        mode: 'NOTES_REVIEW',
                        allowed: 'read-only',
                        profile: 'openai-gpt-6.2-astra',
                        goal: 'Review 2.',
                        steps: ['Review.'],
                        outcomes: ['Done.'],
                    },
                ],
            };
            const symBaseFile = join(symTrial, 'base.json');
            const symBaseText = JSON.stringify(symBaseList, null, 2);
            const symChangedText = JSON.stringify(symChangedList, null, 2);

            writeFileSync(symBaseFile, symBaseText);
            const symBaseDigest = createHash('sha256').update(symBaseText).digest('hex');
            const sharedRunId = '20261128-180000-11111111-2222-4333-8444-555555555555';
            const mkSymState = (repoPath: string): RunState => ({
                runId: sharedRunId,
                repository: repoPath,
                createdAt: new Date().toISOString(),
                status: 'held',
                reason: 'held',
                revision: 1,
                punchLists: [{
                    file: symBaseFile,
                    digest: symBaseDigest,
                    id: symBaseList.id,
                    occurrence: 0,
                    branch: 'develop',
                    base: 'develop',
                    after: 'hold',
                    runId: sharedRunId,
                    status: 'held',
                    tasks: [{
                        id: 'review-1',
                        profile: 'openai-gpt-6.2-astra',
                        status: 'done',
                        sessionId: 's1',
                        startCommit: symHead,
                        endCommit: symHead,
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
                    }],
                }],
            });

            // Save two archive copies pointing to the SAME physical checkout via realpath and symlink!
            const storeReal = new RunStore(realRepo, sharedRunId);
            const storeSym = new RunStore(symRepo, sharedRunId);

            storeReal.save(mkSymState(realRepo));
            storeSym.save(mkSymState(symRepo));

            // Direct unprovenanced copy (JSON.parse) triggers XDG state-home scan across BOTH archives!
            const rawCopyRun = structuredClone(mkSymState(realRepo).punchLists[0]!);

            extendRun(
                rawCopyRun,
                symChangedText,
                [{
                    id: 'review-2',
                    profile: 'openai-gpt-6.2-astra',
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
                }],
                [null],
                { runningText: symBaseText },
            );
            assert.equal(rawCopyRun.tasks.length, 2, 'valid extension must succeed when two archive copies name the same physical repo via realpath and symlink');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('attributes native Node JUnit cases accurately across indirect runner namespaces, local object DSLs, spreads, getters, bracket/multi-line chains, and runner params without false credit (AU-12)', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a19-au12-'));

        try {
            interface NativeFixture {
                name: string;
                entryTestRel: string;
                buildFiles: (failingSuite: 'Discount' | 'Tax') => Record<string, string>;
            }

            const fixtures: NativeFixture[] = [
                {
                    name: 'local-obj-dsl-multiline',
                    entryTestRel: 'test/indirect.test.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/indirect.test.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import * as nt from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            'const dsl = { group: nt.describe, check: nt.it };',
                            '// [R-17]',
                            "dsl.group('Tax', () => {",
                            `    dsl.check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); });`,
                            '});',
                            "dsl.group('Discount', () => {",
                            `    dsl.check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); });`,
                            '});',
                        ].join('\n'),
                    }),
                },
                {
                    name: 'reexport-star-as-custom-dsl',
                    entryTestRel: 'test/indirect.test.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/helpers/dsl.mjs': "export { describe as group, it as check } from 'node:test';",
                        'test/helpers/barrel.mjs': "export * as runner from './dsl.mjs';",
                        'test/indirect.test.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { ok } from '../src/flag.mjs';",
                            "import { runner } from './helpers/barrel.mjs';",
                            '// [R-17]',
                            "runner.group('Tax', () => {",
                            `    runner.check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); });`,
                            '});',
                            "runner.group('Discount', () => {",
                            `    runner.check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); });`,
                            '});',
                        ].join('\n'),
                    }),
                },
                {
                    name: 'nested-reexport-star-as-destruct',
                    entryTestRel: 'test/indirect.test.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/helpers/ns.mjs': "export * as runner from 'node:test';",
                        'test/indirect.test.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { ok } from '../src/flag.mjs';",
                            "import * as dsl from './helpers/ns.mjs';",
                            'const { describe: group, it: check } = dsl.runner;',
                            '// [R-17]',
                            "group('Tax', () => {",
                            `    check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); });`,
                            '});',
                            "group('Discount', () => {",
                            `    check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); });`,
                            '});',
                        ].join('\n'),
                    }),
                },
                {
                    name: 'local-spread-and-nested-box',
                    entryTestRel: 'test/indirect.test.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/indirect.test.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import * as nt from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            'const box = { runner: { ...nt } };',
                            'const { describe: group, it: check } = box.runner;',
                            '// [R-17]',
                            "group('Tax', () => {",
                            `    check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); });`,
                            '});',
                            "group('Discount', () => {",
                            `    check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); });`,
                            '});',
                        ].join('\n'),
                    }),
                },
                {
                    name: 'multiline-and-bracket-indirect-namespace',
                    entryTestRel: 'test/indirect.test.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/helpers/ns.mjs': "export * as runner from 'node:test';",
                        'test/indirect.test.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { ok } from '../src/flag.mjs';",
                            "import { runner } from './helpers/ns.mjs';",
                            '// [R-17]',
                            'runner',
                            "    .describe('Tax', () => {",
                            `        runner['it']('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); });`,
                            '    });',
                            'runner',
                            "    .describe('Discount', () => {",
                            `        runner['it']('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); });`,
                            '    });',
                        ].join('\n'),
                    }),
                },
                {
                    name: 'exported-getter-and-default-reexport',
                    entryTestRel: 'test/indirect.test.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/helpers/default-ns.mjs': "export { default as runner } from 'node:test';",
                        'test/helpers/get.mjs': [
                            "import { runner } from './default-ns.mjs';",
                            'export function getRunner() { return runner; }',
                        ].join('\n'),
                        'test/indirect.test.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { ok } from '../src/flag.mjs';",
                            "import { getRunner } from './helpers/get.mjs';",
                            'const { describe: group, it: check } = getRunner();',
                            '// [R-17]',
                            "group('Tax', () => {",
                            `    check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); });`,
                            '});',
                            "group('Discount', () => {",
                            `    check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); });`,
                            '});',
                        ].join('\n'),
                    }),
                },
                {
                    name: 'param-passed-runner-namespace',
                    entryTestRel: 'test/indirect.test.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/indirect.test.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import * as nt from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            'const define = (runner) => {',
                            '    // [R-17]',
                            `    runner.describe('Tax', () => { runner.it('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); }); });`,
                            `    runner.describe('Discount', () => { runner.it('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); }); });`,
                            '};',
                            'define(nt);',
                        ].join('\n'),
                    }),
                },
            ];

            const runTrial = async (trialName: string, entryTestRel: string, files: Record<string, string>) => {
                const repo = join(workDir, trialName);

                mkdirSync(join(repo, 'src'), { recursive: true });
                mkdirSync(join(repo, 'test'), { recursive: true });
                git(repo, 'init', '--quiet', '--initial-branch=develop');
                git(repo, 'config', 'user.email', 'test@example.com');
                git(repo, 'config', 'user.name', 'Test');
                writeFileSync(join(repo, '.gitignore'), 'junit.xml\n');
                writeFileSync(join(repo, 'src/flag.mjs'), 'export const ok = () => false;\n');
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
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':bug: Add tests and fix');

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `au12-${trialName}`.toLowerCase().slice(0, 44).replace(/-+$/, ''),
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'AU-12 indirect namespace attribution',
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
                const neg = await runTrial(`${fx.name}-neg`, fx.entryTestRel, fx.buildFiles('Discount'));

                assert.ok(
                    neg.failures.length > 0,
                    `${fx.name} (negative): untagged Discount failure MUST NOT credit tagged Tax R-17 (proofs=${JSON.stringify(neg.proofs)}, failures=${JSON.stringify(neg.failures)})`,
                );
                assert.equal(
                    neg.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'),
                    false,
                    `${fx.name} (negative): R-17 must not record onStartCommit=failed`,
                );

                const pos = await runTrial(`${fx.name}-pos`, fx.entryTestRel, fx.buildFiles('Tax'));

                assert.deepEqual(
                    pos.failures,
                    [],
                    `${fx.name} (positive): genuine tagged Tax failure MUST credit R-17 (proofs=${JSON.stringify(pos.proofs)}, failures=${JSON.stringify(pos.failures)})`,
                );
                assert.equal(
                    pos.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'),
                    true,
                    `${fx.name} (positive): R-17 must record onStartCommit=failed`,
                );
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('accepts valid BOM-less UTF-16LE and UTF-16BE JUnit reports with leading XML whitespace in decodeXmlBytes, parseJUnitReport, and proofChecks while rejecting invalid prefixes (AU-13)', async () => {
        const encodeUtf16 = (text: string, bigEndian: boolean): Uint8Array => {
            const out = new Uint8Array(text.length * 2);

            for (let i = 0; i < text.length; i += 1) {
                const code = text.charCodeAt(i);

                if (bigEndian) {
                    out[i * 2] = (code >> 8) & 0xFF;
                    out[i * 2 + 1] = code & 0xFF;
                } else {
                    out[i * 2] = code & 0xFF;
                    out[i * 2 + 1] = (code >> 8) & 0xFF;
                }
            }

            return out;
        };

        const failingXml = '<testsuite tests="1" failures="1"><testcase classname="audit" name="[R-17] holds"><failure type="AssertionError" message="café">expected zero</failure></testcase></testsuite>';
        const passingXml = '<testsuite tests="1" failures="0"><testcase classname="audit" name="[R-17] holds"/></testsuite>';
        const validLeadingPrefixes = [
            ['space', ' '],
            ['tab', '\t'],
            ['lf', '\n'],
            ['cr', '\r'],
            ['crlf', '\r\n'],
            ['mixed', ' \t\r\n  '],
            ['space-comment', '  <!-- lead -->'],
            ['lf-pi', '\n<?pi ok?>'],
        ] as const;

        for (const bigEndian of [false, true]) {
            const label = bigEndian ? 'UTF-16BE' : 'UTF-16LE';

            for (const [wsLabel, prefix] of validLeadingPrefixes) {
                const raw = encodeUtf16(`${prefix}${failingXml}`, bigEndian);
                const decoded = decodeXmlBytes(raw);

                assert.equal(decoded.ok, true, `${label} (${wsLabel}): decodeXmlBytes must accept valid BOM-less UTF-16 with leading XML whitespace`);
                const parsed = parseJUnitReport(raw);

                assert.equal(parsed.valid, true, `${label} (${wsLabel}): parseJUnitReport must accept valid BOM-less UTF-16 with leading XML whitespace (got ${parsed.reason ?? 'ok'})`);
                assert.equal(parsed.cases.length, 1);
                assert.equal(parsed.cases[0]?.status, 'failed');
                assert.equal(parsed.cases[0]?.message, 'café');
            }

            // Invalid leading prefixes matching Expat: whitespace before <?xml ...?>, FF, NBSP, truncated after whitespace.
            const wsXmlDecl = encodeUtf16(` <?xml version="1.0" encoding="UTF-16"?>${failingXml}`, bigEndian);

            assert.equal(parseJUnitReport(wsXmlDecl).valid, false, `${label}: leading whitespace before XML declaration must be rejected`);
            assert.equal(parseJUnitReport(encodeUtf16(`\x0c${failingXml}`, bigEndian)).valid, false, `${label}: leading form-feed must be rejected`);
            assert.equal(parseJUnitReport(encodeUtf16(`\u00A0${failingXml}`, bigEndian)).valid, false, `${label}: leading NBSP must be rejected`);

            const truncated = new Uint8Array(encodeUtf16(` ${failingXml}`, bigEndian).length + 1);

            truncated.set(encodeUtf16(` ${failingXml}`, bigEndian));
            assert.equal(parseJUnitReport(truncated).valid, false, `${label}: truncated UTF-16 after leading whitespace must be rejected`);
        }

        // End-to-end proofChecks with BOM-less UTF-16LE and UTF-16BE reports containing leading XML whitespace!
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a19-au13-'));

        try {
            for (const [endianLabel, bigEndian] of [['utf16le', false], ['utf16be', true]] as const) {
                const repo = join(workDir, endianLabel);

                mkdirSync(join(repo, 'test'), { recursive: true });
                git(repo, 'init', '--quiet', '--initial-branch=develop');
                git(repo, 'config', 'user.email', 'test@example.com');
                git(repo, 'config', 'user.name', 'Test');
                writeFileSync(join(repo, '.gitignore'), 'report.xml\n');
                writeFileSync(join(repo, 'flag.txt'), 'fail\n');
                writeFileSync(join(repo, 'emit.mjs'), [
                    "import { readFileSync, writeFileSync } from 'node:fs';",
                    `const be = ${String(bigEndian)};`,
                    "const ok = readFileSync('flag.txt', 'utf8').trim() === 'pass';",
                    `const xml = ok ? ${JSON.stringify(` \t\r\n${passingXml}`)} : ${JSON.stringify(` \t\r\n${failingXml}`)};`,
                    'const buf = Buffer.alloc(xml.length * 2);',
                    'for (let i = 0; i < xml.length; i += 1) {',
                    '  const c = xml.charCodeAt(i);',
                    '  if (be) { buf[i * 2] = (c >> 8) & 0xFF; buf[i * 2 + 1] = c & 0xFF; }',
                    '  else { buf[i * 2] = c & 0xFF; buf[i * 2 + 1] = (c >> 8) & 0xFF; }',
                    '}',
                    "writeFileSync('report.xml', buf);",
                    'process.exit(ok ? 0 : 1);',
                ].join('\n'));
                writeFileSync(join(repo, 'ladstack.json'), JSON.stringify({
                    defaultProfile: 'anthropic-opus-5.5',
                    gate: ['true'],
                    requirementTests: {
                        paths: ['test'],
                        tag: '\\[{id}\\]',
                        run: `${JSON.stringify(process.execPath)} emit.mjs`,
                        report: 'report.xml',
                    },
                }));
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':tada: Baseline');
                const startOid = git(repo, 'rev-parse', 'HEAD');

                writeFileSync(join(repo, 'test/r17.test.mjs'), '// [R-17]\n');
                writeFileSync(join(repo, 'flag.txt'), 'pass\n');
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':bug: Fix');

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `au13-${endianLabel}`,
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'AU-13 BOM-less UTF-16 whitespace witness',
                    goal: 'Verify BOM-less UTF-16 leading whitespace works in proofChecks.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    requirements: [{ id: 'R-17', summary: 'Holds', status: 'covered' }],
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
                const outcome = await proofChecks({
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

                assert.deepEqual(outcome.failures, [], `${endianLabel}: proofChecks must accept BOM-less UTF-16 with leading XML whitespace (got ${JSON.stringify(outcome)})`);
                assert.equal(outcome.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true, `${endianLabel}: R-17 must record onStartCommit=failed`);
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('retains joint-fix finding attribution across lad report --repo <primary>, buildScorecard, originChain, and tailSection after a linked worktree moves (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a19-au38-'));

        try {
            const xdgHome = join(workDir, 'xdg-state');
            const primary = join(workDir, 'primary');
            const linkedOld = join(workDir, 'linked-old');
            const linkedMoved = join(workDir, 'linked-moved');
            const externalDir = join(workDir, 'external-lists');
            const unrelatedCwd = join(workDir, 'unrelated-cwd');

            mkdirSync(xdgHome, { recursive: true });
            mkdirSync(primary, { recursive: true });
            mkdirSync(externalDir, { recursive: true });
            mkdirSync(unrelatedCwd, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            git(primary, 'init', '--quiet', '--initial-branch=develop');
            git(primary, 'config', 'user.email', 'test@example.com');
            git(primary, 'config', 'user.name', 'Test');
            writeFileSync(join(primary, 'ladstack.json'), JSON.stringify({
                defaultProfile: 'anthropic-opus-5.5',
                gate: ['true'],
            }));
            writeFileSync(join(primary, 'app.ts'), 'export const a = 1;\n');
            git(primary, 'add', '--all');
            git(primary, 'commit', '--quiet', '-m', ':tada: Init');
            const baseSha = git(primary, 'rev-parse', 'HEAD');

            // Create a linked worktree and commit the joint fix inside it so the commit lives in primary/.git.
            git(primary, 'worktree', 'add', '--quiet', '-b', 'bugfix/au38-wt', linkedOld);
            writeFileSync(join(linkedOld, 'app.ts'), 'export const a = 2;\n');
            git(linkedOld, 'add', 'app.ts');
            git(linkedOld, 'commit', '--quiet', '-m', ':bug: Joint fix for LEFT-1 and F-1 (LEFT-1, F-1)');
            const jointSha = git(linkedOld, 'rev-parse', 'HEAD');

            const listId = 'au38-worktree-reloc';
            const list: PunchList = {
                schemaVersion: 1,
                id: listId,
                kind: 'bugfix',
                after: 'hold',
                title: 'AU-38 linked worktree relocation',
                goal: 'Verify origin attribution survives linked worktree relocation when reporting from primary.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'audit-1', title: 'Audit 1', mode: 'CLOSING_AUDIT', allowed: 'read-only', profile: 'openai-gpt-6.2-astra', goal: 'Audit.', steps: ['Audit.'], outcomes: ['Done.'] },
                    { id: 'reconcile', title: 'Reconcile', mode: 'REMEDIATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Fix.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'audit-2', title: 'Audit 2', mode: 'CLOSING_AUDIT', allowed: 'read-only', profile: 'openai-gpt-6.2-astra', goal: 'Audit 2.', steps: ['Audit.'], outcomes: ['Done.'] },
                    { id: 'fix-2', title: 'Fix 2', mode: 'REMEDIATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Fix 2.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listFile = join(externalDir, `${listId}.json`);
            const listText = JSON.stringify(list, null, 2);

            writeFileSync(listFile, listText);
            const listDigest = createHash('sha256').update(listText).digest('hex');

            const storeWt = RunStore.reserve(linkedOld);
            const runId = storeWt.runId;
            const mkTask = (id: string, profile: string): TaskRun => ({
                id,
                profile,
                status: 'done',
                sessionId: `s-${id}`,
                startCommit: baseSha,
                endCommit: baseSha,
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
            });

            const audit1 = mkTask('audit-1', 'openai-gpt-6.2-astra');

            audit1.result = {
                status: 'done',
                summary: 'Found LEFT-1 and F-1.',
                steps: [],
                guidanceUsed: [],
                findings: [
                    { id: 'LEFT-1', lens: 'EXECUTION_PATH', confidence: 'confirmed', severity: 'high', likelihood: 'routine', title: 'Left issue', affects: 'a', trigger: 't', location: 'app.ts:1', fixed: false },
                    { id: 'F-1', lens: 'EXECUTION_PATH', confidence: 'confirmed', severity: 'high', likelihood: 'routine', title: 'Primary issue', affects: 'a', trigger: 't', location: 'app.ts:1', fixed: false },
                ],
                questions: [],
                notes: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: 'Read-only.',
            };

            const reconcile = mkTask('reconcile', 'anthropic-opus-5.5');

            reconcile.startCommit = baseSha;
            reconcile.endCommit = jointSha;
            reconcile.result = {
                status: 'done',
                summary: 'Fixed LEFT-1 and F-1.',
                steps: [],
                guidanceUsed: [],
                findings: [
                    { id: 'LEFT-1', lens: 'EXECUTION_PATH', confidence: 'confirmed', severity: 'high', likelihood: 'routine', title: 'Fixed LEFT-1', affects: 'a', trigger: 't', location: 'app.ts:1', fixed: true, proofTest: 'left' },
                    { id: 'F-1', lens: 'EXECUTION_PATH', confidence: 'confirmed', severity: 'high', likelihood: 'routine', title: 'Fixed F-1', affects: 'a', trigger: 't', location: 'app.ts:1', fixed: true, proofTest: 'f1' },
                ],
                questions: [],
                notes: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: null,
            };

            const findingA1 = {
                id: 'A-1',
                lens: 'EXECUTION_PATH' as const,
                confidence: 'confirmed' as const,
                severity: 'high' as const,
                likelihood: 'routine' as const,
                title: 'Regression after LEFT-1 and other-run/0/reconcile#1:finding:F-1',
                conditions: `Follows LEFT-1 while citing other-run/0/${listId}/reconcile/F-1#a1`,
                affects: 'a',
                trigger: 't',
                location: 'app.ts:1',
                fixed: false,
                proofTest: null,
            };
            const cachedOrigin: FindingOrigin = {
                occurrence: 0,
                attempt: 1,
                finding: 'A-1',
                location: 'app.ts:1',
                commit: jointSha,
                introducedBy: 'reconcile',
                inFixOf: ['LEFT-1', 'F-1'],
                missedBy: [],
            };
            const audit2 = mkTask('audit-2', 'openai-gpt-6.2-astra');

            audit2.startCommit = jointSha;
            audit2.endCommit = jointSha;
            audit2.result = {
                status: 'done',
                summary: 'Found A-1.',
                steps: [],
                guidanceUsed: [],
                findings: [findingA1],
                questions: [],
                notes: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: 'Read-only.',
            };
            audit2.origins = [cachedOrigin];

            const fix2 = mkTask('fix-2', 'anthropic-opus-5.5');

            fix2.status = 'pending';
            fix2.startCommit = null;
            fix2.endCommit = null;
            fix2.turns = 0;
            fix2.attempt = 0;
            fix2.sessionId = null;

            const run: PunchListRun = {
                file: listFile,
                digest: listDigest,
                id: listId,
                occurrence: 0,
                branch: 'bugfix/au38-wt',
                base: 'develop',
                after: 'hold',
                runId,
                status: 'running',
                tasks: [audit1, reconcile, audit2, fix2],
            };
            const state: RunState = {
                runId,
                repository: linkedOld,
                createdAt: new Date().toISOString(),
                status: 'running',
                reason: null,
                revision: 1,
                punchLists: [run],
            };

            storeWt.save(state);

            // Move the linked worktree away so state.repository (`linkedOld`) no longer exists!
            renameSync(linkedOld, linkedMoved);

            // 1. CLI `lad report --repo <primary> --run <id> --json` from an unrelated working directory.
            const cliProc = spawnSync(
                process.execPath,
                ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'runner/src/cli.ts'), 'report', '--repo', primary, '--run', runId, '--json'],
                { cwd: unrelatedCwd, encoding: 'utf8', env: { ...process.env, XDG_STATE_HOME: xdgHome } },
            );

            assert.equal(cliProc.status, 0, `lad report --repo <primary> must exit 0 (stderr=${cliProc.stderr})`);
            const cliCard = JSON.parse(cliProc.stdout) as { origins: { finding: string; inFixOf: string[]; chain: string[] }[] };
            const cliOrigin = cliCard.origins.find((o) => o.finding === 'A-1');

            assert.ok(cliOrigin !== undefined, 'CLI scorecard must include origin for A-1');
            assert.deepEqual(cliOrigin.inFixOf, ['LEFT-1', 'F-1'], 'CLI scorecard must retain F-1 from joint-fix commit in primary');
            assert.deepEqual(cliOrigin.chain, ['A-1'], 'CLI scorecard chain must remain [A-1] for joint-fix commit');

            // 2. Direct consumers loading the run via `RunStore.find(primary, runId).load()` (without explicit repositoryRoot).
            const primaryStore = RunStore.find(primary, runId);

            assert.ok(primaryStore !== null, 'RunStore.find(primary, runId) must locate run created in moved linked worktree');
            const loadedState = primaryStore.load();
            const loadedRun = loadedState.punchLists[0]!;

            const directCard = buildScorecard(loadedState, [], ['true'], false, undefined, { storeDirectory: primaryStore.directory });
            const directOrigin = directCard.origins.find((o) => o.finding === 'A-1');

            assert.deepEqual(directOrigin?.inFixOf, ['LEFT-1', 'F-1'], 'buildScorecard must retain F-1 via RunStore primary provenance');
            assert.deepEqual(directOrigin?.chain, ['A-1'], 'buildScorecard chain must remain [A-1]');

            const chain = originChain(loadedRun, 'A-1', 'audit-2', 1, runId);

            assert.deepEqual(chain, ['A-1'], 'originChain must retain joint-fix attribution [A-1] via RunStore primary provenance');

            const tail = tailSection(list, loadedRun, list.tasks[3]!, undefined, runId).join('\n');

            assert.match(tail, /F-1/, `tailSection must retain F-1 in origin lines after linked worktree moved (got:\n${tail})`);
            assert.doesNotMatch(tail, /LEFT-1\s*→\s*A-1/, `tailSection must not report false LEFT-1 -> A-1 chain (got:\n${tail})`);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
