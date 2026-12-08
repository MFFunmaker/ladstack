import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseJUnitReport, proofChecks } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver, TurnOutcome, TurnRequest } from '../src/drivers/driver.ts';
import { extendRun } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { findingOrigins, isForeignRunOrigin, originChain } from '../src/origins.ts';
import { cleanGitEnv, requireRepositoryLease } from '../src/ownership.ts';
import { tailSection, taskPrompt } from '../src/prompt.ts';
import { publish, receiptRefFor } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard } from '../src/report.ts';
import type { TaskResult } from '../src/result.ts';
import { drive, partitionRareCriticalQuestions } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState } from '../src/state.ts';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env: cleanGitEnv(), encoding: 'utf8' }).trim();
}

function setExtendedAccessAcl(absPath: string): boolean {
    if (process.platform !== 'linux') return false;

    const py = [
        'import os, struct, sys',
        'p = sys.argv[1]',
        // POSIX ACL v2: USER_OBJ(rw-), USER(uid=4,r--), GROUP_OBJ(r--), MASK(r--), OTHER(r--)
        'acl = struct.pack("<I" + "HHI"*5, 2, 1, 6, 0xFFFFFFFF, 2, 4, 4, 4, 4, 0xFFFFFFFF, 16, 4, 0xFFFFFFFF, 32, 4, 0xFFFFFFFF)',
        'os.setxattr(p, "system.posix_acl_access", acl)',
    ].join('\n');
    const res = spawnSync('python3', ['-c', py, absPath], { encoding: 'utf8' });

    return res.status === 0;
}

