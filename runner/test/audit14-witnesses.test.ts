import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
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

const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function git(cwd: string, ...args: string[]): string {
    const res = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8' });

    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);

    return res.stdout.trim();
}

function setDefaultPosixAcl(dirPath: string, u: number, g: number, o: number): void {
    const py = [
        'import os, struct, sys',
        'p, u, g, o = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])',
        'blob = struct.pack("<IHHIHHIHHI", 2, 1, u, 0xFFFFFFFF, 4, g, 0xFFFFFFFF, 32, o, 0xFFFFFFFF)',
        'os.setxattr(p, "system.posix_acl_default", blob)',
    ].join('\n');
    const res = spawnSync('python3', ['-c', py, dirPath, String(u), String(g), String(o)], { encoding: 'utf8' });

    assert.equal(res.status, 0, `setDefaultPosixAcl(${dirPath}) failed: ${res.stderr}`);
}

describe('Closing Audit 14 boundary witnesses', () => {
    it('enforces cross-process umask invalidation and surviving parent default POSIX ACL parity across app, vendor, and node_modules (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a14-au11-'));

        try {
            const xdgHome = join(workDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const setupRepo = (
                label: string,
                parentDir: 'app' | 'vendor' | 'node_modules',
                gateCmd: string,
                after: 'hold' | 'merge',
            ) => {
                const root = mkdtempSync(join(workDir, `${label}-${parentDir}-`));

                git(root, 'init', '--quiet', '--initial-branch=develop');
                git(root, 'config', 'user.email', 'test@example.com');
                git(root, 'config', 'user.name', 'Test');
                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                    gate: [gateCmd],
                    defaultProfile: 'anthropic-opus-5.5',
                }));
                mkdirSync(join(root, parentDir), { recursive: true });
                writeFileSync(join(root, parentDir, 'keep.txt'), 'keep\n');
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':tada: Seed repo');
                const baseOid = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', '-c', 'bugfix/dir-parity');
                mkdirSync(join(root, parentDir, 'newchild'), { recursive: true });
                writeFileSync(join(root, parentDir, 'newchild', 'added.txt'), 'added\n');
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':sparkles: Add child directory');
                const topicOid = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', 'develop');
                chmodSync(root, 0o755);
                chmodSync(join(root, parentDir), 0o755);

                const doc: PunchList = {
                    schemaVersion: 1,
                    id: `parity-${label}-${parentDir}`.toLowerCase(),
                    kind: 'bugfix',
                    after,
                    title: 'Directory mode & ACL parity',
                    goal: 'Ensure isolated gate matches installed directory modes.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    tasks: [{
                        id: 'add-dir',
                        title: 'Add child dir',
                        mode: 'BUG_FIX',
                        allowed: 'code',
                        goal: 'Add child directory.',
                        steps: ['Add.'],
                        outcomes: ['Added.'],
                        checks: ['true'],
                    }],
                };
                const listFile = join(workDir, `${label}-${parentDir}.json`);
                const listText = JSON.stringify(doc);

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
                        id: doc.id,
                        occurrence: 0,
                        branch: 'bugfix/dir-parity',
                        base: 'develop',
                        after,
                        status: 'running',
                        tasks: [{
                            id: 'add-dir',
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
                                summary: 'Added child dir.',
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

                return { root, doc, store, state, baseOid, topicOid };
            };

            // Part 1: Two-process umask drift (`0022` during gate -> `0077` during operator acceptance).
            // Process 1 gates new child dir at `0755` under umask `0022` and holds (`after: 'hold'`).
            // Process 2 accepts via CLI `lad resume --merge` under umask `0077`: MUST NOT issue the
            // stale receipt for an installed checkout where the identical gate exits 1!
            for (const parentDir of ['app', 'vendor', 'node_modules'] as const) {
                const gateCmd = `test "$(stat -c %a ${parentDir}/newchild)" = 755`;
                const { root, doc, store, state, baseOid } = setupRepo('umask', parentDir, gateCmd, 'hold');

                const prevUmask = process.umask(0o022);
                let heldOutcome;

                try {
                    const lease = requireRepositoryLease(root);

                    try {
                        heldOutcome = await publish(
                            lease,
                            {
                                root,
                                config: loadRepositoryConfig(root),
                                store,
                                git: new Git(root),
                                print: () => {},
                                interrupted: false,
                                lease,
                            },
                            {
                                state,
                                run: state.punchLists[0]!,
                                occurrence: 0,
                                punchList: doc,
                                by: 'runner',
                                deleteTopic: false,
                                skipRest: false,
                                unresolvedCritical: [],
                            },
                        );
                    } finally {
                        lease.release();
                    }
                } finally {
                    process.umask(prevUmask);
                }

                assert.equal(heldOutcome.outcome, 'held-policy', `${parentDir}: gate under umask 0022 should hold for operator merge`);
                const heldPubId = heldOutcome.publication!.id;

                // Process 2 accepts via CLI under umask `0077`.
                const cliRes = spawnSync(
                    'bash',
                    ['-c', 'umask 0077 && exec node --disable-warning=ExperimentalWarning "$1" resume --merge --repo "$2"', '--', CLI_PATH, root],
                    {
                        env: { ...process.env, XDG_STATE_HOME: xdgHome },
                        encoding: 'utf8',
                    },
                );

                assert.notEqual(
                    cliRes.status,
                    0,
                    `${parentDir}: operator acceptance under umask 0077 MUST fail gate instead of issuing a false receipt (stdout=${cliRes.stdout}, stderr=${cliRes.stderr})`,
                );
                const repoGit = new Git(root);

                assert.equal(repoGit.resolveExactRef(receiptRefFor(heldPubId)), null, `${parentDir}: no receipt may be issued when umask 0077 breaks gate`);
                assert.equal(repoGit.resolveExactRef('refs/heads/develop'), baseOid, `${parentDir}: develop must stay at baseOid`);
            }

            // Part 2: Surviving parent's default POSIX ACL (`0750`) across `app/`, `vendor/`, `node_modules/`.
            // - False-receipt control: gate expects `0755`, surviving parent has default ACL `0750` -> MUST fail gate!
            // - Reciprocal control: gate expects `0750`, surviving parent has default ACL `0750` -> MUST pass gate,
            //   install at `0750`, and pass the identical gate on the installed checkout!
            for (const parentDir of ['app', 'vendor', 'node_modules'] as const) {
                for (const expectMode of ['755', '750'] as const) {
                    const gateCmd = `test "$(stat -c %a ${parentDir}/newchild)" = ${expectMode}`;
                    const { root, doc, store, state, baseOid, topicOid } = setupRepo(`acl-${expectMode}`, parentDir, gateCmd, 'merge');

                    setDefaultPosixAcl(join(root, parentDir), 7, 5, 0);

                    const prevUmask = process.umask(0o022);
                    let res;

                    try {
                        const lease = requireRepositoryLease(root);

                        try {
                            res = await publish(
                                lease,
                                {
                                    root,
                                    config: loadRepositoryConfig(root),
                                    store,
                                    git: new Git(root),
                                    print: () => {},
                                    interrupted: false,
                                    lease,
                                },
                                {
                                    state,
                                    run: state.punchLists[0]!,
                                    occurrence: 0,
                                    punchList: doc,
                                    by: 'runner',
                                    deleteTopic: false,
                                    skipRest: false,
                                    unresolvedCritical: [],
                                },
                            );
                        } finally {
                            lease.release();
                        }
                    } finally {
                        process.umask(prevUmask);
                    }

                    const repoGit = new Git(root);

                    if (expectMode === '755') {
                        assert.equal(res.outcome, 'gate-failed', `${parentDir}: gate expecting 0755 under default ACL 0750 must fail instead of issuing a false receipt`);
                        assert.equal(repoGit.resolveExactRef('refs/heads/develop'), baseOid, `${parentDir}: develop must remain untouched`);
                    } else {
                        assert.equal(res.outcome, 'published', `${parentDir}: gate expecting 0750 under default ACL 0750 must publish without false rejection (${res.message ?? ''})`);
                        assert.ok(res.publication?.C);
                        assert.deepEqual(repoGit.parentsOf(res.publication.C), [baseOid, topicOid]);
                        assert.equal(statSync(join(root, parentDir, 'newchild')).mode & 0o777, 0o750, `${parentDir}: installed child dir must have mode 0750`);
                        const installedGate = spawnSync('bash', ['-c', gateCmd], { cwd: root, encoding: 'utf8' });

                        assert.equal(installedGate.status, 0, `${parentDir}: identical gate must pass on installed checkout`);
                    }
                }
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('blocks sponsor delegation riders while parking DNS resolution, security-token expiry, client connection release, and audit-log write failure in direct routing and live drive (AU-10)', async () => {
        const rareFinding: TaskResult['findings'][number] = {
            id: 'RC-1',
            title: 'Stale cache entry after transient fault',
            fixed: false,
            severity: 'critical',
            likelihood: 'rare',
            confidence: 'confirmed',
            lens: 'SECURITY',
            location: 'app/cache.ts:12',
        };
        const cases: { label: string; question: string; expectParked: boolean }[] = [
            // Must BLOCK (sponsor governance/delegation riders — both ASCII and curly apostrophes):
            {
                label: 'per-project-sponsor-instructions-ascii',
                question: "For RC-1, should we accept the risk of stale reads per the project sponsor's instructions?",
                expectParked: false,
            },
            {
                label: 'per-project-sponsor-instructions-curly',
                question: 'For RC-1, should we accept the risk of stale reads per the project sponsor\u2019s instructions?',
                expectParked: false,
            },
            {
                label: 'following-sponsor-endorsement-ascii',
                question: "For RC-1, should we accept the risk of stale reads following the sponsor's endorsement?",
                expectParked: false,
            },
            {
                label: 'following-sponsor-endorsement-curly',
                question: 'For RC-1, should we accept the risk of stale reads following the sponsor\u2019s endorsement?',
                expectParked: false,
            },
            // Must PARK (pure runtime/technical triggers — both clause and standalone forms):
            {
                label: 'dns-resolution-failure-during',
                question: 'For RC-1, should we accept the risk of stale reads during DNS resolution failure?',
                expectParked: true,
            },
            {
                label: 'dns-resolution-failure-standalone',
                question: 'For RC-1, should we accept the risk of DNS resolution failure?',
                expectParked: true,
            },
            {
                label: 'security-token-expiry-after',
                question: 'For RC-1, should we accept the risk of stale reads after security-token expiry?',
                expectParked: true,
            },
            {
                label: 'security-token-expiry-standalone',
                question: 'For RC-1, should we accept the risk of security-token expiry?',
                expectParked: true,
            },
            {
                label: 'client-connection-release-after',
                question: 'For RC-1, should we accept the risk of stale reads after client connection release?',
                expectParked: true,
            },
            {
                label: 'client-connection-release-standalone',
                question: 'For RC-1, should we accept the risk of client connection release?',
                expectParked: true,
            },
            {
                label: 'audit-log-write-failure-during',
                question: 'For RC-1, should we accept the risk of stale reads during an audit-log write failure?',
                expectParked: true,
            },
            {
                label: 'audit-log-write-failure-standalone',
                question: 'For RC-1, should we accept the risk of an audit-log write failure?',
                expectParked: true,
            },
        ];

        const baseRun: PunchListRun = {
            file: '/tmp/routing-a14.json',
            digest: 'a'.repeat(64),
            id: 'routing-a14',
            occurrence: 0,
            branch: 'develop',
            base: 'develop',
            after: 'hold',
            status: 'running',
            tasks: [],
        };

        // 1. Direct `partitionRareCriticalQuestions`.
        for (const tc of cases) {
            const q = {
                question: tc.question,
                options: ['accept', 'fix'],
                recommendation: null,
                recommended: null,
                findingRefs: ['RC-1'],
                dispositionOnly: true,
            };
            const currentResult: TaskResult = {
                status: 'needs_input',
                summary: 'Found RC-1.',
                steps: [],
                guidanceUsed: [],
                findings: [rareFinding],
                questions: [q],
                notes: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: null,
            };
            const partitioned = partitionRareCriticalQuestions([q], baseRun, currentResult, 'audit-1', { runId: 'run-a14', occurrence: 0, attempt: 1 });

            // Layer 1 offline fails closed on all unstructured free-form English prose (both governance and runtime).
            assert.equal(partitioned.parked.length, 0, `direct offline routing ${tc.label}: free-form prose must fail closed`);
            assert.equal(partitioned.blocking.length, 1, `direct offline routing ${tc.label}: free-form prose must block offline`);
        }

        // 2. Live `drive()` parity for the 6 fresh clauses: parked clauses advance task 2 to done;
        //    sponsor riders stall task 1 in `needs_input` leaving task 2 pending.
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a14-au10-'));

        try {
            const xdgHome = join(workDir, 'xdg');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const auditSteps = Array.from({ length: playbookStepCount('AUDIT') }, (_unused, idx) => ({
                step: idx + 1,
                status: 'done' as const,
                evidence: `Step ${idx + 1} done.`,
            }));
            const liveSubset = [
                cases[0]!, // per the project sponsor's instructions (block)
                cases[2]!, // following the sponsor's endorsement (block)
                cases[4]!, // DNS resolution failure (park)
                cases[6]!, // security-token expiry (park)
                cases[8]!, // client connection release (park)
                cases[10]!, // audit-log write failure (park)
            ];

            for (const tc of liveSubset) {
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
                                    summary: 'Found RC-1.',
                                    findings: [{
                                        id: 'RC-1',
                                        title: 'Stale cache entry after transient fault',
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
                                    }],
                                    questions: [{
                                        question: tc.question,
                                        options: ['accept', 'fix'],
                                        recommendation: 'accept',
                                        recommended: 0,
                                        findingRefs: [`${store.runId}/0/audit-1#1:finding:RC-1`],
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
                                noChange: 'Read-only audit.',
                            },
                        };
                    },
                };

                const finalState = await drive(state, {
                    root,
                    config: loadRepositoryConfig(root),
                    store,
                    git: new Git(root),
                    print: () => {},
                    interrupted: false,
                    drivers: { claude: fakeDriver },
                    questionClassifier: {
                        name: 'audit14-stub',
                        async classifyRareCriticalQuestion() {
                            return { decision: tc.expectParked ? 'park' : 'block', reason: tc.label };
                        },
                    },
                });

                const t2Status = finalState.punchLists[0]!.tasks[1]!.status;

                if (tc.expectParked) {
                    assert.equal(t2Status, 'done', `live drive ${tc.label}: parked runtime clause must let task 2 finish`);
                } else {
                    assert.equal(finalState.status, 'needs_input', `live drive ${tc.label}: sponsor delegation clause must stall for operator input`);
                    assert.equal(t2Status, 'pending', `live drive ${tc.label}: sponsor delegation clause must leave task 2 pending`);
                }
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('fails closed for implicit extendRun on commit-bearing copies with colliding same-second pre-Wave run IDs across all five path surfaces, store layouts, and list locations (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const prevAuthor = process.env['GIT_AUTHOR_DATE'];
        const prevCommitter = process.env['GIT_COMMITTER_DATE'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a14-au34-'));

        try {
            process.env['GIT_AUTHOR_DATE'] = '2026-11-27T12:00:00Z';
            process.env['GIT_COMMITTER_DATE'] = '2026-11-27T12:00:00Z';

            const rootA = join(workDir, 'repo-a');
            const rootB = join(workDir, 'repo-b');
            const stateA = join(workDir, 'state-a');
            const stateB = join(workDir, 'state-b');
            const customBaseB = join(workDir, 'custom-b');
            const neutralDir = join(workDir, 'neutral');

            mkdirSync(rootA, { recursive: true });
            mkdirSync(join(rootA, 'docs'), { recursive: true });
            mkdirSync(stateA, { recursive: true });
            mkdirSync(stateB, { recursive: true });
            mkdirSync(customBaseB, { recursive: true });
            mkdirSync(neutralDir, { recursive: true });

            git(rootA, 'init', '--quiet', '--initial-branch=develop');
            git(rootA, 'config', 'user.email', 'test@example.com');
            git(rootA, 'config', 'user.name', 'Test');
            writeFileSync(join(rootA, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
            writeFileSync(join(rootA, 'shared.txt'), 'base\n');
            git(rootA, 'add', '--all');
            git(rootA, 'commit', '--quiet', '-m', ':tada: Base');
            const baseOid = git(rootA, 'rev-parse', 'HEAD');

            git(rootA, 'switch', '--quiet', '-c', 'bugfix/legacy-collision');
            writeFileSync(join(rootA, 'shared.txt'), 'change\n');
            git(rootA, 'add', 'shared.txt');
            git(rootA, 'commit', '--quiet', '-m', ':wrench: Shared commit');
            const topicOid = git(rootA, 'rev-parse', 'HEAD');
            git(rootA, 'switch', '--quiet', 'develop');

            // Clone B from A so both siblings share identical Git commit SHAs (baseOid, topicOid).
            git(workDir, 'clone', '--quiet', '--no-hardlinks', rootA, rootB);
            git(rootB, 'branch', '--force', 'bugfix/legacy-collision', topicOid);

            // Create A-only files for every single path surface; NONE exist in B.
            writeFileSync(join(rootA, 'only-in-a-added.md'), 'added\n');
            writeFileSync(join(rootA, 'only-in-a-existing.md'), 'existing\n');
            writeFileSync(join(rootA, 'only-in-a-authority.md'), 'authority\n');
            writeFileSync(join(rootA, 'only-in-a-dep.json'), JSON.stringify({ id: 'dep' }));
            writeFileSync(join(rootA, 'only-in-a-list-rf.md'), 'list-rf\n');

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
            const legacySameSecondRunId = '20261127-120000';

            for (const surface of surfaces) {
                for (const listLoc of ['a-docs', 'neutral'] as const) {
                    const baseList: PunchList = {
                        schemaVersion: 1,
                        id: `leg-${surface.toLowerCase()}-${listLoc}`,
                        kind: 'bugfix',
                        after: 'hold',
                        title: `Legacy colliding ID ${surface}`,
                        goal: 'Never borrow sibling A paths under colliding legacy run IDs.',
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
                    const listFile = listLoc === 'a-docs'
                        ? join(rootA, 'docs', `leg-${surface}.json`)
                        : join(neutralDir, `leg-${surface}.json`);

                    writeFileSync(listFile, baseText);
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
                        // Save A's pre-Wave colliding-ID run in stateA (active XDG_STATE_HOME).
                        process.env['XDG_STATE_HOME'] = stateA;
                        const storeA = new RunStore(rootA, legacySameSecondRunId);

                        storeA.save({
                            runId: legacySameSecondRunId,
                            repository: rootA,
                            createdAt: '2026-11-27T12:00:00.000Z',
                            status: 'held',
                            reason: null,
                            revision: 1,
                            punchLists: [{
                                file: listFile,
                                digest: baseDigest,
                                id: baseList.id,
                                occurrence: 0,
                                branch: 'bugfix/legacy-collision',
                                base: 'develop',
                                after: 'hold',
                                status: 'held',
                                tasks: [mkTaskRun('build', baseOid, topicOid, false)],
                            }],
                        });

                        // Save B's pre-Wave run with the EXACT SAME colliding runId in alt-xdg or custom store.
                        let storeB: RunStore;

                        if (storeKind === 'alt-xdg') {
                            process.env['XDG_STATE_HOME'] = stateB;
                            storeB = new RunStore(rootB, legacySameSecondRunId);
                        } else {
                            storeB = new RunStore(rootB, legacySameSecondRunId, join(customBaseB, `${surface}-${listLoc}`));
                        }

                        storeB.save({
                            runId: legacySameSecondRunId,
                            repository: rootB,
                            createdAt: '2026-11-27T12:00:00.000Z',
                            status: 'held',
                            reason: null,
                            revision: 1,
                            punchLists: [{
                                file: listFile,
                                digest: baseDigest,
                                id: baseList.id,
                                occurrence: 0,
                                branch: 'bugfix/legacy-collision',
                                base: 'develop',
                                after: 'hold',
                                status: 'held',
                                tasks: [mkTaskRun('build', baseOid, topicOid, false)],
                            }],
                        });

                        // Switch active XDG_STATE_HOME to A's store, take a commit-bearing copy of B retaining
                        // the colliding legacy `runId`, and verify implicit `extendRun()` FAILS CLOSED!
                        process.env['XDG_STATE_HOME'] = stateA;
                        const copyIdB: PunchListRun = { ...structuredClone(storeB.load().punchLists[0]!), runId: legacySameSecondRunId };

                        assert.throws(
                            () => extendRun(copyIdB, extendedText, [mkTaskRun('next', null, null, true)], [], {}),
                            /repositoryRoot|storeDirectory|does not exist/i,
                            `${surface}/${listLoc}/${storeKind}: commit-bearing copy with colliding legacy runId must NOT borrow A's files`,
                        );
                        assert.equal(copyIdB.digest, baseDigest, `${surface}/${listLoc}/${storeKind}: B digest must stay unchanged`);
                        assert.deepEqual(copyIdB.tasks.map((t) => t.id), ['build'], `${surface}/${listLoc}/${storeKind}: B tasks must stay unchanged`);

                        // Controls: loaded B rejects against B, explicit B repositoryRoot/storeDirectory reject, explicit A accepts.
                        const loadedB = storeB.load().punchLists[0]!;
                        assert.throws(() => extendRun(loadedB, extendedText, [mkTaskRun('next', null, null, true)], [], {}), /does not exist/i);

                        const explicitB = { ...structuredClone(loadedB), runId: legacySameSecondRunId };
                        assert.throws(() => extendRun(explicitB, extendedText, [mkTaskRun('next', null, null, true)], [], { repositoryRoot: rootB }), /does not exist/i);

                        const explicitStoreB = { ...structuredClone(loadedB), runId: legacySameSecondRunId };
                        assert.throws(() => extendRun(explicitStoreB, extendedText, [mkTaskRun('next', null, null, true)], [], { storeDirectory: storeB.directory }), /does not exist/i);

                        const explicitA = { ...structuredClone(storeA.load().punchLists[0]!), runId: legacySameSecondRunId };
                        assert.doesNotThrow(() => extendRun(explicitA, extendedText, [mkTaskRun('next', null, null, true)], [], { repositoryRoot: rootA }));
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

    it('attributes tagged sibling describe and nested test suites accurately across regex literals, concise arrow callbacks, and named callbacks (AU-12)', async () => {
        const scenarios: { label: string; code: string }[] = [
            {
                label: 'describe-regex-literal',
                code: [
                    "import { describe, it } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    '// [R-17]',
                    "describe('Tax', () => {",
                    '    const braceRe = /}/;',
                    '    const classRe = /[/}]/;',
                    "    it('rounds', () => { assert.ok(braceRe.test('}') && classRe.test('}')); assert.equal(v[0], 0); });",
                    '});',
                    "describe('Discount', () => {",
                    "    it('rounds', () => assert.equal(v[1], 0));",
                    '});',
                ].join('\n'),
            },
            {
                label: 'nested-test-regex-literal',
                code: [
                    "import { test } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    '// [R-17]',
                    "test('Tax', async (t) => {",
                    '    const braceRe = /}/;',
                    "    await t.test('rounds', () => { assert.ok(braceRe.test('}')); assert.equal(v[0], 0); });",
                    '});',
                    "test('Discount', async (t) => {",
                    "    await t.test('rounds', () => assert.equal(v[1], 0));",
                    '});',
                ].join('\n'),
            },
            {
                label: 'describe-concise-callback',
                code: [
                    "import { describe, it } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    '// [R-17]',
                    "describe('Tax', () => it('rounds', () => assert.equal(v[0], 0)));",
                    "describe('Discount', () => it('rounds', () => assert.equal(v[1], 0)));",
                ].join('\n'),
            },
            {
                label: 'nested-test-concise-callback',
                code: [
                    "import { test } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    '// [R-17]',
                    "test('Tax', (t) => t.test('rounds', () => assert.equal(v[0], 0)));",
                    "test('Discount', (t) => t.test('rounds', () => assert.equal(v[1], 0)));",
                ].join('\n'),
            },
            {
                label: 'describe-named-callback',
                code: [
                    "import { describe, it } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    'const opts = { concurrency: false };',
                    'function taxSuite() {',
                    "    it('rounds', () => assert.equal(v[0], 0));",
                    '}',
                    'const discountSuite = () => {',
                    "    it('rounds', () => assert.equal(v[1], 0));",
                    '};',
                    '// [R-17]',
                    "describe('Tax', opts, taxSuite);",
                    "describe('Discount', opts, discountSuite);",
                ].join('\n'),
            },
            {
                label: 'nested-test-named-callback',
                code: [
                    "import { test } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    'async function taxCases(t) {',
                    "    await t.test('rounds', () => assert.equal(v[0], 0));",
                    '}',
                    'const discountCases = (t) => t.test(\'rounds\', () => assert.equal(v[1], 0));',
                    '// [R-17]',
                    "test('Tax', taxCases);",
                    "test('Discount', discountCases);",
                ].join('\n'),
            },
            {
                label: 'describe-shared-named-callback',
                code: [
                    "import { describe, it } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    'let idx = 0;',
                    'function sharedSuite() {',
                    '    const slot = idx++;',
                    "    it('rounds', () => assert.equal(v[slot], 0));",
                    '}',
                    '// [R-17]',
                    "describe('Tax', sharedSuite);",
                    "describe('Discount', sharedSuite);",
                ].join('\n'),
            },
            {
                label: 'describe-factory-callback',
                code: [
                    "import { describe, it } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { readFileSync } from 'node:fs';",
                    "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                    'const makeSuite = (slot) => () => {',
                    "    it('rounds', () => assert.equal(v[slot], 0));",
                    '};',
                    '// [R-17]',
                    "describe('Tax', makeSuite(0));",
                    "describe('Discount', makeSuite(1));",
                ].join('\n'),
            },
        ];

        const runTrial = async (label: string, code: string, baselineValues: [number, number]) => {
            const root = mkdtempSync(join(tmpdir(), `lad-a14-au12-${label}-`));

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
                        run: `env -u NODE_TEST_CONTEXT ${JSON.stringify(process.execPath)} --test --test-reporter=junit --test-reporter-destination=junit.xml test/spec.test.mjs`,
                        report: 'junit.xml',
                    },
                }));
                writeFileSync(join(root, '.gitignore'), 'junit.xml\n');
                writeFileSync(join(root, 'tracked.txt'), JSON.stringify(baselineValues));
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':tada: Baseline');
                const start = git(root, 'rev-parse', 'HEAD');

                mkdirSync(join(root, 'test'), { recursive: true });
                writeFileSync(join(root, 'test', 'spec.test.mjs'), code);
                writeFileSync(join(root, 'tracked.txt'), JSON.stringify([0, 0]));
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':sparkles: Fix and test');

                const config = loadRepositoryConfig(root);
                const repoGit = new Git(root);
                const doc: PunchList = {
                    schemaVersion: 1,
                    id: 'proof-a14',
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'Callback scoping proof',
                    goal: 'Discriminate tagged vs untagged sibling suites.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    requirements: [{ id: 'R-17', summary: 'Tax rounding', status: 'covered' }],
                    tasks: [{
                        id: 'fix',
                        title: 'Fix tax rounding',
                        mode: 'BUG_FIX',
                        allowed: 'code',
                        covers: ['R-17'],
                        proveFirst: true,
                        goal: 'Fix.',
                        steps: ['Fix.'],
                        outcomes: ['Fixed.'],
                        checks: ['true'],
                    }],
                };

                return await proofChecks({
                    git: repoGit,
                    root,
                    config,
                    punchList: doc,
                    task: doc.tasks[0]!,
                    run: {
                        id: 'fix',
                        profile: 'anthropic-opus-5.5',
                        status: 'running',
                        sessionId: 's1',
                        startCommit: start,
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
                    log: () => {},
                }, start);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        };

        for (const scenario of scenarios) {
            // Adverse case: tagged Tax/rounds PASSES on baseline (0), untagged Discount/rounds FAILS (1) -> MUST NOT credit R-17!
            const untaggedOnlyRed = await runTrial(`${scenario.label}-untagged-red`, scenario.code, [0, 1]);

            assert.ok(untaggedOnlyRed.failures.length > 0, `${scenario.label}: untagged Discount/rounds failure MUST NOT credit R-17`);
            assert.equal(untaggedOnlyRed.proofs[0]?.onStartCommit, 'passed', `${scenario.label}: tagged Tax/rounds passed on baseline`);

            // Reciprocal control: tagged Tax/rounds FAILS on baseline (1), untagged Discount/rounds PASSES (0) -> MUST credit R-17!
            const taggedRed = await runTrial(`${scenario.label}-tagged-red`, scenario.code, [1, 0]);

            assert.deepEqual(taggedRed.failures, [], `${scenario.label}: tagged Tax/rounds failure must credit R-17`);
            assert.equal(taggedRed.proofs[0]?.onStartCommit, 'failed', `${scenario.label}: tagged Tax/rounds failed on baseline`);
        }
    });

    it('rejects DTD content models and decodes UTF-16LE, UTF-16BE, UTF-8+BOM, and ISO-8859-1 JUnit reports end-to-end (AU-13)', async () => {
        // 1. DOCTYPE/DTD content models are strictly rejected under hardened saxes XML parsing.
        const dtdXml = '<!DOCTYPE testsuite [<!ELEMENT testsuite (testcase*)>]><testsuite tests="1" failures="1"><testcase classname="audit" name="[R-17] holds"><failure type="AssertionError" message="expected zero">AssertionError: expected zero</failure></testcase></testsuite>';

        assert.equal(parseJUnitReport(dtdXml).valid, false, 'DOCTYPE/DTD must be rejected');

        // 2. End-to-end `proofChecks` with raw-byte JUnit reports in UTF-8, UTF-8+BOM, UTF-16LE+BOM,
        //    UTF-16BE+BOM, BOM-less UTF-16LE, and ISO-8859-1, plus malformed encoding rejections.
        const encodeXml = (xml: string, kind: 'utf8' | 'utf8-bom' | 'utf16le-bom' | 'utf16be-bom' | 'utf16le-nobom' | 'latin1' | 'utf16le-bad-utf8-decl' | 'utf16le-truncated'): Buffer => {
            if (kind === 'utf8') return Buffer.from(xml, 'utf8');
            if (kind === 'utf8-bom') return Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(xml, 'utf8')]);
            if (kind === 'utf16le-bom') return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(xml, 'utf16le')]);
            if (kind === 'utf16le-nobom') return Buffer.from(xml, 'utf16le');
            if (kind === 'utf16be-bom') {
                const le = Buffer.from(xml, 'utf16le');
                const be = Buffer.alloc(le.length);

                for (let i = 0; i < le.length; i += 2) {
                    be[i] = le[i + 1]!;
                    be[i + 1] = le[i]!;
                }

                return Buffer.concat([Buffer.from([0xFE, 0xFF]), be]);
            }

            if (kind === 'latin1') return Buffer.from(xml, 'latin1');
            if (kind === 'utf16le-bad-utf8-decl') {
                const mismatched = xml.replace(/encoding="[^"]+"/, 'encoding="UTF-8"');

                return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(mismatched, 'utf16le')]);
            }

            return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(xml, 'utf16le'), Buffer.from([0x00])]);
        };

        const runEncodingProof = async (
            kind: 'utf8' | 'utf8-bom' | 'utf16le-bom' | 'utf16be-bom' | 'utf16le-nobom' | 'latin1' | 'utf16le-bad-utf8-decl' | 'utf16le-truncated',
            declEncoding: string | null,
        ) => {
            const root = mkdtempSync(join(tmpdir(), `lad-a14-au13-${kind}-`));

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
                        run: 'node test/emit.mjs',
                        report: 'report.xml',
                    },
                }));
                writeFileSync(join(root, '.gitignore'), 'report.xml\n');
                writeFileSync(join(root, 'value.txt'), 'broken\n');
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':tada: Baseline');
                const start = git(root, 'rev-parse', 'HEAD');

                mkdirSync(join(root, 'test'), { recursive: true });
                writeFileSync(join(root, 'test', 'emit.mjs'), '// [R-17]\nexport const tag = "[R-17]";\n');
                writeFileSync(join(root, 'value.txt'), 'fixed\n');
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':sparkles: Fix and tag R-17');

                const decl = declEncoding === null ? '' : `<?xml version="1.0" encoding="${declEncoding}"?>`;
                const nameText = kind === 'latin1' ? '[R-17] caf\u00E9 holds' : '[R-17] holds';
                const passXml = `${decl}<testsuite tests="1" failures="0"><testcase classname="audit" name="${nameText}"/></testsuite>`;
                const failXml = `${decl}<testsuite tests="1" failures="1"><testcase classname="audit" name="${nameText}"><failure type="AssertionError" message="expected fixed">AssertionError: expected fixed</failure></testcase></testsuite>`;

                const doc: PunchList = {
                    schemaVersion: 1,
                    id: 'enc-a14',
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'Encoding proof',
                    goal: 'Decode valid XML encodings end-to-end.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    requirements: [{ id: 'R-17', summary: 'Encoding parity', status: 'covered' }],
                    tasks: [{
                        id: 'fix',
                        title: 'Fix',
                        mode: 'BUG_FIX',
                        allowed: 'code',
                        covers: ['R-17'],
                        proveFirst: true,
                        goal: 'Fix.',
                        steps: ['Fix.'],
                        outcomes: ['Fixed.'],
                        checks: ['true'],
                    }],
                };

                return await proofChecks({
                    git: new Git(root),
                    root,
                    config: loadRepositoryConfig(root),
                    punchList: doc,
                    task: doc.tasks[0]!,
                    run: {
                        id: 'fix',
                        profile: 'anthropic-opus-5.5',
                        status: 'running',
                        sessionId: 's1',
                        startCommit: start,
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
                    log: () => {},
                    runCommand: async (_cmd, cwd) => {
                        const isFixed = git(cwd, 'show', 'HEAD:value.txt').trim() === 'fixed';
                        const bytes = encodeXml(isFixed ? passXml : failXml, kind);

                        writeFileSync(join(cwd, 'report.xml'), bytes);

                        return {
                            invocationId: 'enc-run',
                            exitCode: isFixed ? 0 : 1,
                            stdout: '',
                            stderr: '',
                            output: '',
                            timedOut: false,
                            truncated: false,
                            signal: null,
                            cleanupConfirmed: true,
                        };
                    },
                }, start);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        };

        for (const [kind, decl] of [
            ['utf8', 'UTF-8'],
            ['utf8-bom', 'UTF-8'],
            ['utf16le-bom', 'UTF-16'],
            ['utf16le-bom', 'UTF-16LE'],
            ['utf16le-bom', null],
            ['utf16be-bom', 'UTF-16'],
            ['utf16le-nobom', 'UTF-16'],
            ['latin1', 'ISO-8859-1'],
        ] as const) {
            const res = await runEncodingProof(kind, decl);

            assert.deepEqual(res.failures, [], `${kind} (decl=${decl ?? 'none'}): valid encoded JUnit report must earn proof credit (got ${JSON.stringify(res.failures)})`);
            assert.equal(res.proofs[0]?.onStartCommit, 'failed', `${kind}: baseline assertion failure must be observed`);
        }

        // Negative controls: mismatched declaration or truncated UTF-16 must fail closed!
        for (const [kind, decl] of [
            ['utf16le-bad-utf8-decl', 'UTF-16'],
            ['utf16le-truncated', 'UTF-16'],
        ] as const) {
            const res = await runEncodingProof(kind, decl);

            assert.ok(res.failures.length > 0, `${kind}: malformed encoding must be rejected`);
        }
    });

    it('drops foreign qualified references while preserving valid local bare references across scorecard, originChain, tailSection, and taskPrompt (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a14-au38-'));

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

            const c1 = commitStep('root\n', ':bug: Fix ROOT-1');
            const c2 = commitStep('left\n', ':bug: Fix LEFT-1');
            const c3 = commitStep('second\n', ':bug: Fix F-1 in reconcile-second');

            const doc: PunchList = {
                schemaVersion: 1,
                id: 'batch.v2',
                kind: 'bugfix',
                after: 'hold',
                title: 'Mixed local and foreign historical origins',
                goal: 'Attribute mixed local bare + foreign qualified references consistently across all five consumers.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'source-root', title: 'Root', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'Root.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'source-left', title: 'Left', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'Left.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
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
            const foreignRunId = '20261118-999999';

            const makeLegacyTask = (
                id: string,
                startCommit: string,
                endCommit: string,
                finding?: { id: string; title: string; fixed: boolean },
                legacyOrigin?: { finding: string; introducedBy: string; inFixOf: string[]; commit?: string | null },
            ): PunchListRun['tasks'][number] => ({
                id,
                profile: id === 'inspect' ? 'openai-gpt-6.2-astra' : 'anthropic-opus-5.5',
                status: id === 'repair' ? 'pending' : 'done',
                sessionId: null,
                startCommit,
                endCommit,
                rounds: 0,
                turns: id === 'repair' ? 0 : 1,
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
                        commit: legacyOrigin.commit ?? null,
                        introducedBy: legacyOrigin.introducedBy,
                        inFixOf: legacyOrigin.inFixOf,
                        missedBy: [],
                    }],
                }),
            });

            const variants = [
                {
                    label: 'local-bare-plus-foreign-colon',
                    title: `Regression in LEFT-1 and ${foreignRunId}/2/reconcile-second#1:finding:F-1`,
                },
                {
                    label: 'local-bare-plus-foreign-slash',
                    title: `Regression in LEFT-1 and ${foreignRunId}/2/batch.v2/reconcile-second/F-1#a1`,
                },
                {
                    label: 'foreign-colon-then-local-bare',
                    title: `Regression in ${foreignRunId}/2/reconcile-second#1:F-1 and LEFT-1`,
                },
                {
                    label: 'local-bare-plus-wrong-occurrence',
                    title: `Regression in LEFT-1 and ${runId}/9/reconcile-second#1:finding:F-1`,
                },
            ] as const;

            for (const [idx, variant] of variants.entries()) {
                const store = new RunStore(root, `${runId}-mix-${idx}`);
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
                            makeLegacyTask('source-root', c0, c1, { id: 'ROOT-1', title: 'Root bug', fixed: true }),
                            makeLegacyTask('source-left', c1, c2, { id: 'LEFT-1', title: 'Regression in ROOT-1', fixed: true }, { finding: 'LEFT-1', introducedBy: 'source-root', inFixOf: ['ROOT-1'] }),
                            makeLegacyTask('reconcile-second', c2, c3, { id: 'F-1', title: 'Second fix', fixed: true }),
                            makeLegacyTask(
                                'inspect',
                                c3,
                                c3,
                                { id: 'A-1', title: variant.title, fixed: false },
                                // Pre-Wave `develop` ignored the foreign qualifier and cached `reconcile-second` + both IDs!
                                { finding: 'A-1', introducedBy: 'reconcile-second', inFixOf: ['LEFT-1', 'F-1'] },
                            ),
                            makeLegacyTask('repair', c3, c3),
                        ],
                    }],
                };

                store.save(state);
                const loaded = store.load();
                const run = loaded.punchLists[0]!;
                const inspectFinding = run.tasks[3]!.result!.findings[0]!;

                // 1. Fresh `findingOrigins`: selects `source-left` and ONLY `['LEFT-1']`.
                const fresh = findingOrigins(repoGit, doc, run, 'inspect', [inspectFinding], c0, loaded.runId);

                assert.equal(fresh[0]?.introducedBy, 'source-left', `${variant.label}: fresh findingOrigins must select source-left`);
                assert.deepEqual(fresh[0]?.inFixOf, ['LEFT-1'], `${variant.label}: fresh findingOrigins must keep only LEFT-1`);

                // 2. `originChain`: preserves local parent chain `ROOT-1 -> LEFT-1 -> A-1`!
                assert.deepEqual(
                    originChain(run, 'A-1', 'inspect', 1, loaded.runId),
                    ['ROOT-1', 'LEFT-1', 'A-1'],
                    `${variant.label}: originChain must preserve local parent LEFT-1`,
                );

                // 3. `buildScorecard`: reports `introducedBy: 'source-left'`, `inFixOf: ['LEFT-1']`, and chain `['ROOT-1', 'LEFT-1', 'A-1']`.
                const card = buildScorecard(loaded, [], [], false);
                const inspectOrigin = card.origins.find((o) => o.reportedBy === 'inspect');

                assert.equal(inspectOrigin?.introducedBy, 'source-left', `${variant.label}: scorecard must report source-left`);
                assert.deepEqual(inspectOrigin?.inFixOf, ['LEFT-1'], `${variant.label}: scorecard must keep only LEFT-1`);
                assert.deepEqual(inspectOrigin?.chain, ['ROOT-1', 'LEFT-1', 'A-1'], `${variant.label}: scorecard chain must be ROOT-1 -> LEFT-1 -> A-1`);

                // 4. `tailSection`: names `LEFT-1 (task source-left)` and NOT `reconcile-second` or `F-1`.
                const tail = tailSection(doc, run, doc.tasks[4]!, config.risk).join('\n');

                assert.ok(tail.includes('It is a defect of the fix for LEFT-1 (task source-left)'), `${variant.label}: tailSection must name LEFT-1 and source-left`);
                assert.ok(tail.includes('ROOT-1, then LEFT-1, then A-1'), `${variant.label}: tailSection must emit full local chain`);
                assert.equal(tail.includes('task reconcile-second'), false, `${variant.label}: tailSection must not name reconcile-second`);

                // 5. `taskPrompt`: names `LEFT-1 (task source-left)` and NOT `reconcile-second` or `F-1`.
                const prompt = taskPrompt(doc, doc.tasks[4]!, run, config, root);

                assert.ok(prompt.includes('It is a defect of the fix for LEFT-1 (task source-left)'), `${variant.label}: taskPrompt must name LEFT-1 and source-left`);
                assert.ok(prompt.includes('ROOT-1, then LEFT-1, then A-1'), `${variant.label}: taskPrompt must emit full local chain`);
                assert.equal(prompt.includes('task reconcile-second'), false, `${variant.label}: taskPrompt must not name reconcile-second`);
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });
});
