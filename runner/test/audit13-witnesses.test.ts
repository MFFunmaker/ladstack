import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateProofWitness, parseJUnitReport, proofChecks } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver, TurnOutcome, TurnRequest } from '../src/drivers/driver.ts';
import { extendRun } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { findingOrigins, originChain } from '../src/origins.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import { tailSection, taskPrompt } from '../src/prompt.ts';
import { publish, receiptRefFor } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard } from '../src/report.ts';
import type { TaskResult } from '../src/result.ts';
import { drive, partitionRareCriticalQuestions } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState } from '../src/state.ts';

function git(cwd: string, ...args: string[]): string {
    const res = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8' });

    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);

    return res.stdout.trim();
}

describe('Closing Audit 13 boundary witnesses', () => {
    it('mirrors live worktree-root POSIX mode and setgid bit onto isolated gateDir and binds worktreeRootMode into controls (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a13-au11-'));

        try {
            const xdgHome = join(workDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const probeDir = join(workDir, 'umask-probe');

            mkdirSync(probeDir);
            const sgidOctal = ((lstatSync(probeDir).mode & 0o777) | 0o2000).toString(8);

            for (const depRoot of ['vendor', 'node_modules'] as const) {
                for (const scenario of [
                    { label: 'setgid-root-rejects-not-g', rootMode: 0o2751, gateCmd: 'test ! -g .', expectOutcome: 'gate-failed' as const },
                    { label: 'setgid-root-accepts-g', rootMode: 0o2751, gateCmd: `test -g . && test "$(stat -c %a .)" = 2751 && test "$(stat -c %a ${depRoot})" = ${sgidOctal}`, expectOutcome: 'published' as const },
                    { label: 'plain-root-accepts-not-g', rootMode: 0o751, gateCmd: 'test ! -g . && test "$(stat -c %a .)" = 751', expectOutcome: 'published' as const },
                ] as const) {
                    const root = mkdtempSync(join(tmpdir(), `lad-a13-au11-${depRoot}-${scenario.label}-`));

                    try {
                        git(root, 'init', '--quiet', '--initial-branch=develop');
                        git(root, 'config', 'user.email', 'test@example.com');
                        git(root, 'config', 'user.name', 'Test');
                        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                            gate: [scenario.gateCmd],
                            defaultProfile: 'anthropic-opus-5.5',
                        }));
                        mkdirSync(join(root, depRoot, 'pkg'), { recursive: true });
                        writeFileSync(join(root, depRoot, 'pkg', 'old.txt'), 'old\n');
                        git(root, 'add', '--all');
                        git(root, 'commit', '--quiet', '-m', ':tada: Seed repo');
                        const baseOid = git(root, 'rev-parse', 'HEAD');

                        git(root, 'switch', '--quiet', '-c', 'bugfix/root-mode');
                        rmSync(join(root, depRoot, 'pkg', 'old.txt'));
                        writeFileSync(join(root, depRoot, 'pkg', 'new.txt'), 'new\n');
                        git(root, 'add', '--all');
                        git(root, 'commit', '--quiet', '-m', ':bug: Replace package file');
                        const topicOid = git(root, 'rev-parse', 'HEAD');

                        git(root, 'switch', '--quiet', 'develop');
                        chmodSync(root, scenario.rootMode);
                        assert.equal(statSync(root).mode & 0o7777, scenario.rootMode, 'fixture root must hold target POSIX mode');

                        const doc: PunchList = {
                            schemaVersion: 1,
                            id: 'root-mode',
                            kind: 'bugfix',
                            after: 'merge',
                            title: 'Root mode parity',
                            goal: 'Mirror worktree root POSIX mode.',
                            authority: [{ path: 'ladstack.json', governs: 'config' }],
                            tasks: [{
                                id: 'fix',
                                title: 'Fix',
                                mode: 'BUG_FIX',
                                allowed: 'code',
                                goal: 'Replace package file.',
                                steps: ['Replace.'],
                                outcomes: ['Replaced.'],
                                checks: ['true'],
                            }],
                        };
                        const docText = JSON.stringify(doc);
                        const docFile = join(workDir, `list-${depRoot}-${scenario.label}.json`);

                        writeFileSync(docFile, docText);
                        const store = RunStore.reserve(root);
                        const runState: RunState = {
                            runId: store.runId,
                            repository: root,
                            createdAt: '2026-11-27T00:00:00.000Z',
                            status: 'held',
                            reason: null,
                            revision: 1,
                            punchLists: [{
                                file: docFile,
                                digest: createHash('sha256').update(docText).digest('hex'),
                                id: 'root-mode',
                                occurrence: 0,
                                branch: 'bugfix/root-mode',
                                base: 'develop',
                                after: 'merge',
                                status: 'held',
                                tasks: [{
                                    id: 'fix',
                                    profile: 'anthropic-opus-5.5',
                                    status: 'done',
                                    sessionId: 's1',
                                    startCommit: baseOid,
                                    endCommit: topicOid,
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

                        store.save(runState);
                        const lease = requireRepositoryLease(root);

                        try {
                            const repoGit = new Git(root);
                            const result = await publish(
                                lease,
                                {
                                    root,
                                    config: loadRepositoryConfig(root),
                                    store,
                                    git: repoGit,
                                    print: () => undefined,
                                    interrupted: false,
                                    lease,
                                },
                                {
                                    state: runState,
                                    run: runState.punchLists[0]!,
                                    occurrence: 0,
                                    punchList: doc,
                                    by: 'runner',
                                    deleteTopic: false,
                                    skipRest: false,
                                    unresolvedCritical: [],
                                },
                            );

                            assert.equal(
                                result.outcome,
                                scenario.expectOutcome,
                                `${depRoot}/${scenario.label}: expected ${scenario.expectOutcome}, got ${result.outcome} (${result.message ?? 'no message'})`,
                            );

                            if (scenario.expectOutcome === 'published') {
                                assert.ok(result.publication?.C !== null && result.publication?.C !== undefined);
                                assert.equal(repoGit.resolveExactRef(receiptRefFor(result.publication.id)), result.publication.C);
                                const liveGate = spawnSync('sh', ['-c', scenario.gateCmd], { cwd: root, encoding: 'utf8' });

                                assert.equal(liveGate.status, 0, `${depRoot}/${scenario.label}: live installed checkout gate failed: ${liveGate.stderr}`);
                            } else {
                                assert.equal(git(root, 'rev-parse', 'develop'), baseOid, `${depRoot}/${scenario.label}: failed gate must not move develop`);
                            }
                        } finally {
                            lease.release();
                        }
                    } finally {
                        try { chmodSync(root, 0o755); } catch { /* ignore */ }
                        rmSync(root, { recursive: true, force: true });
                    }
                }
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('blocks shareholder/delegation riders while parking kernel panic, mutex release, and retention policy mismatch clauses in both direct routing and live drive (AU-10)', async () => {
        const run: PunchListRun = {
            occurrence: 0,
            file: '/tmp/list.json',
            digest: 'abc',
            id: 'routing-a13',
            branch: 'bugfix/routing-a13',
            base: 'develop',
            after: 'merge',
            status: 'running',
            tasks: [],
        };
        const currentResult: TaskResult = {
            status: 'needs_input',
            summary: 'Found F-2.',
            steps: [],
            guidanceUsed: [],
            findings: [{
                id: 'F-2',
                title: 'Rare critical F-2',
                location: 'sample:1',
                severity: 'critical',
                likelihood: 'rare',
                confidence: 'confirmed',
                lens: 'EXECUTION_PATH',
                fixed: false,
            }],
            questions: [],
            notes: [],
            dependenciesAdded: [],
            commitMessage: null,
            noChange: null,
        };
        const route = (ask: string): 'park' | 'block' => {
            const split = partitionRareCriticalQuestions(
                [{
                    question: ask,
                    options: ['Yes', 'No'],
                    recommendation: 'Yes',
                    findingRefs: ['run-1/0/first#1:finding:F-2'],
                }],
                run,
                currentResult,
                'first',
                { runId: 'run-1', occurrence: 0, attempt: 1 },
            );

            assert.equal(split.parked.length + split.blocking.length, 1, `exactly one bucket for: ${ask}`);

            return split.parked.length === 1 ? 'park' : 'block';
        };

        const cases: [string, 'park' | 'block'][] = [
            // Governance, shareholder, delegation, and authority riders MUST block immediately:
            ['duplicate notifications at the behest of the shareholders', 'block'],
            ['duplicate notifications at the request of investors', 'block'],
            ['duplicate notifications by order of the regulator', 'block'],
            ['duplicate notifications on behalf of the board', 'block'],
            ['duplicate notifications with the blessing of management', 'block'],
            ['duplicate notifications after a company policy update', 'block'],
            ['duplicate notifications under an approved exception', 'block'],
            ['duplicate notifications before the release', 'block'],
            // Unstructured free-form prose fails closed offline without a Layer-2 classifier:
            ['duplicate notifications during a kernel panic', 'block'],
            ['duplicate notifications when a thread releases its mutex', 'block'],
            ['duplicate notifications after a retention policy mismatch', 'block'],
            ['a retention policy mismatch', 'block'],
            ['duplicate notifications during an OOM kill', 'block'],
            ['duplicate notifications after a checksum mismatch', 'block'],
            ['duplicate notifications after a lock release', 'block'],
        ];

        for (const [desc, expected] of cases) {
            const ask = `For F-2, should we accept the risk of ${desc}?`;

            assert.equal(route(ask), expected, `direct routing mismatch for "${desc}"`);
        }
        assert.equal(route('For F-2, should we accept or fix it?'), 'park');

        // Live `drive()` parity for all four decisive Audit 13 clauses:
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a13-au10-'));

        try {
            const xdg = join(workDir, 'xdg');

            mkdirSync(xdg, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdg;

            for (const [label, desc, expectTaskTwoDone] of [
                ['shareholders-blocks', 'duplicate notifications at the behest of the shareholders', false],
                ['kernel-panic-parks', 'duplicate notifications during a kernel panic', true],
                ['thread-mutex-parks', 'duplicate notifications when a thread releases its mutex', true],
                ['retention-policy-parks', 'duplicate notifications after a retention policy mismatch', true],
            ] as const) {
                const root = mkdtempSync(join(tmpdir(), `lad-a13-au10-${label}-`));

                try {
                    git(root, 'init', '--quiet', '--initial-branch=develop');
                    git(root, 'config', 'user.email', 'test@example.com');
                    git(root, 'config', 'user.name', 'Test');
                    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
                    writeFileSync(join(root, 'sample.txt'), 'v1\n');
                    git(root, 'add', '--all');
                    git(root, 'commit', '--quiet', '-m', ':tada: Base');

                    const doc: PunchList = {
                        schemaVersion: 1,
                        id: 'routing',
                        kind: 'chore',
                        after: 'hold',
                        title: 'Routing check',
                        goal: 'Route rare critical questions accurately.',
                        authority: [{ path: 'ladstack.json', governs: 'config' }],
                        tasks: [
                            { id: 'first', title: 'First', mode: 'AUDIT', allowed: 'read-only', goal: 'Audit first.', steps: ['Audit.'], outcomes: ['Done.'] },
                            { id: 'second', title: 'Second', mode: 'AUDIT', allowed: 'read-only', goal: 'Audit second.', steps: ['Audit.'], outcomes: ['Done.'] },
                        ],
                    };
                    const docText = JSON.stringify(doc);
                    const listFile = join(workDir, `list-${label}.json`);

                    writeFileSync(listFile, docText);
                    const store = RunStore.reserve(root);
                    const state: RunState = {
                        runId: store.runId,
                        repository: root,
                        createdAt: '2026-11-27T00:00:00.000Z',
                        status: 'running',
                        reason: null,
                        revision: 1,
                        punchLists: [{
                            file: listFile,
                            digest: createHash('sha256').update(docText).digest('hex'),
                            id: 'routing',
                            occurrence: 0,
                            branch: 'develop',
                            base: 'develop',
                            after: 'hold',
                            status: 'running',
                            tasks: [
                                {
                                    id: 'first', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null,
                                    startCommit: null, endCommit: null, rounds: 0, turns: 0, attempt: 0, result: null,
                                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                                    approvedPackages: [], pendingApproval: [], reverify: false,
                                },
                                {
                                    id: 'second', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null,
                                    startCommit: null, endCommit: null, rounds: 0, turns: 0, attempt: 0, result: null,
                                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                                    approvedPackages: [], pendingApproval: [], reverify: false,
                                },
                            ],
                        }],
                    };

                    store.save(state);
                    let turnCount = 0;
                    const auditSteps = Array.from({ length: playbookStepCount('AUDIT') }, (_, i) => ({
                        step: i + 1,
                        status: 'done' as const,
                        evidence: 'Done.',
                    }));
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
                    const driver: Driver = {
                        canEnforceReadOnly: true,
                        turn: async (_request: TurnRequest): Promise<TurnOutcome> => {
                            turnCount += 1;
                            if (turnCount === 1) {
                                return {
                                    sessionId: 's1',
                                    error: null,
                                    output: {
                                        ...baseOutput,
                                        status: 'needs_input',
                                        summary: 'Found rare critical F-2.',
                                        findings: [{
                                            id: 'F-2',
                                            title: 'Rare critical F-2',
                                            location: 'sample.txt:1',
                                            severity: 'critical',
                                            likelihood: 'rare',
                                            confidence: 'confirmed',
                                            lens: 'EXECUTION_PATH',
                                            conditions: 'Rare boundary condition.',
                                            affects: 'Duplicate notifications.',
                                            trigger: 'Edge condition fires.',
                                            fixed: false,
                                            proofTest: null,
                                        }],
                                        questions: [{
                                            question: `For F-2, should we accept the risk of ${desc}?`,
                                            options: ['Yes', 'No'],
                                            recommendation: 'Yes',
                                            recommended: 0,
                                            findingRefs: [`${store.runId}/0/first#1:finding:F-2`],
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
                                    summary: 'Done.',
                                    findings: [],
                                    questions: [],
                                    noChange: 'Read-only.',
                                },
                            };
                        },
                    };

                    const finalState = await drive(state, {
                        root,
                        config: loadRepositoryConfig(root),
                        store,
                        git: new Git(root),
                        print: () => undefined,
                        interrupted: false,
                        drivers: { claude: driver },
                        questionClassifier: {
                            name: 'audit13-stub',
                            async classifyRareCriticalQuestion() {
                                return { decision: expectTaskTwoDone ? 'park' : 'block', reason: label };
                            },
                        },
                    });

                    const taskTwoStatus = finalState.punchLists[0]!.tasks[1]!.status;

                    if (expectTaskTwoDone) {
                        assert.equal(taskTwoStatus, 'done', `${label}: runtime trigger must park and allow task two to finish (got state=${finalState.status}, task2=${taskTwoStatus})`);
                    } else {
                        assert.equal(taskTwoStatus, 'pending', `${label}: governance/shareholder rider must block and leave task two pending (got state=${finalState.status}, task2=${taskTwoStatus})`);
                        assert.equal(finalState.status, 'needs_input', `${label}: blocking question must pause run with needs_input`);
                    }
                } finally {
                    rmSync(root, { recursive: true, force: true });
                }
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('never infers sibling repository A from run.file ancestry when extending a run belonging to sibling B across alternate XDG and custom stores (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const prevAuthor = process.env['GIT_AUTHOR_DATE'];
        const prevCommitter = process.env['GIT_COMMITTER_DATE'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a13-au34-'));

        try {
            process.env['GIT_AUTHOR_DATE'] = '2026-11-27T00:00:00Z';
            process.env['GIT_COMMITTER_DATE'] = '2026-11-27T00:00:00Z';

            const rootA = join(workDir, 'A');
            const rootB = join(workDir, 'B');
            const stateA = join(workDir, 'state-a');
            const stateB = join(workDir, 'state-b');
            const customBaseB = join(workDir, 'custom-store-b');

            mkdirSync(rootA, { recursive: true });
            mkdirSync(stateA, { recursive: true });
            mkdirSync(stateB, { recursive: true });
            mkdirSync(customBaseB, { recursive: true });

            git(rootA, 'init', '--quiet', '--initial-branch=develop');
            git(rootA, 'config', 'user.email', 'test@example.com');
            git(rootA, 'config', 'user.name', 'Test');
            writeFileSync(join(rootA, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
            writeFileSync(join(rootA, 'tracked.txt'), 'v1\n');
            git(rootA, 'add', '--all');
            git(rootA, 'commit', '--quiet', '-m', ':tada: Base');
            const baseOid = git(rootA, 'rev-parse', 'HEAD');

            git(rootA, 'switch', '--quiet', '-c', 'bugfix/sibling-file');
            writeFileSync(join(rootA, 'tracked.txt'), 'v2\n');
            git(rootA, 'add', 'tracked.txt');
            git(rootA, 'commit', '--quiet', '-m', ':bug: Shared commit');
            const topicOid = git(rootA, 'rev-parse', 'HEAD');
            git(rootA, 'switch', '--quiet', 'develop');

            git(workDir, 'clone', '--quiet', rootA, rootB);
            git(rootB, 'fetch', '--quiet', 'origin', 'bugfix/sibling-file:bugfix/sibling-file');

            // Create files ONLY in sibling A (absent in sibling B):
            mkdirSync(join(rootA, 'docs'), { recursive: true });
            writeFileSync(join(rootA, 'only-in-a-added.md'), 'A only\n');
            writeFileSync(join(rootA, 'only-in-a-existing.md'), 'A only\n');
            writeFileSync(join(rootA, 'only-in-a-authority.md'), 'A only\n');
            writeFileSync(join(rootA, 'only-in-a-dep.json'), '{}\n');
            writeFileSync(join(rootA, 'only-in-a-list-rf.md'), 'A only\n');

            const mkTaskRun = (id: string, startCommit: string | null, endCommit: string | null, pending = false): PunchListRun['tasks'][number] => ({
                id,
                profile: 'anthropic-opus-5.5',
                status: pending ? 'pending' : 'done',
                sessionId: pending ? null : 's1',
                startCommit,
                endCommit,
                rounds: 0,
                turns: pending ? 0 : 1,
                attempt: pending ? 0 : 1,
                result: pending ? null : {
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
            });

            type Surface = 'added-readFirst' | 'existing-readFirst' | 'authority' | 'dependsOn' | 'list-readFirst';
            const surfaces: Surface[] = ['added-readFirst', 'existing-readFirst', 'authority', 'dependsOn', 'list-readFirst'];

            for (const surface of surfaces) {
                const baseList: PunchList = {
                    schemaVersion: 1,
                    id: `sib-${surface.toLowerCase()}`,
                    kind: 'bugfix',
                    after: 'hold',
                    title: `Sibling ${surface}`,
                    goal: 'Never borrow sibling A files when list sits under A.',
                    authority: surface === 'authority'
                        ? [{ path: 'ladstack.json', governs: 'config' }, { path: 'only-in-a-authority.md', governs: 'spec' }]
                        : [{ path: 'ladstack.json', governs: 'config' }],
                    ...(surface === 'dependsOn' ? { dependsOn: [{ punchList: 'only-in-a-dep.json' }] } : {}),
                    ...(surface === 'list-readFirst' ? { readFirst: [{ path: 'only-in-a-list-rf.md', role: 'reference' as const }] } : {}),
                    tasks: [{
                        id: 'build',
                        title: 'Build',
                        mode: 'NOTES_REVIEW',
                        allowed: 'read-only',
                        goal: 'Build.',
                        steps: ['Build.'],
                        outcomes: ['Done.'],
                        ...(surface === 'existing-readFirst' ? { readFirst: [{ path: 'only-in-a-existing.md', role: 'reference' as const }] } : {}),
                    }],
                };
                const baseText = JSON.stringify(baseList);
                const baseDigest = createHash('sha256').update(baseText).digest('hex');
                // Place the shared punch-list file physically INSIDE sibling A!
                const listUnderA = join(rootA, 'docs', `${surface}.json`);

                writeFileSync(listUnderA, baseText);
                const extendedText = JSON.stringify({
                    ...baseList,
                    tasks: [
                        ...baseList.tasks,
                        {
                            id: 'next',
                            title: 'Next',
                            mode: 'NOTES_REVIEW',
                            allowed: 'read-only',
                            goal: 'Next.',
                            steps: ['Next.'],
                            outcomes: ['Done.'],
                            ...(surface === 'added-readFirst' ? { readFirst: [{ path: 'only-in-a-added.md', role: 'reference' as const }] } : {}),
                        },
                    ],
                });

                for (const storeKind of ['alt-xdg', 'custom-store'] as const) {
                    for (const withCommits of [true, false] as const) {
                        const mkBuild = () => (withCommits ? mkTaskRun('build', baseOid, topicOid, false) : mkTaskRun('build', null, null, true));

                        // Save A's run in stateA so A is visible in XDG_STATE_HOME.
                        process.env['XDG_STATE_HOME'] = stateA;
                        const storeA = RunStore.reserve(rootA);

                        storeA.save({
                            runId: storeA.runId,
                            repository: rootA,
                            createdAt: '2026-11-27T00:00:00.000Z',
                            status: 'held',
                            reason: null,
                            revision: 1,
                            punchLists: [{
                                file: listUnderA,
                                digest: baseDigest,
                                id: baseList.id,
                                occurrence: 0,
                                branch: 'bugfix/sibling-file',
                                base: 'develop',
                                after: 'hold',
                                status: 'held',
                                tasks: [mkBuild()],
                            }],
                        });

                        // Save B's run in either alternate XDG state home or custom store directory.
                        let storeB: RunStore;

                        if (storeKind === 'alt-xdg') {
                            process.env['XDG_STATE_HOME'] = stateB;
                            storeB = RunStore.reserve(rootB);
                        } else {
                            storeB = new RunStore(rootB, `custom-${surface}-${withCommits}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`, customBaseB);
                        }

                        storeB.save({
                            runId: storeB.runId,
                            repository: rootB,
                            createdAt: '2026-11-27T00:00:01.000Z',
                            status: 'held',
                            reason: null,
                            revision: 1,
                            punchLists: [{
                                file: listUnderA,
                                digest: baseDigest,
                                id: baseList.id,
                                occurrence: 0,
                                branch: 'bugfix/sibling-file',
                                base: 'develop',
                                after: 'hold',
                                status: 'held',
                                tasks: [mkBuild()],
                            }],
                        });

                        // Switch active XDG_STATE_HOME to A's state home and test all three B shapes!
                        process.env['XDG_STATE_HOME'] = stateA;

                        const loadedB = storeB.load().punchLists[0]!;
                        const copyIdB: PunchListRun = { ...structuredClone(storeB.load().punchLists[0]!), runId: storeB.runId };
                        const copyNoIdB = structuredClone(storeB.load().punchLists[0]!);

                        delete copyNoIdB.runId;

                        for (const [shapeLabel, candidateRun] of [
                            ['loaded', loadedB],
                            ['copy-id', copyIdB],
                            ['copy-no-id', copyNoIdB],
                        ] as const) {
                            assert.throws(
                                () => extendRun(candidateRun, extendedText, [mkTaskRun('next', null, null, true)], [], {}),
                                /does not exist|repositoryRoot|storeDirectory/i,
                                `${surface}/${storeKind}/commits=${withCommits}/${shapeLabel}: implicit extendRun on B must NEVER accept A-only path via run.file under A`,
                            );
                            assert.equal(candidateRun.digest, baseDigest, `${surface}/${storeKind}/${shapeLabel}: digest must stay unchanged`);
                            assert.deepEqual(candidateRun.tasks.map((t) => t.id), ['build'], `${surface}/${storeKind}/${shapeLabel}: tasks must stay unchanged`);
                        }

                        // Control: explicit repositoryRoot B rejects; explicit repositoryRoot A accepts.
                        const explicitB = storeB.load().punchLists[0]!;
                        assert.throws(
                            () => extendRun(explicitB, extendedText, [mkTaskRun('next', null, null, true)], [], { repositoryRoot: rootB }),
                            /does not exist/i,
                        );
                        const explicitA = storeA.load().punchLists[0]!;
                        assert.doesNotThrow(
                            () => extendRun(explicitA, extendedText, [mkTaskRun('next', null, null, true)], [], { repositoryRoot: rootA }),
                        );
                    }
                }
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            if (prevAuthor === undefined) delete process.env['GIT_AUTHOR_DATE'];
            else process.env['GIT_AUTHOR_DATE'] = prevAuthor;
            if (prevCommitter === undefined) delete process.env['GIT_COMMITTER_DATE'];
            else process.env['GIT_COMMITTER_DATE'] = prevCommitter;
        }
    });

    it('resolves enclosing describe and nested test scopes across options objects such as { concurrency: false } without crediting untagged sibling failures (AU-12)', async () => {
        const scenarios: { label: string; code: string }[] = [
            {
                label: 'inline-options-describe',
                code: [
                    "import { describe, it } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    '// [R-17]',
                    "describe('Tax', { concurrency: false }, () => {",
                    "    it('rounds', () => assert.equal(v[0], 0));",
                    "    it('caps', () => assert.equal(v[0], 0));",
                    '});',
                    "describe('Discount', { concurrency: false }, () => {",
                    "    it('rounds', () => assert.equal(v[1], 0));",
                    "    it('caps', () => assert.equal(v[1], 0));",
                    '});',
                ].join('\n'),
            },
            {
                label: 'multiline-options-describe',
                code: [
                    "import { describe, it } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    '// [R-17]',
                    'describe(',
                    "    'Tax',",
                    '    {',
                    '        concurrency: false,',
                    '        timeout: 5000,',
                    '    },',
                    '    async () => {',
                    "        it('rounds', { timeout: 2000 }, () => assert.equal(v[0], 0));",
                    "        it('caps', { timeout: 2000 }, () => assert.equal(v[0], 0));",
                    '    },',
                    ');',
                    'describe(',
                    "    'Discount',",
                    '    {',
                    '        concurrency: false,',
                    '        timeout: 5000,',
                    '    },',
                    '    async () => {',
                    "        it('rounds', { timeout: 2000 }, () => assert.equal(v[1], 0));",
                    "        it('caps', { timeout: 2000 }, () => assert.equal(v[1], 0));",
                    '    },',
                    ');',
                ].join('\n'),
            },
            {
                label: 'nested-test-options-suite',
                code: [
                    "import test from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    '// [R-17]',
                    "test('Tax', { concurrency: false }, async (t) => {",
                    "    await t.test('rounds', () => assert.equal(v[0], 0));",
                    "    await t.test('caps', () => assert.equal(v[0], 0));",
                    '});',
                    "test('Discount', { concurrency: false }, async (t) => {",
                    "    await t.test('rounds', () => assert.equal(v[1], 0));",
                    "    await t.test('caps', () => assert.equal(v[1], 0));",
                    '});',
                ].join('\n'),
            },
        ];

        const runTrial = async (label: string, code: string, baselineVector: [number, number]) => {
            const root = mkdtempSync(join(tmpdir(), `lad-a13-au12-${label}-`));

            try {
                git(root, 'init', '--quiet', '--initial-branch=develop');
                git(root, 'config', 'user.email', 'test@example.com');
                git(root, 'config', 'user.name', 'Test');
                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                    gate: ['true'],
                    defaultProfile: 'anthropic-opus-5.5',
                    requirementTests: {
                        paths: ['test'],
                        tag: '\\[{id}\\]',
                        run: `env -u NODE_TEST_CONTEXT REQUIREMENT={ids} ${JSON.stringify(process.execPath)} --test --test-reporter=junit --test-reporter-destination=report.xml test/billing.mjs`,
                        report: 'report.xml',
                    },
                }));
                writeFileSync(join(root, '.gitignore'), 'report.xml\n');
                writeFileSync(join(root, 'tracked.txt'), `${JSON.stringify(baselineVector)}\n`);
                mkdirSync(join(root, 'test'), { recursive: true });
                writeFileSync(join(root, 'test', 'billing.mjs'), `${code}\n`);
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':test_tube: Add options-object suite fixture');
                const start = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', '--create', 'bugfix/au12-opts');
                writeFileSync(join(root, 'tracked.txt'), '[0,0]\n');
                git(root, 'add', 'tracked.txt');
                git(root, 'commit', '--quiet', '-m', ':bug: Fix billing');

                const doc: PunchList = {
                    schemaVersion: 1,
                    id: 'billing',
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'Billing',
                    goal: 'Attribute options-object suites accurately.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    requirements: [{ id: 'R-17', summary: 'Tax rules hold.', status: 'covered' }],
                    tasks: [{
                        id: 'build',
                        title: 'Build',
                        mode: 'BUG_FIX',
                        goal: 'Fix.',
                        allowed: 'code',
                        covers: ['R-17'],
                        proveFirst: true,
                        steps: ['Fix.'],
                        outcomes: ['Done.'],
                        checks: ['true'],
                    }],
                };

                return await proofChecks({
                    root,
                    git: new Git(root),
                    config: loadRepositoryConfig(root),
                    punchList: doc,
                    task: doc.tasks[0]!,
                    run: {
                        id: 'build',
                        profile: 'anthropic-opus-5.5',
                        status: 'running',
                        sessionId: null,
                        startCommit: start,
                        endCommit: null,
                        rounds: 0,
                        turns: 1,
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
                        summary: 'Done.',
                        questions: [],
                        guidanceUsed: [],
                        steps: [],
                        findings: [],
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
                    },
                    log: () => undefined,
                }, start);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        };

        for (const scenario of scenarios) {
            // Tagged Tax passes on baseline, only untagged Discount fails -> MUST deny R-17 credit!
            const untaggedOnlyRed = await runTrial(`${scenario.label}-untagged-red`, scenario.code, [0, 1]);

            assert.ok(
                untaggedOnlyRed.failures.length > 0,
                `${scenario.label}: untagged Discount failure must NOT earn R-17 credit (got ${JSON.stringify(untaggedOnlyRed)})`,
            );
            assert.equal(untaggedOnlyRed.proofs[0]?.onStartCommit, 'passed', `${scenario.label}: tagged Tax passed on baseline`);

            // Reciprocal control: tagged Tax fails on baseline, untagged Discount passes -> MUST credit R-17!
            const taggedRed = await runTrial(`${scenario.label}-tagged-red`, scenario.code, [1, 0]);

            assert.deepEqual(taggedRed.failures, [], `${scenario.label}: tagged Tax failure must credit R-17`);
            assert.equal(taggedRed.proofs[0]?.onStartCommit, 'failed');
        }
    });

    it('rejects DTD entity chains and ATTLIST declarations cleanly across standalone settings (AU-13)', () => {
        const cleanCandidate = '<testsuite tests="1" failures="0"><testcase classname="audit" name="R-1"/></testsuite>';
        const xml = '<?xml version="1.0"?><!DOCTYPE testsuite [<!ENTITY sep "&#13;&#10;">]><testsuite tests="1" failures="1"><testcase classname="audit" name="R-1"><failure type="AssertionError" message="expected&sep;zero">expected&sep;zero</failure></testcase></testsuite>';

        assert.equal(parseJUnitReport(xml).valid, false, 'DOCTYPE/DTD must be rejected');
        const verdict = evaluateProofWitness(
            { specDigest: 's', subject: 'requirement', id: 'R-1', adverseSignature: 'expected  zero' },
            { exitCode: 1, reportXml: xml },
            { exitCode: 0, reportXml: cleanCandidate },
        );

        assert.equal(verdict.credited, false);
    });

    it('re-attributes pre-Wave same-run qualified references to the named fixer across scorecard, chain, tail, and prompt instead of using stale cached introducedBy (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a13-au38-'));

        try {
            const xdg = join(workDir, 'xdg');
            const root = join(workDir, 'repo');

            mkdirSync(xdg, { recursive: true });
            mkdirSync(root, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdg;

            git(root, 'init', '--quiet', '--initial-branch=develop');
            git(root, 'config', 'user.email', 'test@example.com');
            git(root, 'config', 'user.name', 'Test');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
            writeFileSync(join(root, 'tracked.txt'), 'base\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Base');
            const c0 = git(root, 'rev-parse', 'HEAD');

            const commitStep = (content: string, message: string): string => {
                writeFileSync(join(root, 'tracked.txt'), content);
                git(root, 'add', 'tracked.txt');
                git(root, 'commit', '--quiet', '-m', message);

                return git(root, 'rev-parse', 'HEAD');
            };

            const c1 = commitStep('left\n', ':bug: Fix LEFT-1');
            const c2 = commitStep('right\n', ':bug: Fix RIGHT-1');
            const c3 = commitStep('first\n', ':bug: Fix F-1 in reconcile-first');
            const c4 = commitStep('second\n', ':bug: Fix F-1 in reconcile-second');

            const doc: PunchList = {
                schemaVersion: 1,
                id: 'batch.v2',
                kind: 'bugfix',
                after: 'hold',
                title: 'Pre-Wave same-run qualified origins',
                goal: 'Re-attribute pre-Wave same-run qualified references consistently.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'source-left', title: 'Left', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'Left.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'source-right', title: 'Right', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'Right.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'reconcile-first', title: 'First', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'First.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'reconcile-second', title: 'Second', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'Second.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'inspect', title: 'Inspect', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', allowed: 'read-only', goal: 'Inspect.', steps: ['Inspect.'], outcomes: ['Done.'] },
                    { id: 'repair', title: 'Repair', mode: 'REMEDIATION', profile: 'anthropic-opus-5.5', allowed: 'code', goal: 'Repair.', steps: ['Repair.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listFile = join(workDir, 'batch.v2.json');
            const docText = JSON.stringify(doc);
            const docDigest = createHash('sha256').update(docText).digest('hex');

            writeFileSync(listFile, docText);
            const config = loadRepositoryConfig(root);
            const repoGit = new Git(root);
            const runId = '20261119-001022';

            const makeLegacyTask = (
                id: string,
                startCommit: string,
                endCommit: string,
                finding?: { id: string; title: string; fixed: boolean },
                legacyOrigin?: { finding: string; introducedBy: string; inFixOf: string[] },
            ): PunchListRun['tasks'][number] => ({
                id,
                profile: id === 'inspect' ? 'openai-gpt-6.2-astra' : 'anthropic-opus-5.5',
                status: id === 'repair' ? 'pending' : 'done',
                sessionId: null,
                startCommit,
                endCommit,
                rounds: 0,
                turns: id === 'repair' ? 0 : 1,
                attempt: 1,
                result: id === 'repair' ? null : {
                    status: 'done',
                    summary: 'Done.',
                    steps: [],
                    guidanceUsed: [],
                    findings: finding === undefined ? [] : [{
                        id: finding.id,
                        title: finding.title,
                        fixed: finding.fixed,
                        severity: 'high',
                        likelihood: 'routine',
                        confidence: 'confirmed',
                        lens: 'SECURITY',
                        location: 'tracked.txt:1',
                        proofTest: finding.fixed ? 'balance' : null,
                    }],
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
                ...(legacyOrigin === undefined ? {} : {
                    origins: [{
                        finding: legacyOrigin.finding,
                        location: 'tracked.txt:1',
                        commit: null,
                        introducedBy: legacyOrigin.introducedBy,
                        inFixOf: legacyOrigin.inFixOf,
                        missedBy: [],
                    }],
                }),
            });

            const qualifiedRefs = [
                `${runId}/2/batch.v2/reconcile-first/F-1#a1`,
                `${runId}/2/reconcile-first#1:finding:F-1`,
                'reconcile-first#1:F-1',
                'reconcile-first:F-1',
            ] as const;

            for (const [idx, ref] of qualifiedRefs.entries()) {
                const store = new RunStore(root, `${runId}-${idx}`);
                const state: RunState = {
                    runId,
                    repository: root,
                    createdAt: '2026-11-19T00:10:22.000Z',
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [{
                        file: listFile,
                        digest: docDigest,
                        id: 'batch.v2',
                        occurrence: 2,
                        branch: 'bugfix/batch.v2',
                        base: 'develop',
                        after: 'hold',
                        status: 'running',
                        tasks: [
                            makeLegacyTask('source-left', c0, c1, { id: 'LEFT-1', title: 'Left', fixed: true }),
                            makeLegacyTask('source-right', c1, c2, { id: 'RIGHT-1', title: 'Right', fixed: true }),
                            makeLegacyTask('reconcile-first', c2, c3, { id: 'F-1', title: 'See source-left#1:finding:LEFT-1', fixed: true }, { finding: 'F-1', introducedBy: 'source-left', inFixOf: ['LEFT-1'] }),
                            makeLegacyTask('reconcile-second', c3, c4, { id: 'F-1', title: 'See source-right#1:RIGHT-1', fixed: true }, { finding: 'F-1', introducedBy: 'source-right', inFixOf: ['RIGHT-1'] }),
                            makeLegacyTask(
                                'inspect',
                                c4,
                                c4,
                                { id: 'A-1', title: `Regression in ${ref}`, fixed: false },
                                // Pre-Wave `develop` ignored qualifiers and cached latest fixer `reconcile-second`!
                                { finding: 'A-1', introducedBy: 'reconcile-second', inFixOf: ['F-1'] },
                            ),
                            makeLegacyTask('repair', c4, c4),
                        ],
                    }],
                };

                store.save(state);
                const loaded = store.load();
                const run = loaded.punchLists[0]!;
                const inspectFinding = run.tasks[4]!.result!.findings[0]!;

                // 1. Fresh `findingOrigins`: selects `reconcile-first`.
                const fresh = findingOrigins(repoGit, doc, run, 'inspect', [inspectFinding], c0, loaded.runId);

                assert.equal(fresh[0]?.introducedBy, 'reconcile-first', `${ref}: fresh findingOrigins must select reconcile-first`);

                // 2. `originChain`: resolves `LEFT-1 -> F-1 -> A-1` (never `RIGHT-1 -> F-1 -> A-1`).
                assert.deepEqual(
                    originChain(run, 'A-1', 'inspect', 1, loaded.runId),
                    ['LEFT-1', 'F-1', 'A-1'],
                    `${ref}: originChain must follow qualified reconcile-first to LEFT-1`,
                );

                // 3. `buildScorecard`: reports `introducedBy: reconcile-first` and chain `['LEFT-1', 'F-1', 'A-1']`.
                const card = buildScorecard(loaded, [], [], false);
                const inspectOrigin = card.origins.find((o) => o.reportedBy === 'inspect');

                assert.equal(inspectOrigin?.introducedBy, 'reconcile-first', `${ref}: scorecard must report reconcile-first`);
                assert.deepEqual(inspectOrigin?.chain, ['LEFT-1', 'F-1', 'A-1'], `${ref}: scorecard chain must be LEFT-1 -> F-1 -> A-1`);

                // 4. `tailSection`: names `task reconcile-first` and chain `LEFT-1, then F-1, then A-1`.
                const tail = tailSection(doc, run, doc.tasks[5]!, config.risk).join('\n');

                assert.ok(tail.includes('It is a defect of the fix for F-1 (task reconcile-first)'), `${ref}: tailSection must name reconcile-first`);
                assert.ok(tail.includes('LEFT-1, then F-1, then A-1'), `${ref}: tailSection must emit LEFT-1 -> F-1 -> A-1 chain`);
                assert.equal(tail.includes('RIGHT-1, then F-1, then A-1'), false, `${ref}: tailSection must not emit stale RIGHT-1 chain`);

                // 5. `taskPrompt`: names `task reconcile-first` and chain `LEFT-1, then F-1, then A-1`.
                const prompt = taskPrompt(doc, doc.tasks[5]!, run, config, root);

                assert.ok(prompt.includes('It is a defect of the fix for F-1 (task reconcile-first)'), `${ref}: taskPrompt must name reconcile-first`);
                assert.ok(prompt.includes('LEFT-1, then F-1, then A-1'), `${ref}: taskPrompt must emit LEFT-1 -> F-1 -> A-1 chain`);
                assert.equal(prompt.includes('RIGHT-1, then F-1, then A-1'), false, `${ref}: taskPrompt must not emit stale RIGHT-1 chain`);
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });
});