describe('Closing Audit 15 standalone regression witnesses', () => {
    it('mirrors surviving tracked file access ACLs and setgid directory GID inheritance in pretested publication (AU-11)', async () => {
        if (process.platform !== 'linux') return;

        const prevXdg = process.env['XDG_STATE_HOME'];
        const baseDir = mkdtempSync(join(tmpdir(), 'lad-a15-au11-'));

        try {
            const xdgHome = join(baseDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const makeRepo = (name: string, relDir: string, gateCmd: string) => {
                const root = join(baseDir, name);

                mkdirSync(join(root, relDir), { recursive: true });
                git(root, 'init', '--quiet', '-b', 'develop');
                git(root, 'config', 'user.name', 'Test User');
                git(root, 'config', 'user.email', 'test@example.com');

                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                    defaultProfile: 'anthropic-opus-5.5',
                    gate: [gateCmd],
                }));
                writeFileSync(join(root, relDir, 'anchor.txt'), 'anchor\n');
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':tada: Seed repo');
                const baseOid = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', '-c', 'bugfix/au11');
                writeFileSync(join(root, relDir, 'child.txt'), 'child\n');
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':sparkles: Add child');
                const topicOid = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', 'develop');
                chmodSync(root, 0o755);
                chmodSync(join(root, relDir), 0o755);

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `au11-${name}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
                    kind: 'bugfix',
                    after: 'merge',
                    title: 'Surviving ACL and setgid GID parity',
                    goal: 'Add child under surviving directory.',
                    authority: [{ path: 'ladstack.json', governs: 'repo config' }],
                    tasks: [{
                        id: 'add-child',
                        title: 'Add child',
                        mode: 'BUG_FIX',
                        goal: 'Add child.',
                        allowed: 'code',
                        steps: ['Add child.'],
                        outcomes: ['Child added.'],
                        checks: ['true'],
                    }],
                };
                const listFile = join(baseDir, `${name}.json`);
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
                        id: list.id,
                        occurrence: 0,
                        file: listFile,
                        digest,
                        branch: 'bugfix/au11',
                        base: 'develop',
                        after: 'merge',
                        status: 'running',
                        tasks: [{
                            id: 'add-child',
                            profile: 'anthropic-opus-5.5',
                            status: 'done',
                            attempt: 1,
                            startCommit: baseOid,
                            endCommit: topicOid,
                            turns: 1,
                            rounds: 0,
                            sessionId: 's1',
                            result: {
                                status: 'done',
                                summary: 'Added child.',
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

                return { root, store, state, baseOid, topicOid, list };
            };

            const runPub = async (repo: ReturnType<typeof makeRepo>) => {
                const config = loadRepositoryConfig(repo.root);
                const lease = requireRepositoryLease(repo.root);
                const context: RunContext = {
                    root: repo.root,
                    git: new Git(repo.root),
                    config,
                    store: repo.store,
                    drivers: {},
                    print: () => undefined,
                    interrupted: false,
                    lease,
                };

                try {
                    return await publish(lease, context, {
                        state: repo.state,
                        run: repo.state.punchLists[0]!,
                        occurrence: 0,
                        punchList: repo.list,
                        by: 'runner',
                        deleteTopic: false,
                        skipRest: false,
                        unresolvedCritical: [],
                    });
                } finally {
                    lease.release();
                }
            };

            // 1. Surviving tracked files carrying extended `system.posix_acl_access` across app/, vendor/, node_modules/.
            for (const relDir of ['app', 'vendor', 'node_modules']) {
                const anchorPath = `${relDir}/anchor.txt`;
                const assertNoAclGate = `python3 -c "import os,sys\ntry:\n os.getxattr('${anchorPath}','system.posix_acl_access')\n sys.exit(1)\nexcept OSError:\n sys.exit(0)"`;
                const rejectRepo = makeRepo(`acl-reject-${relDir}`, relDir, assertNoAclGate);

                assert.equal(setExtendedAccessAcl(join(rejectRepo.root, anchorPath)), true);

                const rejectRes = await runPub(rejectRepo);

                assert.equal(rejectRes.outcome, 'gate-failed', `${anchorPath}: gate asserting absence of surviving access ACL must fail during pretesting (got ${rejectRes.outcome}: ${rejectRes.message ?? ''})`);
                assert.equal(git(rejectRepo.root, 'rev-parse', 'develop'), rejectRepo.baseOid, `${anchorPath}: develop must stay at base`);
                if (rejectRes.publication !== null) {
                    assert.equal(new Git(rejectRepo.root).resolveExactRef(receiptRefFor(rejectRes.publication.id)), null);
                }

                // Reciprocal positive control: gate requiring the surviving access ACL must publish and also pass on installed checkout.
                const assertHasAclGate = `python3 -c "import os,sys\ntry:\n x=os.getxattr('${anchorPath}','system.posix_acl_access')\n sys.exit(0 if len(x)>28 else 1)\nexcept OSError:\n sys.exit(1)"`;
                const acceptRepo = makeRepo(`acl-accept-${relDir}`, relDir, assertHasAclGate);

                assert.equal(setExtendedAccessAcl(join(acceptRepo.root, anchorPath)), true);

                const acceptRes = await runPub(acceptRepo);

                assert.equal(acceptRes.outcome, 'published', `${anchorPath}: gate matching surviving access ACL must publish (got ${acceptRes.outcome}: ${acceptRes.message ?? ''})`);
                const installedCheck = spawnSync('sh', ['-c', assertHasAclGate], { cwd: acceptRepo.root, encoding: 'utf8' });

                assert.equal(installedCheck.status, 0, `${anchorPath}: identical gate must pass on installed checkout`);
            }

            // 2. Surviving setgid directory (and worktree root) owned by a secondary supplementary GID.
            const egid = typeof process.getegid === 'function' ? process.getegid() : null;
            const groups = typeof process.getgroups === 'function' ? process.getgroups() : [];
            const altGid = egid === null ? undefined : groups.find((g) => g !== egid && g !== 65534);

            if (egid !== null && altGid !== undefined) {
                for (const relDir of ['app', 'vendor', 'node_modules']) {
                    const wrongGidGate = `test "$(stat -c %g ${relDir}/child.txt)" = "${egid}"`;
                    const rejectRepo = makeRepo(`gid-reject-${relDir}`, relDir, wrongGidGate);

                    chownSync(join(rejectRepo.root, relDir), -1, altGid);
                    chmodSync(join(rejectRepo.root, relDir), 0o2755);

                    const rejectRes = await runPub(rejectRepo);

                    assert.equal(rejectRes.outcome, 'gate-failed', `${relDir}: gate expecting egid ${egid} must fail when surviving setgid dir has gid ${altGid} (got ${rejectRes.outcome}: ${rejectRes.message ?? ''})`);
                    assert.equal(git(rejectRepo.root, 'rev-parse', 'develop'), rejectRepo.baseOid);

                    const rightGidGate: string = `test "$(stat -c %g ${relDir}/child.txt)" != "${egid}"`;
                    const acceptRepo = makeRepo(`gid-accept-${relDir}`, relDir, rightGidGate);

                    chownSync(join(acceptRepo.root, relDir), -1, altGid);
                    chmodSync(join(acceptRepo.root, relDir), 0o2755);

                    const acceptRes = await runPub(acceptRepo);

                    assert.equal(acceptRes.outcome, 'published', `${relDir}: gate matching inherited non-egid group ${altGid} must publish (got ${acceptRes.outcome}: ${acceptRes.message ?? ''})`);
                    assert.equal(statSync(join(acceptRepo.root, relDir, 'child.txt')).gid, altGid);
                    assert.equal(existsSync(join(acceptRepo.root, relDir, 'child.txt')), true);
                    assert.equal(spawnSync('sh', ['-c', rightGidGate], { cwd: acceptRepo.root, encoding: 'utf8' }).status, 0);
                }

                // Also test worktree root itself setgid with secondary GID creating a brand-new directory + child.
                const rootWrongGate = `test "$(stat -c %g fresh/child.txt)" = "${egid}"`;
                const rootReject = makeRepo('gid-root-reject', 'app', rootWrongGate);

                git(rootReject.root, 'switch', '--quiet', 'bugfix/au11');
                mkdirSync(join(rootReject.root, 'fresh'), { recursive: true });
                writeFileSync(join(rootReject.root, 'fresh', 'child.txt'), 'fresh\n');
                git(rootReject.root, 'add', '--all');
                git(rootReject.root, 'commit', '--quiet', '-m', ':sparkles: Add fresh dir');
                rootReject.state.punchLists[0]!.tasks[0]!.endCommit = git(rootReject.root, 'rev-parse', 'HEAD');
                git(rootReject.root, 'switch', '--quiet', 'develop');
                chownSync(rootReject.root, -1, altGid);
                chmodSync(rootReject.root, 0o2755);

                const rootRejectRes = await runPub(rootReject);

                assert.equal(rootRejectRes.outcome, 'gate-failed', `root setgid secondary GID must propagate into newly created fresh/child.txt (got ${rootRejectRes.outcome}: ${rootRejectRes.message ?? ''})`);
                assert.equal(git(rootReject.root, 'rev-parse', 'develop'), rootReject.baseOid);
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;

            rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it('blocks active-voice owner delegation riders while parking possessive client release and CPU/instruction-cache triggers in direct routing and live drive (AU-10)', async () => {
        const rareFinding: TaskResult['findings'][number] = {
            id: 'F-2',
            title: 'Stale reads under transient fault',
            fixed: false,
            severity: 'critical',
            likelihood: 'rare',
            confidence: 'confirmed',
            lens: 'SECURITY',
            location: 'tracked.txt:1',
        };
        const cases: { label: string; question: string; expectParked: boolean }[] = [
            // Must BLOCK (active-voice delegation / owner / manager / governance riders):
            {
                label: 'as-project-owner-requests',
                question: 'For F-2, should we accept the risk of stale reads as the project owner requests?',
                expectParked: false,
            },
            {
                label: 'as-product-manager-prefers',
                question: 'For F-2, should we accept the risk of stale reads as the product manager prefers?',
                expectParked: false,
            },
            {
                label: 'as-requested-bare',
                question: 'For F-2, should we accept the risk of stale reads as requested?',
                expectParked: false,
            },
            {
                label: 'because-repo-owner-asked',
                question: 'For F-2, should we accept the risk of stale reads because the repo owner asked?',
                expectParked: false,
            },
            {
                label: 'per-project-sponsor-instructions',
                question: 'For F-2, should we accept the risk of stale reads per the project sponsor\u2019s instructions?',
                expectParked: false,
            },
            // Must PARK (pure runtime triggers including possessive actor compounds & CPU/instruction cache events):
            {
                label: 'client-possessive-connection-released',
                question: 'For F-2, should we accept the risk of stale reads after the client\u2019s connection is released?',
                expectParked: true,
            },
            {
                label: 'instruction-cache-miss',
                question: 'For F-2, should we accept the risk of stale reads after an instruction cache miss?',
                expectParked: true,
            },
            {
                label: 'cpu-instruction-faults',
                question: 'For F-2, should we accept the risk of stale reads when a CPU instruction faults?',
                expectParked: true,
            },
            {
                label: 'lock-owner-releases-lease',
                question: 'For F-2, should we accept the risk of stale reads when the lock owner releases its lease?',
                expectParked: true,
            },
            {
                label: 'connection-pool-manager-restarts',
                question: 'For F-2, should we accept the risk of stale reads when the connection pool manager restarts?',
                expectParked: true,
            },
            {
                label: 'consumer-group-rebalance',
                question: 'For F-2, should we accept the risk of stale reads during a consumer group rebalance?',
                expectParked: true,
            },
        ];

        const baseRun: PunchListRun = {
            file: '/tmp/routing-a15.json',
            digest: 'b'.repeat(64),
            id: 'routing-a15',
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
                recommendation: null,
                recommended: null,
                findingRefs: ['F-2'],
                dispositionOnly: true,
            };
            const currentResult: TaskResult = {
                status: 'needs_input',
                summary: 'Found F-2.',
                steps: [],
                guidanceUsed: [],
                findings: [rareFinding],
                questions: [q],
                notes: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: null,
            };
            const partitioned = partitionRareCriticalQuestions([q], baseRun, currentResult, 'audit-1', { runId: 'run-a15', occurrence: 0, attempt: 1 });

            assert.equal(partitioned.parked.length, 0, `direct offline routing ${tc.label}: free-form prose must fail closed`);
            assert.equal(partitioned.blocking.length, 1, `direct offline routing ${tc.label}: free-form prose must block offline`);
        }

        // Live `drive()` parity for the 4 Audit 15 cases:
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a15-au10-'));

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
                cases[0]!, // as the project owner requests (block)
                cases[5]!, // after the client's connection is released (park)
                cases[6]!, // after an instruction cache miss (park)
                cases[7]!, // when a CPU instruction faults (park)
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
                                    summary: 'Found F-2.',
                                    findings: [{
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
                                    }],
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
                            name: 'audit15-stub',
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
                    assert.equal(t1!.status, 'done', `live drive ${tc.label}: task 1 must advance to done`);
                    assert.equal(t2!.status, 'done', `live drive ${tc.label}: task 2 must advance to done`);
                } else {
                    assert.equal(t1!.status, 'needs_input', `live drive ${tc.label}: delegation rider must stall task 1 in needs_input`);
                    assert.equal(t2!.status, 'pending', `live drive ${tc.label}: delegation rider must leave task 2 pending`);
                }
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;

            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('fails closed instead of dropping defaultProfile effort validation for implicit extendRun on colliding legacy runId clones (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a15-au34-'));

        try {
            const xdgA = join(workDir, 'xdg-a');
            const xdgB = join(workDir, 'xdg-b');
            const customStoreB = join(workDir, 'custom-store-b');
            const repoA = join(workDir, 'repo-a');
            const repoB = join(workDir, 'repo-b');

            mkdirSync(xdgA, { recursive: true });
            mkdirSync(xdgB, { recursive: true });
            mkdirSync(customStoreB, { recursive: true });
            mkdirSync(repoA, { recursive: true });

            git(repoA, 'init', '--quiet', '--initial-branch=develop');
            git(repoA, 'config', 'user.email', 'test@example.com');
            git(repoA, 'config', 'user.name', 'Test');
            writeFileSync(join(repoA, 'ladstack.json'), JSON.stringify({
                gate: ['true'],
                defaultProfile: 'anthropic-opus-5.5',
            }));
            writeFileSync(join(repoA, 'shared.txt'), 'v1\n');
            git(repoA, 'add', '--all');
            git(repoA, 'commit', '--quiet', '-m', ':tada: Seed repo');
            const baseOid = git(repoA, 'rev-parse', 'HEAD');

            writeFileSync(join(repoA, 'shared.txt'), 'v2\n');
            git(repoA, 'add', '--all');
            git(repoA, 'commit', '--quiet', '-m', ':sparkles: Advance shared commit');
            const taskOid = git(repoA, 'rev-parse', 'HEAD');

            git(workDir, 'clone', '--quiet', repoA, repoB);

            const legacyRunId = '20261127-000000';
            const makeBaseList = (id: string): PunchList => ({
                schemaVersion: 1,
                id,
                kind: 'bugfix',
                after: 'hold',
                title: 'Profile effort validation',
                goal: 'Check inherited defaultProfile effort validation.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{
                    id: 'first',
                    title: 'First task',
                    mode: 'NOTES_REVIEW',
                    allowed: 'read-only',
                    goal: 'Review.',
                    steps: ['Review.'],
                    outcomes: ['Done.'],
                }],
            });

            for (const listLoc of ['external', 'inside-a'] as const) {
                for (const storeLayout of ['alt-xdg', 'custom-store'] as const) {
                    const listId = `au34-${listLoc}-${storeLayout}`;
                    const baseList = makeBaseList(listId);
                    const baseText = JSON.stringify(baseList, null, 2);
                    const baseDigest = createHash('sha256').update(baseText).digest('hex');
                    const listFile = listLoc === 'external'
                        ? join(workDir, `${listId}.json`)
                        : join(repoA, `${listId}.json`);

                    writeFileSync(listFile, baseText);

                    const makeState = (repoRoot: string): RunState => ({
                        runId: legacyRunId,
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
                            runId: legacyRunId,
                            status: 'running',
                            tasks: [{
                                id: 'first',
                                profile: 'anthropic-opus-5.5',
                                status: 'done',
                                sessionId: 's1',
                                startCommit: baseOid,
                                endCommit: taskOid,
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

                    // Save sibling A in xdgA (active XDG_STATE_HOME during implicit extendRun).
                    process.env['XDG_STATE_HOME'] = xdgA;
                    const storeADir = join(xdgA, 'ladstack', `repo-a-${listLoc}-${storeLayout}`, legacyRunId);

                    mkdirSync(storeADir, { recursive: true });
                    const storeA = new RunStore(storeADir, legacyRunId);

                    storeA.save(makeState(repoA));

                    // Save sibling B in alternate XDG or custom store with the SAME legacy runId.
                    const storeBDir = storeLayout === 'alt-xdg'
                        ? join(xdgB, 'ladstack', `repo-b-${listLoc}-${storeLayout}`, legacyRunId)
                        : join(customStoreB, `${listLoc}-${storeLayout}`, legacyRunId);

                    mkdirSync(storeBDir, { recursive: true });
                    const storeB = new RunStore(storeBDir, legacyRunId);

                    storeB.save(makeState(repoB));

                    const makeExtended = (effort: 'ultra' | 'xhigh') => {
                        const doc: PunchList = {
                            ...baseList,
                            tasks: [
                                ...baseList.tasks,
                                {
                                    id: 'next',
                                    title: 'Follow-up review',
                                    mode: 'NOTES_REVIEW',
                                    allowed: 'read-only',
                                    effort,
                                    goal: 'Review follow-up.',
                                    steps: ['Review.'],
                                    outcomes: ['Done.'],
                                },
                            ],
                        };
                        const text = JSON.stringify(doc, null, 2);
                        const addedTask = {
                            id: 'next',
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
                        };

                        return { doc, text, addedTask };
                    };

                    const ultra = makeExtended('ultra');
                    const xhigh = makeExtended('xhigh');

                    // 1. Implicit `extendRun` on B's unprovenanced `structuredClone` MUST REJECT `ultra` without mutating B!
                    process.env['XDG_STATE_HOME'] = xdgA;
                    const loadedB = storeB.load()!;
                    const bClone = structuredClone(loadedB.punchLists[0]!);

                    assert.throws(
                        () => extendRun(bClone, ultra.text, [ultra.addedTask], [], { runningText: baseText }),
                        /cannot extend/i,
                        `${listLoc}/${storeLayout}: implicit extendRun on colliding legacy runId clone MUST reject unsupported effort ultra`,
                    );
                    assert.equal(bClone.digest, baseDigest, `${listLoc}/${storeLayout}: failed extendRun must not mutate digest`);
                    assert.equal(bClone.tasks.length, 1, `${listLoc}/${storeLayout}: failed extendRun must not append task`);

                    // 2. Also reject when XDG_STATE_HOME has NO matching repo at all (effort without explicit profile cannot drop ladstack.json check!).
                    const emptyXdg = join(workDir, 'xdg-empty');

                    mkdirSync(emptyXdg, { recursive: true });
                    process.env['XDG_STATE_HOME'] = emptyXdg;
                    const bCloneNoXdg = structuredClone(loadedB.punchLists[0]!);

                    assert.throws(
                        () => extendRun(bCloneNoXdg, ultra.text, [ultra.addedTask], [], { runningText: baseText }),
                        /cannot extend/i,
                        `${listLoc}/${storeLayout}: extendRun without resolved repository root must reject inherited-profile effort ultra`,
                    );

                    // 3. Explicit repositoryRoot and explicit storeDirectory reject `ultra` AND accept valid `xhigh`.
                    process.env['XDG_STATE_HOME'] = xdgA;
                    const bExplicitRepoBad = structuredClone(loadedB.punchLists[0]!);

                    assert.throws(
                        () => extendRun(bExplicitRepoBad, ultra.text, [ultra.addedTask], [], { repositoryRoot: repoB, runningText: baseText }),
                        /ultra|effort/i,
                    );
                    const bExplicitRepoOk = structuredClone(loadedB.punchLists[0]!);

                    extendRun(bExplicitRepoOk, xhigh.text, [xhigh.addedTask], [], { repositoryRoot: repoB, runningText: baseText });
                    assert.equal(bExplicitRepoOk.tasks.length, 2);

                    const bExplicitStoreOk = structuredClone(loadedB.punchLists[0]!);

                    extendRun(bExplicitStoreOk, xhigh.text, [xhigh.addedTask], [], { storeDirectory: storeB.directory, runningText: baseText });
                    assert.equal(bExplicitStoreOk.tasks.length, 2);
                }
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;

            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('rejects untagged sibling failures across JS/TS factory locals, object-member callbacks, bound callbacks, aliases, and regex literals after EOL comments (AU-12)', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a15-au12-'));

        try {
            const fixtures: { name: string; ext: 'mjs' | 'ts'; code: string }[] = [
                {
                    name: 'factory-local-js',
                    ext: 'mjs',
                    code: [
                        "import assert from 'node:assert/strict';",
                        "import { describe, it } from 'node:test';",
                        "import { ok } from '../src/flag.mjs';",
                        'const opts = { concurrency: false };',
                        'function makeSuite(kind) {',
                        '    return () => {',
                        "        it('rounds', () => {",
                        '            if (kind === 1) assert.equal(ok(), true);',
                        '            else assert.equal(1, 1);',
                        '        });',
                        '    };',
                        '}',
                        'const taxSuite = makeSuite(0);',
                        'const discountSuite = makeSuite(1);',
                        '// [R-17]',
                        "describe('Tax', opts, taxSuite);",
                        "describe('Discount', opts, discountSuite);",
                    ].join('\n'),
                },
                {
                    name: 'factory-local-ts',
                    ext: 'ts',
                    code: [
                        "import assert from 'node:assert/strict';",
                        "import { describe, it } from 'node:test';",
                        "import { ok } from '../src/flag.mjs';",
                        'const opts = { concurrency: false };',
                        'function makeSuite(kind: number): () => void {',
                        '    return () => {',
                        "        it('rounds', () => {",
                        '            if (kind === 1) assert.equal(ok(), true);',
                        '            else assert.equal(1, 1);',
                        '        });',
                        '    };',
                        '}',
                        'const taxSuite: () => void = makeSuite(0);',
                        'const discountSuite: () => void = makeSuite(1);',
                        '// [R-17]',
                        "describe('Tax', opts, taxSuite);",
                        "describe('Discount', opts, discountSuite);",
                    ].join('\n'),
                },
                {
                    name: 'object-member-callback',
                    ext: 'mjs',
                    code: [
                        "import assert from 'node:assert/strict';",
                        "import { describe, it } from 'node:test';",
                        "import { ok } from '../src/flag.mjs';",
                        'const opts = { concurrency: false };',
                        'const suites = {',
                        '    tax: () => {',
                        "        it('rounds', () => { assert.equal(1, 1); });",
                        '    },',
                        '    discount() {',
                        "        it('rounds', () => { assert.equal(ok(), true); });",
                        '    },',
                        '};',
                        '// [R-17]',
                        "describe('Tax', opts, suites.tax);",
                        "describe('Discount', opts, suites.discount);",
                    ].join('\n'),
                },
                {
                    name: 'bound-callback',
                    ext: 'mjs',
                    code: [
                        "import assert from 'node:assert/strict';",
                        "import { describe, it } from 'node:test';",
                        "import { ok } from '../src/flag.mjs';",
                        'const opts = { concurrency: false };',
                        'function runSuite(kind) {',
                        "    it('rounds', () => {",
                        '        if (kind === 1) assert.equal(ok(), true);',
                        '        else assert.equal(1, 1);',
                        '    });',
                        '}',
                        'const boundTax = runSuite.bind(null, 0);',
                        '// [R-17]',
                        "describe('Tax', opts, boundTax);",
                        "describe('Discount', opts, runSuite.bind(null, 1));",
                    ].join('\n'),
                },
                {
                    name: 'callback-alias',
                    ext: 'mjs',
                    code: [
                        "import assert from 'node:assert/strict';",
                        "import { describe, it } from 'node:test';",
                        "import { ok } from '../src/flag.mjs';",
                        'const opts = { concurrency: false };',
                        'const baseTax = () => { it(\'rounds\', () => { assert.equal(1, 1); }); };',
                        'const baseDiscount = () => { it(\'rounds\', () => { assert.equal(ok(), true); }); };',
                        'const aliasTax = baseTax;',
                        'const aliasDiscount = baseDiscount;',
                        '// [R-17]',
                        "describe('Tax', opts, aliasTax);",
                        "describe('Discount', opts, aliasDiscount);",
                    ].join('\n'),
                },
                {
                    name: 'regex-after-eol-comment',
                    ext: 'mjs',
                    code: [
                        "import assert from 'node:assert/strict';",
                        "import { describe, it } from 'node:test';",
                        "import { ok } from '../src/flag.mjs';",
                        '// [R-17]',
                        "describe('Tax', () => {",
                        '    const x = 1; // keep brace balanced',
                        '    /\\{/.test("a");',
                        "    it('rounds', () => { assert.equal(1, 1); });",
                        '});',
                        "describe('Discount', () => {",
                        "    it('rounds', () => { assert.equal(ok(), true); });",
                        '});',
                    ].join('\n'),
                },
            ];

            const runProofTrial = async (
                name: string,
                ext: 'mjs' | 'ts',
                code: string,
                baselineFlag: boolean,
            ) => {
                const repo = join(workDir, name);

                mkdirSync(join(repo, 'src'), { recursive: true });
                mkdirSync(join(repo, 'test'), { recursive: true });
                git(repo, 'init', '--quiet', '--initial-branch=develop');
                git(repo, 'config', 'user.email', 'test@example.com');
                git(repo, 'config', 'user.name', 'Test');

                const testRel = `test/round.${ext}`;

                writeFileSync(join(repo, '.gitignore'), 'junit.xml\n');
                writeFileSync(join(repo, 'src/flag.mjs'), `export const ok = () => ${baselineFlag};\n`);
                writeFileSync(join(repo, 'ladstack.json'), JSON.stringify({
                    defaultProfile: 'anthropic-opus-5.5',
                    gate: ['true'],
                    requirementTests: {
                        paths: ['test'],
                        tag: '\\[{id}\\]',
                        run: `env -u NODE_TEST_CONTEXT ${JSON.stringify(process.execPath)} --disable-warning=ExperimentalWarning --test --test-reporter=junit --test-reporter-destination=junit.xml ${testRel}`,
                        report: 'junit.xml',
                    },
                }));
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':tada: Baseline');
                const startOid = git(repo, 'rev-parse', 'HEAD');

                writeFileSync(join(repo, testRel), `${code}\n`);
                writeFileSync(join(repo, 'src/flag.mjs'), 'export const ok = () => true;\n');
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':bug: Add test and fix');

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `au12-${name}`,
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'AU-12 proof attribution',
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
                const result = await runProofTrial(fx.name, fx.ext, fx.code, false);

                assert.ok(
                    result.failures.length > 0,
                    `${fx.name}: untagged Discount/rounds baseline failure MUST NOT credit R-17 (proofs=${JSON.stringify(result.proofs)})`,
                );
                assert.equal(
                    result.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'),
                    false,
                    `${fx.name}: R-17 must not receive onStartCommit=failed proof credit`,
                );
            }

            // Reciprocal positive control: when tagged Tax/rounds genuinely fails on baseline and passes on candidate, R-17 IS credited!
            const posCode = [
                "import assert from 'node:assert/strict';",
                "import { describe, it } from 'node:test';",
                "import { ok } from '../src/flag.mjs';",
                'const opts = { concurrency: false };',
                'function makeSuite(kind: number): () => void {',
                '    return () => {',
                "        it('rounds', () => {",
                '            if (kind === 0) assert.equal(ok(), true);',
                '            else assert.equal(1, 1);',
                '        });',
                '    };',
                '}',
                'const taxSuite: () => void = makeSuite(0);',
                'const discountSuite: () => void = makeSuite(1);',
                '// [R-17]',
                "describe('Tax', opts, taxSuite);",
                "describe('Discount', opts, discountSuite);",
            ].join('\n');
            const pos = await runProofTrial('factory-positive', 'ts', posCode, false);

            assert.deepEqual(pos.failures, [], `factory-positive: genuine Tax/rounds failure must credit R-17 (failures=${JSON.stringify(pos.failures)})`);
            assert.equal(pos.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('parses arbitrarily padded XML declarations accurately in parseJUnitReport and end-to-end proofChecks (AU-13)', async () => {
        const pads = [220, 250, 256, 320, 1024];

        for (const pad of pads) {
            const spaces = ' '.repeat(pad);
            const unknownXml = Buffer.from(
                `<?xml version="1.0"${spaces}encoding="X-Fictional"?><testsuite tests="1" failures="0"><testcase classname="c" name="R-17"/></testsuite>`,
                'latin1',
            );
            const badAsciiXml = Buffer.from(
                `<?xml version="1.0"${spaces}encoding="US-ASCII"?><testsuite tests="1" failures="0"><testcase classname="c" name="caf\u00E9 R-17"/></testsuite>`,
                'latin1',
            );
            const validLatin1Xml = Buffer.from(
                `<?xml version="1.0"${spaces}encoding="ISO-8859-1"?><testsuite tests="1" failures="0"><testcase classname="c" name="caf\u00E9 R-17"/></testsuite>`,
                'latin1',
            );

            assert.equal(parseJUnitReport(unknownXml).valid, false, `pad=${pad}: unknown X-Fictional encoding must be rejected`);
            assert.equal(parseJUnitReport(badAsciiXml).valid, false, `pad=${pad}: non-ASCII byte in US-ASCII must be rejected`);

            const parsedLatin1 = parseJUnitReport(validLatin1Xml);

            assert.equal(parsedLatin1.valid, true, `pad=${pad}: valid ISO-8859-1 report must be accepted (${parsedLatin1.reason ?? ''})`);
            assert.equal(parsedLatin1.cases[0]?.name, 'café R-17');
        }

        // End-to-end `proofChecks` verification with 256-space padded XML declarations:
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a15-au13-'));

        try {
            const runPaddedProof = async (label: string, declEnc: string, useNonAscii: boolean) => {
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

                const nameExpr = useNonAscii ? 'caf\\u00E9 R-17' : 'R-17';

                writeFileSync(join(repo, 'test/emit.mjs'), [
                    "import { readFileSync, writeFileSync } from 'node:fs';",
                    "const ok = readFileSync('flag.txt', 'utf8').trim() === '1';",
                    "const pad = ' '.repeat(260);",
                    `const xml = '<?xml version="1.0"' + pad + 'encoding="${declEnc}"?><testsuite tests="1" failures="' + (ok ? 0 : 1) + '"><testcase classname="c" name="${nameExpr}">' + (ok ? '' : '<failure type="AssertionError">AssertionError</failure>') + '</testcase></testsuite>';`,
                    "writeFileSync('junit.xml', Buffer.from(xml, 'latin1'));",
                    'process.exit(ok ? 0 : 1);',
                ].join('\n'));
                writeFileSync(join(repo, 'flag.txt'), '1\n');
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':sparkles: Emit padded XML');

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `au13-${label}`,
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'Padded XMLDecl proof',
                    goal: 'Verify padded XMLDecl encoding enforcement.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    requirements: [{ id: 'R-17', summary: 'Padded XMLDecl', status: 'covered' }],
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

            const unknownRes = await runPaddedProof('unknown-enc', 'X-Fictional', false);

            assert.ok(unknownRes.failures.length > 0, 'padded X-Fictional encoding must fail proofChecks');
            assert.equal(unknownRes.proofs.length, 0);

            const asciiRes = await runPaddedProof('bad-ascii', 'US-ASCII', true);

            assert.ok(asciiRes.failures.length > 0, 'padded US-ASCII with non-ASCII byte must fail proofChecks');
            assert.equal(asciiRes.proofs.length, 0);

            const latin1Res = await runPaddedProof('valid-latin1', 'ISO-8859-1', true);

            assert.deepEqual(latin1Res.failures, [], `padded ISO-8859-1 with café must earn proof credit (failures=${JSON.stringify(latin1Res.failures)})`);
            assert.equal(latin1Res.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('strips polluted foreign/invalid qualified IDs from commit-backed cached origins across all five historical consumers when the same task fixed both IDs in separate commits (AU-38)', () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a15-au38-'));

        try {
            const repo = join(workDir, 'repo');

            mkdirSync(repo, { recursive: true });
            git(repo, 'init', '--quiet', '--initial-branch=develop');
            git(repo, 'config', 'user.email', 'test@example.com');
            git(repo, 'config', 'user.name', 'Test');
            writeFileSync(join(repo, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
            writeFileSync(join(repo, 'left.ts'), 'export const left = 1;\n');
            writeFileSync(join(repo, 'right.ts'), 'export const right = 1;\n');
            git(repo, 'add', '--all');
            git(repo, 'commit', '--quiet', '-m', ':tada: Seed repo');
            const fixStart = git(repo, 'rev-parse', 'HEAD');

            // One task (`reconcile`) fixes LEFT-1 in commit 1 and F-1 in commit 2.
            writeFileSync(join(repo, 'left.ts'), 'export const left = 2;\n');
            git(repo, 'add', 'left.ts');
            git(repo, 'commit', '--quiet', '-m', ':bug: Fix LEFT-1 in left.ts');
            const leftCommit = git(repo, 'rev-parse', 'HEAD');

            writeFileSync(join(repo, 'right.ts'), 'export const right = 2;\n');
            git(repo, 'add', 'right.ts');
            git(repo, 'commit', '--quiet', '-m', ':bug: Fix F-1 in right.ts');
            const fixEnd = git(repo, 'rev-parse', 'HEAD');

            const repoGit = new Git(repo);
            const doc: PunchList = {
                schemaVersion: 1,
                id: 'au38-list',
                kind: 'bugfix',
                after: 'hold',
                title: 'Commit-backed mixed origin normalization',
                goal: 'Ensure cached commit-backed origins match fresh attribution.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'reconcile', title: 'Reconcile', mode: 'REMEDIATION', allowed: 'code', goal: 'Fix.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
                    { id: 'audit-1', title: 'Audit', mode: 'CLOSING_AUDIT', allowed: 'read-only', goal: 'Audit.', steps: ['Audit.'], outcomes: ['Audited.'] },
                    { id: 'fix-next', title: 'Next fix', mode: 'REMEDIATION', allowed: 'code', goal: 'Fix next.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
                ],
            };

            const variants: { label: string; badRef: string }[] = [
                { label: 'foreign-colon', badRef: 'foreign-run/0/reconcile:F-1' },
                { label: 'foreign-slash', badRef: 'foreign-run/0/au38-list/reconcile/F-1' },
                { label: 'wrong-occurrence', badRef: 'run-a15/9/reconcile:F-1' },
                { label: 'wrong-list', badRef: 'run-a15/0/other-list/reconcile/F-1' },
                { label: 'wrong-attempt', badRef: 'reconcile#9:F-1' },
                { label: 'later-task', badRef: 'fix-next:F-1' },
            ];

            for (const variant of variants) {
                const auditFinding = {
                    id: 'AUD-1',
                    title: `Regression after LEFT-1 (distinct from ${variant.badRef})`,
                    location: 'left.ts:1',
                    severity: 'high' as const,
                    likelihood: 'routine' as const,
                    confidence: 'confirmed' as const,
                    lens: 'SECURITY' as const,
                    conditions: `Touches left.ts:1; compare ${variant.badRef}`,
                    affects: 'left value',
                    trigger: 'call left',
                    fixed: false,
                    proofTest: null,
                };

                const baseTasks = [
                    {
                        id: 'reconcile',
                        profile: 'anthropic-opus-5.5',
                        status: 'done' as const,
                        sessionId: 's1',
                        startCommit: fixStart,
                        endCommit: fixEnd,
                        rounds: 0,
                        turns: 1,
                        attempt: 1,
                        result: {
                            status: 'done' as const,
                            summary: 'Fixed LEFT-1 and F-1.',
                            steps: [],
                            guidanceUsed: [],
                            findings: [
                                { id: 'LEFT-1', title: 'Left defect', location: 'left.ts:1', severity: 'high' as const, likelihood: 'routine' as const, confidence: 'confirmed' as const, lens: 'SECURITY' as const, fixed: true },
                                { id: 'F-1', title: 'Right defect', location: 'right.ts:1', severity: 'high' as const, likelihood: 'routine' as const, confidence: 'confirmed' as const, lens: 'SECURITY' as const, fixed: true },
                            ],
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
                    },
                    {
                        id: 'audit-1',
                        profile: 'openai-gpt-6.2-astra',
                        status: 'done' as const,
                        sessionId: 's2',
                        startCommit: fixEnd,
                        endCommit: fixEnd,
                        rounds: 0,
                        turns: 1,
                        attempt: 1,
                        result: {
                            status: 'done' as const,
                            summary: 'Found AUD-1.',
                            steps: [],
                            guidanceUsed: [],
                            findings: [auditFinding],
                            questions: [],
                            notes: [],
                            dependenciesAdded: [],
                            commitMessage: null,
                            noChange: 'Read-only.',
                        },
                        questions: [],
                        runnerQuestion: false,
                        nextMessage: null,
                        failures: [],
                        approvedPackages: [],
                        pendingApproval: [],
                        reverify: false,
                    },
                    {
                        id: 'fix-next',
                        profile: 'google-gemini-4-neon',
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
                    },
                ];

                const runForFresh: PunchListRun = {
                    file: join(workDir, 'au38.json'),
                    digest: 'c'.repeat(64),
                    id: 'au38-list',
                    occurrence: 0,
                    runId: 'run-a15',
                    branch: 'develop',
                    base: 'develop',
                    after: 'hold',
                    status: 'running',
                    tasks: structuredClone(baseTasks),
                };

                const freshOrigins = findingOrigins(repoGit, doc, runForFresh, 'audit-1', [auditFinding], fixEnd, 'run-a15');

                assert.equal(freshOrigins.length, 1, `${variant.label}: fresh findingOrigins must return 1 origin`);
                assert.equal(freshOrigins[0]!.commit, leftCommit, `${variant.label}: fresh origin must blame leftCommit`);
                assert.deepEqual(freshOrigins[0]!.inFixOf, ['LEFT-1'], `${variant.label}: fresh origin must select ONLY LEFT-1`);

                // Pre-Wave `develop` cached commit-backed origin polluted with `F-1` from the invalid qualified ref:
                const pollutedOrigin = {
                    finding: 'AUD-1',
                    location: 'left.ts:1',
                    commit: leftCommit,
                    introducedBy: 'reconcile',
                    inFixOf: ['LEFT-1', 'F-1'],
                    missedBy: [],
                };
                const cachedRun: PunchListRun = {
                    ...structuredClone(runForFresh),
                    tasks: structuredClone(baseTasks),
                };

                cachedRun.tasks[1]!.origins = [pollutedOrigin];
                const freshRun: PunchListRun = {
                    ...structuredClone(runForFresh),
                    tasks: structuredClone(baseTasks),
                };

                freshRun.tasks[1]!.origins = freshOrigins;

                // 1. `isForeignRunOrigin`: must retain the mixed commit-backed origin (false).
                assert.equal(isForeignRunOrigin(cachedRun, cachedRun.tasks[1]!, pollutedOrigin, 'run-a15'), false, `${variant.label}: mixed commit-backed origin must be retained`);

                // 2. `originChain`: must preserve the `LEFT-1` parent identically to fresh attribution!
                assert.deepEqual(
                    originChain(cachedRun, 'AUD-1', 'audit-1', 1, 'run-a15'),
                    ['LEFT-1', 'AUD-1'],
                    `${variant.label}: cached originChain must retain LEFT-1 parent`,
                );

                // 3. `buildScorecard`: cached must equal fresh (only LEFT-1, never F-1).
                const cachedState: RunState = {
                    runId: 'run-a15',
                    repository: repo,
                    createdAt: new Date().toISOString(),
                    status: 'running',
                    reason: null,
                    revision: 1,
                    punchLists: [cachedRun],
                };
                const freshState: RunState = { ...cachedState, punchLists: [freshRun] };
                const cachedCard = buildScorecard(cachedState, [], [], false);
                const freshCard = buildScorecard(freshState, [], [], false);
                const cachedAuditOrigin = cachedCard.origins.find((o) => o.reportedBy === 'audit-1');
                const freshAuditOrigin = freshCard.origins.find((o) => o.reportedBy === 'audit-1');

                assert.deepEqual(cachedAuditOrigin, freshAuditOrigin, `${variant.label}: buildScorecard origin must match fresh`);
                assert.deepEqual(cachedAuditOrigin?.inFixOf, ['LEFT-1'], `${variant.label}: buildScorecard must keep ONLY LEFT-1`);
                assert.deepEqual(cachedAuditOrigin?.chain, ['LEFT-1', 'AUD-1'], `${variant.label}: buildScorecard chain must preserve LEFT-1`);

                // 4. `tailSection` (invokes `originLines`) & `taskPrompt`: cached must match fresh!
                const repoConfig = loadRepositoryConfig(repo);
                const cachedTail = tailSection(doc, cachedRun, doc.tasks[2]!, repoConfig.risk).join('\n');
                const freshTail = tailSection(doc, freshRun, doc.tasks[2]!, repoConfig.risk).join('\n');

                assert.equal(cachedTail, freshTail, `${variant.label}: tailSection/originLines must match fresh`);
                assert.ok(cachedTail.includes('LEFT-1'), `${variant.label}: tailSection must attribute LEFT-1`);
                assert.equal(cachedTail.includes('LEFT-1, F-1'), false, `${variant.label}: tailSection must not attribute F-1 to leftCommit`);

                const cachedPrompt = taskPrompt(doc, doc.tasks[2]!, cachedRun, repoConfig, repo);
                const freshPrompt = taskPrompt(doc, doc.tasks[2]!, freshRun, repoConfig, repo);

                assert.equal(cachedPrompt, freshPrompt, `${variant.label}: taskPrompt must match fresh`);
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
