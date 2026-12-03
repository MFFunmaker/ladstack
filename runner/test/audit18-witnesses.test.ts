import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dirname } from 'node:path';
import { describe, it } from 'node:test';
import { parseJUnitReport, proofChecks } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver, TurnOutcome, TurnRequest } from '../src/drivers/driver.ts';
import { extendRun } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { findingOrigins, isForeignRunOrigin, originChain } from '../src/origins.ts';
import type { FindingOrigin } from '../src/origins.ts';
import { cleanGitEnv, requireRepositoryLease } from '../src/ownership.ts';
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

describe('Closing Audit 18 standalone regression witnesses', () => {
    it('mirrors hard-linked symlink inodes across tracked files, ignored deps, cross-dep roots, and mixed pairs and invalidates ControlVersion on grouping changes (AU-11)', async () => {
        if (process.platform !== 'linux') return;

        const prevXdg = process.env['XDG_STATE_HOME'];
        const baseDir = mkdtempSync(join(tmpdir(), 'lad-a18-au11-'));

        try {
            const xdgHome = join(baseDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const cases = [
                {
                    label: 'tracked-symlink-pair',
                    anchor: 'app/tracked-link-a',
                    twin: 'app/tracked-link-b',
                    trackAnchor: true,
                    trackTwin: true,
                },
                {
                    label: 'ignored-symlink-pair',
                    anchor: 'vendor/local-link-a',
                    twin: 'vendor/local-link-b',
                    trackAnchor: false,
                    trackTwin: false,
                },
                {
                    label: 'cross-dep-symlink-pair',
                    anchor: 'vendor/local-link-a',
                    twin: 'node_modules/local-link-b',
                    trackAnchor: false,
                    trackTwin: false,
                },
                {
                    label: 'mixed-tracked-ignored-symlink-pair',
                    anchor: 'app/tracked-link-a',
                    twin: 'vendor/local-link-b',
                    trackAnchor: true,
                    trackTwin: false,
                },
            ] as const;

            for (const item of cases) {
                const root = join(baseDir, item.label);

                mkdirSync(join(root, 'app'), { recursive: true });
                mkdirSync(join(root, 'vendor'), { recursive: true });
                mkdirSync(join(root, 'node_modules'), { recursive: true });
                git(root, 'init', '--quiet', '--initial-branch=develop');
                git(root, 'config', 'user.email', 'test@example.com');
                git(root, 'config', 'user.name', 'Test');
                writeFileSync(join(root, '.gitignore'), 'vendor/local-*\nnode_modules/local-*\n');
                writeFileSync(join(root, 'root-target.txt'), 'shared-target\n');

                const gateCmd = `node -e "const fs=require('node:fs');const a=fs.lstatSync('${item.anchor}');const b=fs.lstatSync('${item.twin}');if(!a.isSymbolicLink()||!b.isSymbolicLink()||a.dev!==b.dev||a.ino!==b.ino)process.exit(1);"`;

                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                    defaultProfile: 'anthropic-opus-5.5',
                    gate: [gateCmd],
                }));

                if (item.trackAnchor) {
                    symlinkSync('../root-target.txt', join(root, item.anchor));
                }

                if (item.trackTwin) {
                    symlinkSync('../root-target.txt', join(root, item.twin));
                }

                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':tada: Seed repo');
                const baseTip = git(root, 'rev-parse', 'HEAD');

                git(root, 'checkout', '--quiet', '-b', 'bugfix/au18-symhl');
                writeFileSync(join(root, 'app/change.txt'), 'topic-change\n');
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':sparkles: Add topic change');
                const topicTip = git(root, 'rev-parse', 'HEAD');

                git(root, 'checkout', '--quiet', 'develop');

                if (!item.trackAnchor) {
                    symlinkSync('../root-target.txt', join(root, item.anchor));
                }

                try {
                    unlinkSync(join(root, item.twin));
                } catch {
                    // Absent when untracked.
                }

                linkSync(join(root, item.anchor), join(root, item.twin));

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `pl-${item.label}`.slice(0, 44),
                    kind: 'bugfix',
                    after: 'merge',
                    title: 'Symlink hard-link parity witness',
                    goal: 'Verify hard-linked symlink parity.',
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
                const listFile = join(baseDir, `${item.label}.json`);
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
                        branch: 'bugfix/au18-symhl',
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
                const cvLinked = buildControlVersion(state.punchLists[0]!, list, config, root, 1);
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
                    const result = await publish(lease, ctx, {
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
                        result.outcome,
                        'published',
                        `${item.label}: private gate MUST observe mirrored hard-linked symlink inode and publish cleanly (got ${result.outcome}: ${result.message})`,
                    );
                    assert.ok(result.publication !== null, `${item.label}: publication receipt expected`);
                    assert.ok(
                        git(root, 'show-ref', '--verify', '--hash', receiptRefFor(result.publication.id)).length >= 40,
                        `${item.label}: receipt ref must exist`,
                    );
                } finally {
                    lease.release();
                }

                // Breaking the hard link (replacing twin with an independent symlink to the same target) MUST invalidate ControlVersion.registry!
                unlinkSync(join(root, item.twin));
                symlinkSync('../root-target.txt', join(root, item.twin));
                const cvSplit = buildControlVersion(state.punchLists[0]!, list, config, root, 1);

                assert.notEqual(
                    cvLinked.registry,
                    cvSplit.registry,
                    `${item.label}: breaking hard-linked symlink inode grouping MUST invalidate ControlVersion.registry`,
                );
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it('parks pure runtime clauses including out-of-band heartbeats and runtime component verbs while blocking delegation riders in direct routing and live drive (AU-10)', async () => {
        const runId = '20261128-au18-au10';
        const finding = {
            id: 'F-2',
            lens: 'EXECUTION_PATH' as const,
            confidence: 'confirmed' as const,
            severity: 'critical' as const,
            likelihood: 'rare' as const,
            title: 'Stale reads under rare trigger',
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
            file: '/tmp/au18-au10.json',
            digest: '0'.repeat(64),
            id: 'au18-au10',
            occurrence: 0,
            branch: 'bugfix/au18-au10',
            base: 'develop',
            after: 'hold',
            status: 'running',
            tasks: [{
                id: 'review',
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
                    options: ['Accept', 'Fix'],
                    recommendation: null,
                    findingRefs: [`${runId}/0/review#1:finding:F-2`],
                }],
                syntheticRun,
                baseResult,
                'review',
                { runId, occurrence: 0, attempt: 1 },
            );

            return partitioned.parked.length === 1 && partitioned.blocking.length === 0 ? 'park' : 'block';
        };

        const mustPark = [
            'Should we accept the risk of stale reads as the worker sends an out-of-band heartbeat?',
            'Should we accept the risk of duplicate events during out-of-band signaling?',
            'Should we accept the risk of stale reads as the worker notifies listeners?',
            'Should we accept the risk of stale reads as the replica confirms the write?',
            'Should we accept the risk of stale reads as the server requires a handshake?',
            'Should we accept the risk of stale reads as the limiter allows a burst?',
            'Should we accept the risk of stale reads as the load balancer chooses a backend?',
            'Should we accept the risk of stale reads as the router directs traffic to a replica?',
            'Should we accept the risk of stale reads as the header specifies a TTL?',
            'Should we accept the risk of stale reads as the heartbeat indicates liveness?',
            'Should we accept the risk of stale reads as clock skew leads to stale reads?',
            'Should we accept the risk of stale reads when handling a PATCH request?',
            'Should we accept the risk of stale reads when a retry is scheduled?',
            'Should we accept the risk of stale reads when the worker reconnects with a fresh token?',
            'Should we accept the risk of stale reads when a process exits without flushing the buffer?',
            'Should we accept the risk of stale reads when a replica fails to sync?',
            'Should we accept the risk of stale reads during a burst of requests?',
            'Should we accept the risk of stale reads under lock contention?',
            'Should we accept the risk of stale reads under a burst of requests?',
            'Should we accept the risk of stale reads when requests block?',
            'Should we accept the risk of stale reads after a missed heartbeat?',
            'Should we accept the risk of stale reads when the raft cluster agrees on a leader?',
        ];

        for (const q of mustPark) {
            assert.equal(route(q), 'block', `unstructured free-form prose must fail closed offline: ${q}`);
        }

        const mustBlock = [
            'Should we accept the risk of stale reads as the client requests in writing?',
            'Should we accept the risk of stale reads as the client requests out-of-band?',
            'Should we accept the risk of stale reads after out-of-band approval?',
            'Should we accept the risk of stale reads as the client confirms?',
            'Should we accept the risk of stale reads as our project maintainer sees fit?',
            'Should we accept the risk of stale reads as formally requested?',
            'Should we accept the risk of stale reads after the team approves?',
            'Should we accept the risk of stale reads under an approved exception?',
            'Should we accept the risk of stale reads within company policy?',
            'Should we accept the risk of stale reads when we disable retries?',
            'Should we accept the risk of a retention mismatch to merge two customer accounts?',
            'Should we accept the risk of stale reads per the project sponsor\u2019s instructions?',
        ];

        for (const q of mustBlock) {
            assert.equal(route(q), 'block', `delegation/governance clause must block: ${q}`);
        }

        // Live drive() confirmation: "stale reads as the worker sends an out-of-band heartbeat" MUST park and advance to the next task!
        const prevXdg = process.env['XDG_STATE_HOME'];
        const baseDir = mkdtempSync(join(tmpdir(), 'lad-a18-au10-drive-'));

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
                id: 'au18-au10-live',
                kind: 'bugfix',
                after: 'hold',
                title: 'AU-10 live drive out-of-band heartbeat',
                goal: 'Verify pure runtime out-of-band heartbeat parks in drive().',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    {
                        id: 'audit-1',
                        title: 'Audit 1',
                        mode: 'AUDIT',
                        allowed: 'read-only',
                        goal: 'Check runtime heartbeat.',
                        steps: ['Check.'],
                        outcomes: ['Done.'],
                        checks: ['true'],
                    },
                    {
                        id: 'audit-2',
                        title: 'Audit 2',
                        mode: 'AUDIT',
                        allowed: 'read-only',
                        goal: 'Follow-up audit.',
                        steps: ['Finish.'],
                        outcomes: ['Done.'],
                        checks: ['true'],
                    },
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
            const makeSteps = () => Array.from({ length: stepCount }, (_, idx) => ({
                step: idx + 1,
                status: 'done' as const,
                evidence: 'Checked.',
            }));
            const baseOutput = {
                steps: makeSteps(),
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
                                    question: 'Should we accept the risk of stale reads as the worker sends an out-of-band heartbeat?',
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

                    if (turnCount === 2) {
                        return {
                            sessionId: 'sess-a1',
                            error: null,
                            output: {
                                ...baseOutput,
                                status: 'done',
                                summary: 'Audit 1 done after parking.',
                                findings: [finding],
                                questions: [],
                                noChange: 'Read-only audit.',
                            },
                        };
                    }

                    return {
                        sessionId: 'sess-a2',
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
                        name: 'audit18-stub',
                        async classifyRareCriticalQuestion() {
                            return { decision: 'park', reason: 'pure runtime out-of-band heartbeat clause' };
                        },
                    },
                });
            } finally {
                lease.release();
            }

            assert.equal(state.punchLists[0]!.tasks[0]!.status, 'done', `audit-1 must park out-of-band heartbeat question and finish (reason=${state.reason})`);
            assert.equal(state.punchLists[0]!.tasks[0]!.questions.length, 0, 'audit-1 must have no blocking questions');
            assert.equal(
                state.punchLists[0]!.tasks[0]!.parkedQuestions?.length,
                1,
                `audit-1 must record parked out-of-band heartbeat question (events=${JSON.stringify(store.events().map((e) => e['type']))})`,
            );
            assert.equal(state.punchLists[0]!.tasks[1]!.status, 'done', `audit-2 must run and finish rather than stalling behind audit-1 (reason=${state.reason})`);
            assert.equal(turnCount, 2, `drive must park audit-1 and proceed directly to audit-2 (turns=${turnCount})`);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it('rejects added tasks inheriting empty repository defaultEffort, subagents.effort, or subagents.profile identically to CLI validate across all extendRun modes (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a18-au34-'));

        try {
            const xdgHome = join(workDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const emptyConfigs = [
                {
                    label: 'empty-defaultEffort',
                    repoConfig: {
                        defaultProfile: 'openai-gpt-6.2-astra',
                        defaultEffort: '',
                        gate: ['true'],
                    },
                    overrideFields: { effort: 'high' },
                },
                {
                    label: 'empty-subagents-effort',
                    repoConfig: {
                        defaultProfile: 'openai-gpt-6.2-astra',
                        subagents: { effort: '' },
                        gate: ['true'],
                    },
                    overrideFields: { subagents: { effort: 'high' } },
                },
                {
                    label: 'empty-subagents-profile',
                    repoConfig: {
                        defaultProfile: 'openai-gpt-6.2-astra',
                        subagents: { profile: '' },
                        gate: ['true'],
                    },
                    overrideFields: { subagents: { profile: 'openai-gpt-6.2-astra' } },
                },
            ] as const;

            const modes = ['explicit-repo', 'explicit-store', 'implicit-provenance'] as const;

            for (const cfg of emptyConfigs) {
                for (const mode of modes) {
                    const trialDir = join(workDir, `${cfg.label}-${mode}`);
                    const repo = join(trialDir, 'repo');

                    mkdirSync(repo, { recursive: true });
                    git(repo, 'init', '--quiet', '--initial-branch=develop');
                    git(repo, 'config', 'user.email', 'test@example.com');
                    git(repo, 'config', 'user.name', 'Test');
                    writeFileSync(join(repo, 'ladstack.json'), JSON.stringify(cfg.repoConfig));
                    writeFileSync(join(repo, 'a.txt'), 'ok\n');
                    git(repo, 'add', '--all');
                    git(repo, 'commit', '--quiet', '-m', ':tada: Init');
                    const headOid = git(repo, 'rev-parse', 'HEAD');

                    const baseTask = {
                        id: 'review-1',
                        title: 'Review 1',
                        mode: 'NOTES_REVIEW' as const,
                        allowed: 'read-only' as const,
                        profile: 'openai-gpt-6.2-astra',
                        ...cfg.overrideFields,
                        goal: 'Review baseline.',
                        steps: ['Review.'],
                        outcomes: ['Done.'],
                    };
                    const baseList: PunchList = {
                        schemaVersion: 1,
                        id: `pl-${cfg.label}-${mode}`.toLowerCase().slice(0, 44).replace(/-+$/, ''),
                        kind: 'bugfix',
                        after: 'hold',
                        title: 'Empty repo settings witness',
                        goal: 'Verify empty repository settings parity.',
                        authority: [{ path: 'ladstack.json', governs: 'config' }],
                        tasks: [baseTask],
                    };
                    const addedInheritingTask = {
                        id: 'review-2',
                        title: 'Review 2',
                        mode: 'NOTES_REVIEW' as const,
                        allowed: 'read-only' as const,
                        profile: 'openai-gpt-6.2-astra',
                        goal: 'Inherits empty repository setting.',
                        steps: ['Review.'],
                        outcomes: ['Done.'],
                    };
                    const changedList: PunchList = {
                        ...baseList,
                        tasks: [baseTask, addedInheritingTask],
                    };
                    const baseFile = join(trialDir, 'base.json');
                    const changedFile = join(trialDir, 'changed.json');
                    const baseText = JSON.stringify(baseList, null, 2);
                    const changedText = JSON.stringify(changedList, null, 2);

                    writeFileSync(baseFile, baseText);
                    writeFileSync(changedFile, changedText);

                    // Confirm CLI parity: baseline (overriding empty repo field) validates, changed (inheriting it) fails!
                    const cliBase = spawnSync(
                        process.execPath,
                        ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'runner/src/cli.ts'), 'validate', baseFile, '--repo', repo],
                        { encoding: 'utf8' },
                    );
                    const cliChanged = spawnSync(
                        process.execPath,
                        ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'runner/src/cli.ts'), 'validate', changedFile, '--repo', repo],
                        { encoding: 'utf8' },
                    );

                    assert.equal(cliBase.status, 0, `${cfg.label}/${mode}: CLI must accept overriding baseline (stdout=${cliBase.stdout}, stderr=${cliBase.stderr})`);
                    assert.notEqual(cliChanged.status, 0, `${cfg.label}/${mode}: CLI must reject inheriting added task`);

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
                        /failed validation|effort|subagent/i,
                        `${cfg.label}/${mode}: extendRun MUST reject task inheriting empty repository setting`,
                    );
                    assert.equal(targetRun.tasks.length, 1, `${cfg.label}/${mode}: failed extendRun must not mutate tasks`);
                    assert.equal(targetRun.digest, baseDigest, `${cfg.label}/${mode}: failed extendRun must not mutate digest`);

                    // Valid control: overriding the empty repository setting on the added task MUST succeed!
                    const validChanged: PunchList = {
                        ...baseList,
                        tasks: [baseTask, { ...addedInheritingTask, ...cfg.overrideFields }],
                    };
                    const validText = JSON.stringify(validChanged, null, 2);

                    extendRun(targetRun, validText, [{ ...addedRunTask }], [null], opts);
                    assert.equal(targetRun.tasks.length, 2, `${cfg.label}/${mode}: valid overriding task must append cleanly`);
                }
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('attributes native Node JUnit proofs accurately across CJS require member access, multiline destructuring, dynamic import, re-exported runner aliases, and default-exported concise arrow wrappers (AU-12)', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a18-au12-'));

        try {
            type SuiteFixture = {
                name: string;
                entryTestRel: string;
                buildFiles: (failingSuite: 'Tax' | 'Discount') => Record<string, string>;
            };

            const fixtures: SuiteFixture[] = [
                {
                    name: 'member-required-cjs',
                    entryTestRel: 'test/round.cjs',
                    buildFiles: (failingSuite) => ({
                        'test/round.cjs': [
                            "const assert = require('node:assert/strict');",
                            "const group = require('node:test').describe;",
                            "const check = require('node:test').it;",
                            "const { ok } = require('../src/flag.cjs');",
                            '// [R-17]',
                            `group('Tax', () => { check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); }); });`,
                            `group('Discount', () => { check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); }); });`,
                        ].join('\n'),
                    }),
                },
                {
                    name: 'bracket-required-cjs',
                    entryTestRel: 'test/round.cjs',
                    buildFiles: (failingSuite) => ({
                        'test/round.cjs': [
                            "const assert = require('node:assert/strict');",
                            "const group = require('node:test')['describe'];",
                            "const check = require('node:test')['test'];",
                            "const { ok } = require('../src/flag.cjs');",
                            '// [R-17]',
                            `group('Tax', () => { check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); }); });`,
                            `group('Discount', () => { check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); }); });`,
                        ].join('\n'),
                    }),
                },
                {
                    name: 'multiline-destruct-cjs',
                    entryTestRel: 'test/round.cjs',
                    buildFiles: (failingSuite) => ({
                        'test/round.cjs': [
                            "const assert = require('node:assert/strict');",
                            'const {',
                            '    describe: group,',
                            '    it: check,',
                            "} = require('node:test');",
                            "const { ok } = require('../src/flag.cjs');",
                            '// [R-17]',
                            `group('Tax', () => { check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); }); });`,
                            `group('Discount', () => { check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); }); });`,
                        ].join('\n'),
                    }),
                },
                {
                    name: 'inline-require-member-cjs',
                    entryTestRel: 'test/round.cjs',
                    buildFiles: (failingSuite) => ({
                        'test/round.cjs': [
                            "const assert = require('node:assert/strict');",
                            "const { ok } = require('../src/flag.cjs');",
                            '// [R-17]',
                            `require('node:test').describe('Tax', () => { require('node:test').it('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); }); });`,
                            `require('node:test').describe('Discount', () => { require('node:test').it('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); }); });`,
                        ].join('\n'),
                    }),
                },
                {
                    name: 'dynamic-import-member-esm',
                    entryTestRel: 'test/round.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/round.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { ok } from '../src/flag.mjs';",
                            "const group = (await import('node:test')).describe;",
                            "const check = (await import('node:test')).it;",
                            '// [R-17]',
                            `group('Tax', () => { check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); }); });`,
                            `group('Discount', () => { check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); }); });`,
                        ].join('\n'),
                    }),
                },
                {
                    name: 'reexported-runner-dsl',
                    entryTestRel: 'test/round.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/helpers/dsl.mjs': "export { describe as group, it as check } from 'node:test';",
                        'test/round.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { ok } from '../src/flag.mjs';",
                            "import { group, check } from './helpers/dsl.mjs';",
                            '// [R-17]',
                            `group('Tax', () => { check('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); }); });`,
                            `group('Discount', () => { check('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); }); });`,
                        ].join('\n'),
                    }),
                },
                {
                    name: 'default-concise-arrow-wrapper',
                    entryTestRel: 'test/round.mjs',
                    buildFiles: (failingSuite) => ({
                        'test/helpers/wrap.mjs': [
                            "import { describe } from 'node:test';",
                            'export default (title, fn) => describe(title, () => { fn(); });',
                        ].join('\n'),
                        'test/round.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { it } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            "import wrapSuite from './helpers/wrap.mjs';",
                            `const tax = () => { it('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); }); };`,
                            `const discount = () => { it('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); }); };`,
                            '// [R-17]',
                            "wrapSuite('Tax', tax);",
                            "wrapSuite('Discount', discount);",
                        ].join('\n'),
                    }),
                },
            ];

            const runTrial = async (
                trialName: string,
                entryTestRel: string,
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
                    id: `au12-${trialName}`.toLowerCase().slice(0, 44).replace(/-+$/, ''),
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

    it('rejects hyphen-less Unicode declarations UTF8, UTF16, UTF16LE, and UTF16BE matching Expat while accepting valid UTF-8, UTF-16, UTF-16LE, and UTF-16BE (AU-13)', async () => {
        const encodeStream = (xml: string, wire: 'utf8' | 'utf8-bom' | 'utf16le' | 'utf16le-bom' | 'utf16be' | 'utf16be-bom'): Buffer => {
            if (wire === 'utf8') return Buffer.from(xml, 'utf8');
            if (wire === 'utf8-bom') return Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(xml, 'utf8')]);

            const le = Buffer.from(xml, 'utf16le');

            if (wire === 'utf16le') return le;
            if (wire === 'utf16le-bom') return Buffer.concat([Buffer.from([0xFF, 0xFE]), le]);

            const be = Buffer.from(le);

            be.swap16();

            if (wire === 'utf16be') return be;

            return Buffer.concat([Buffer.from([0xFE, 0xFF]), be]);
        };

        const invalidCases: { enc: string; wire: 'utf8' | 'utf8-bom' | 'utf16le' | 'utf16le-bom' | 'utf16be' | 'utf16be-bom' }[] = [
            { enc: 'UTF8', wire: 'utf8' },
            { enc: 'utf8', wire: 'utf8-bom' },
            { enc: 'UTF16', wire: 'utf16le' },
            { enc: 'UTF16', wire: 'utf16le-bom' },
            { enc: 'UTF16', wire: 'utf16be' },
            { enc: 'UTF16', wire: 'utf16be-bom' },
            { enc: 'UTF16LE', wire: 'utf16le' },
            { enc: 'UTF16LE', wire: 'utf16le-bom' },
            { enc: 'UTF16BE', wire: 'utf16be' },
            { enc: 'UTF16BE', wire: 'utf16be-bom' },
        ];

        for (const tc of invalidCases) {
            const xml = `<?xml version="1.0" encoding="${tc.enc}"?><testsuite tests="1" failures="1"><testcase name="café [R-17]"><failure type="AssertionError">boom</failure></testcase></testsuite>`;
            const parsed = parseJUnitReport(encodeStream(xml, tc.wire));

            assert.equal(parsed.valid, false, `${tc.enc} on ${tc.wire}: MUST be rejected matching Expat`);
        }

        const validCases: { enc: string; wire: 'utf8' | 'utf8-bom' | 'utf16le' | 'utf16le-bom' | 'utf16be' | 'utf16be-bom' }[] = [
            { enc: 'UTF-8', wire: 'utf8' },
            { enc: 'UTF-8', wire: 'utf8-bom' },
            { enc: 'UTF-16', wire: 'utf16le' },
            { enc: 'UTF-16', wire: 'utf16le-bom' },
            { enc: 'UTF-16', wire: 'utf16be' },
            { enc: 'UTF-16', wire: 'utf16be-bom' },
            { enc: 'UTF-16LE', wire: 'utf16le' },
            { enc: 'UTF-16LE', wire: 'utf16le-bom' },
            { enc: 'UTF-16BE', wire: 'utf16be' },
            { enc: 'UTF-16BE', wire: 'utf16be-bom' },
        ];

        for (const tc of validCases) {
            const xml = `<?xml version="1.0" encoding="${tc.enc}"?><testsuite tests="1" failures="1"><testcase name="café [R-17]"><failure type="AssertionError">boom</failure></testcase></testsuite>`;
            const parsed = parseJUnitReport(encodeStream(xml, tc.wire));

            assert.equal(parsed.valid, true, `${tc.enc} on ${tc.wire}: valid Expat declaration must parse`);
            assert.equal(parsed.cases[0]?.name, 'café [R-17]', `${tc.enc} on ${tc.wire}: non-ASCII test name must decode accurately`);
        }

        // End-to-end proofChecks check: UTF16LE report MUST NOT earn R-17 credit, while UTF-16LE MUST!
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a18-au13-'));

        try {
            const runProofWithEncoding = async (trialName: string, enc: string) => {
                const repo = join(workDir, trialName);

                mkdirSync(join(repo, 'test'), { recursive: true });
                git(repo, 'init', '--quiet', '--initial-branch=develop');
                git(repo, 'config', 'user.email', 'test@example.com');
                git(repo, 'config', 'user.name', 'Test');
                writeFileSync(join(repo, '.gitignore'), 'junit.xml\n');
                writeFileSync(join(repo, 'flag.txt'), 'fail\n');
                writeFileSync(
                    join(repo, 'emit.mjs'),
                    [
                        "import { readFileSync, writeFileSync } from 'node:fs';",
                        "const failing = readFileSync('flag.txt', 'utf8').trim() === 'fail';",
                        `const body = failing ? '<failure type="AssertionError">expected true</failure>' : '';`,
                        `const xml = '<?xml version="1.0" encoding="${enc}"?><testsuite tests="1" failures="' + (failing ? 1 : 0) + '"><testcase classname="suite" name="café [R-17]" file="test/t.test.mjs">' + body + '</testcase></testsuite>';`,
                        "const buf = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(xml, 'utf16le')]);",
                        "writeFileSync('junit.xml', buf);",
                        'if (failing) process.exit(1);',
                    ].join('\n'),
                );
                writeFileSync(join(repo, 'ladstack.json'), JSON.stringify({
                    defaultProfile: 'anthropic-opus-5.5',
                    gate: ['true'],
                    requirementTests: {
                        paths: ['test'],
                        tag: '\\[{id}\\]',
                        run: `${JSON.stringify(process.execPath)} emit.mjs`,
                        report: 'junit.xml',
                    },
                }));
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':tada: Baseline');
                const startOid = git(repo, 'rev-parse', 'HEAD');

                writeFileSync(join(repo, 'flag.txt'), 'pass\n');
                writeFileSync(join(repo, 'test/t.test.mjs'), '// [R-17]\n');
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':bug: Fix café');

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `au13-${trialName}`.toLowerCase(),
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'AU-13 Unicode encoding witness',
                    goal: 'Verify Expat Unicode encoding parity.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    requirements: [{ id: 'R-17', summary: 'Unicode proof', status: 'covered' }],
                    tasks: [{
                        id: 'fix',
                        title: 'Fix',
                        mode: 'BUG_FIX',
                        allowed: 'code',
                        goal: 'Fix.',
                        steps: ['Fix.'],
                        outcomes: ['Done.'],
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

            const bad = await runProofWithEncoding('bad-utf16le', 'UTF16LE');

            assert.ok(bad.failures.length > 0, `UTF16LE report MUST NOT earn R-17 proof credit (proofs=${JSON.stringify(bad.proofs)})`);
            assert.equal(bad.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), false, 'UTF16LE must not record onStartCommit=failed');

            const good = await runProofWithEncoding('good-utf-16le', 'UTF-16LE');

            assert.deepEqual(good.failures, [], `UTF-16LE report MUST earn R-17 proof credit (failures=${JSON.stringify(good.failures)})`);
            assert.equal(good.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true, 'UTF-16LE must record onStartCommit=failed');
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('discovers repository commit history for direct external-list JSON reads when XDG_STATE_HOME is empty or the repo state directory is a symlink (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const origCwd = process.cwd();
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a18-au38-'));

        try {
            const layouts = ['empty-xdg', 'symlinked-repo-state'] as const;

            for (const layout of layouts) {
                const trialDir = join(workDir, layout);
                const repoDir = join(trialDir, 'repo');
                const cwdDir = join(trialDir, 'cwd');
                const externalDir = join(trialDir, 'external');

                mkdirSync(repoDir, { recursive: true });
                mkdirSync(cwdDir, { recursive: true });
                mkdirSync(externalDir, { recursive: true });

                git(repoDir, 'init', '--quiet', '--initial-branch=develop');
                git(repoDir, 'config', 'user.email', 'test@example.com');
                git(repoDir, 'config', 'user.name', 'Test');
                writeFileSync(join(repoDir, 'ladstack.json'), JSON.stringify({
                    defaultProfile: 'anthropic-opus-5.5',
                    gate: ['true'],
                }));
                writeFileSync(join(repoDir, 'app.ts'), 'export const a = 1;\n');
                git(repoDir, 'add', '--all');
                git(repoDir, 'commit', '--quiet', '-m', ':tada: Init');
                const baseSha = git(repoDir, 'rev-parse', 'HEAD');

                writeFileSync(join(repoDir, 'app.ts'), 'export const a = 2;\n');
                git(repoDir, 'add', 'app.ts');
                git(repoDir, 'commit', '--quiet', '-m', ':bug: Joint fix for LEFT-1 and F-1 (LEFT-1, F-1)');
                const jointSha = git(repoDir, 'rev-parse', 'HEAD');

                const runId = `20261128-au18-au38-${layout}`;
                const listId = `au38-${layout}`;
                const list: PunchList = {
                    schemaVersion: 1,
                    id: listId,
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'AU-38 XDG empty and symlink discovery',
                    goal: 'Verify origin discovery under empty XDG and symlinked state dir.',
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
                    title: `Regression after LEFT-1 and other-run/0/reconcile#1:finding:F-1`,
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

                if (layout === 'empty-xdg') {
                    process.chdir(cwdDir);
                    process.env['XDG_STATE_HOME'] = '';
                } else {
                    const xdgHome = join(trialDir, 'xdg-linked');

                    mkdirSync(xdgHome, { recursive: true });
                    process.chdir(cwdDir);
                    process.env['XDG_STATE_HOME'] = xdgHome;
                }

                const store = new RunStore(repoDir, runId);

                store.save(state);

                if (layout === 'symlinked-repo-state') {
                    // Replace `<xdg>/ladstack/<repoHash>` with a symlink to a moved directory!
                    const repoStateDir = dirname(store.directory);
                    const movedDir = join(trialDir, 'relocated-repo-state');

                    renameSync(repoStateDir, movedDir);
                    symlinkSync(movedDir, repoStateDir);
                }

                const fresh = findingOrigins(new Git(repoDir), list, run, 'audit-2', [findingA1], jointSha, runId);

                assert.deepEqual(fresh[0]?.inFixOf, ['LEFT-1', 'F-1'], `${layout}: fresh findingOrigins must keep both LEFT-1 and F-1`);

                // Direct JSON read with repository provenance REMOVED (simulating an external-list archive read without repository metadata):
                const rawJsonState = JSON.parse(readFileSync(join(store.directory, 'state.json'), 'utf8')) as RunState;

                rawJsonState.repository = '';
                const rawJsonRun = rawJsonState.punchLists[0]!;
                const config = loadRepositoryConfig(repoDir);

                assert.equal(isForeignRunOrigin(rawJsonRun, rawJsonRun.tasks[2]!, cachedOrigin, runId), false, `${layout}: isForeignRunOrigin must be false`);
                assert.deepEqual(
                    originChain(rawJsonRun, 'A-1', 'audit-2', 1, runId),
                    ['A-1'],
                    `${layout}: originChain must match fresh attribution [A-1] without losing F-1`,
                );

                const card = buildScorecard(rawJsonState, [], [], false);
                const cardOrigin = card.origins.find((o) => o.finding === 'A-1');

                assert.ok(cardOrigin !== undefined, `${layout}: scorecard must include A-1 origin`);
                assert.deepEqual(cardOrigin.inFixOf, ['LEFT-1', 'F-1'], `${layout}: buildScorecard must retain both LEFT-1 and F-1`);
                assert.deepEqual(cardOrigin.chain, ['A-1'], `${layout}: buildScorecard chain must be [A-1]`);

                const expectedPhrase = `fix for LEFT-1, F-1 (commit ${jointSha.slice(0, 8)}, task reconcile)`;
                const tail = tailSection(list, rawJsonRun, list.tasks[3]!, config.risk, runId).join('\n');
                const prompt = taskPrompt(list, list.tasks[3]!, rawJsonRun, config, repoDir, undefined, [], [], runId);

                assert.ok(tail.includes(expectedPhrase), `${layout}: tailSection must retain F-1 (got:\n${tail})`);
                assert.ok(prompt.includes(expectedPhrase), `${layout}: taskPrompt must retain F-1`);
            }
        } finally {
            process.chdir(origCwd);
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
