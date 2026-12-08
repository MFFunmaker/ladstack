import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lchownSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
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

describe('Closing Audit 16 standalone regression witnesses', () => {
    it('mirrors surviving tracked symlink GID ownership and surviving hard-link inode equivalence across app, vendor, and node_modules (AU-11)', async () => {
        if (process.platform !== 'linux') return;

        const prevXdg = process.env['XDG_STATE_HOME'];
        const baseDir = mkdtempSync(join(tmpdir(), 'lad-a16-au11-'));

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
                writeFileSync(join(root, relDir, 'anchor'), 'anchor\n');
                writeFileSync(join(root, relDir, 'twin'), 'anchor\n');
                symlinkSync('anchor', join(root, relDir, 'current'));
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':tada: Seed repo');
                const baseOid = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', '-c', 'bugfix/au11-links');
                writeFileSync(join(root, relDir, 'child'), 'child\n');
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
                    title: 'Surviving symlink and hard-link parity',
                    goal: 'Add child alongside surviving symlink and hard link.',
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
                        branch: 'bugfix/au11-links',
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

            // 1. Surviving hard links (`test <dir>/anchor -ef <dir>/twin`) across app/, vendor/, node_modules/.
            for (const relDir of ['app', 'vendor', 'node_modules']) {
                const requireDifferentInode = `! test ${relDir}/anchor -ef ${relDir}/twin`;
                const rejectRepo = makeRepo(`hl-reject-${relDir}`, relDir, requireDifferentInode);

                unlinkSync(join(rejectRepo.root, relDir, 'twin'));
                linkSync(join(rejectRepo.root, relDir, 'anchor'), join(rejectRepo.root, relDir, 'twin'));

                const rejectRes = await runPub(rejectRepo);

                assert.equal(rejectRes.outcome, 'gate-failed', `${relDir}: gate assuming separate inodes must fail when anchor and twin are surviving hard links`);
                assert.equal(git(rejectRepo.root, 'rev-parse', 'develop'), rejectRepo.baseOid);
                if (rejectRes.publication !== null) {
                    assert.equal(new Git(rejectRepo.root).resolveExactRef(receiptRefFor(rejectRes.publication.id)), null);
                }

                const requireSameInode = `test ${relDir}/anchor -ef ${relDir}/twin`;
                const acceptRepo = makeRepo(`hl-accept-${relDir}`, relDir, requireSameInode);

                unlinkSync(join(acceptRepo.root, relDir, 'twin'));
                linkSync(join(acceptRepo.root, relDir, 'anchor'), join(acceptRepo.root, relDir, 'twin'));

                const acceptRes = await runPub(acceptRepo);

                assert.equal(acceptRes.outcome, 'published', `${relDir}: gate checking surviving hard-link equivalence must publish (got ${acceptRes.outcome}: ${acceptRes.message ?? ''})`);
                assert.equal(spawnSync('sh', ['-c', requireSameInode], { cwd: acceptRepo.root, encoding: 'utf8' }).status, 0);
            }

            // 2. Surviving tracked symlink owned by secondary GID across app/, vendor/, node_modules/.
            const egid = typeof process.getegid === 'function' ? process.getegid() : null;
            const groups = typeof process.getgroups === 'function' ? process.getgroups() : [];
            const altGid = egid === null ? undefined : groups.find((g) => g !== egid && g !== 65534);

            if (egid !== null && altGid !== undefined) {
                for (const relDir of ['app', 'vendor', 'node_modules']) {
                    const wrongSymGidGate: string = `test "$(stat -c %g ${relDir}/current)" = "${egid}"`;
                    const rejectRepo = makeRepo(`sym-reject-${relDir}`, relDir, wrongSymGidGate);

                    lchownSync(join(rejectRepo.root, relDir, 'current'), -1, altGid);

                    const rejectRes = await runPub(rejectRepo);

                    assert.equal(rejectRes.outcome, 'gate-failed', `${relDir}: gate expecting egid ${egid} on surviving symlink owned by ${altGid} must fail`);
                    assert.equal(git(rejectRepo.root, 'rev-parse', 'develop'), rejectRepo.baseOid);

                    const rightSymGidGate: string = `test "$(stat -c %g ${relDir}/current)" != "${egid}"`;
                    const acceptRepo = makeRepo(`sym-accept-${relDir}`, relDir, rightSymGidGate);

                    lchownSync(join(acceptRepo.root, relDir, 'current'), -1, altGid);

                    const acceptRes = await runPub(acceptRepo);

                    assert.equal(acceptRes.outcome, 'published', `${relDir}: gate matching surviving symlink non-egid group ${altGid} must publish (got ${acceptRes.outcome}: ${acceptRes.message ?? ''})`);
                    assert.equal(lstatSync(join(acceptRepo.root, relDir, 'current')).gid, altGid);
                    assert.equal(spawnSync('sh', ['-c', rightSymGidGate], { cwd: acceptRepo.root, encoding: 'utf8' }).status, 0);
                }
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;

            rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it('blocks project maintainer delegation riders while parking runtime as-clauses in direct routing and live drive (AU-10)', async () => {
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
            // Must BLOCK (delegation / maintainer / owner / intransitive client request):
            {
                label: 'as-project-maintainer-sees-fit',
                question: 'For F-2, should we accept the risk of stale reads as our project maintainer sees fit?',
                expectParked: false,
            },
            {
                label: 'as-project-owner-requests',
                question: 'For F-2, should we accept the risk of stale reads as the project owner requests?',
                expectParked: false,
            },
            {
                label: 'as-client-requests-intransitive',
                question: 'For F-2, should we accept the risk of stale reads as the client requests?',
                expectParked: false,
            },
            {
                label: 'as-architect-deems-appropriate',
                question: 'For F-2, should we accept the risk of stale reads as the architect deems appropriate?',
                expectParked: false,
            },
            // Must PARK (pure runtime `as`-clauses):
            {
                label: 'as-worker-requests-new-lease',
                question: 'For F-2, should we accept the risk of stale reads as the worker requests a new lease?',
                expectParked: true,
            },
            {
                label: 'as-thread-requests-lock',
                question: 'For F-2, should we accept the risk of stale reads as a thread requests a lock?',
                expectParked: true,
            },
            {
                label: 'as-daemon-requests-token',
                question: 'For F-2, should we accept the risk of stale reads as the daemon requests a fresh token?',
                expectParked: true,
            },
            {
                label: 'as-client-requests-retry',
                question: 'For F-2, should we accept the risk of stale reads as the client requests a retry?',
                expectParked: true,
            },
            {
                label: 'as-server-drains-connections',
                question: 'For F-2, should we accept the risk of stale reads as the server drains connections?',
                expectParked: true,
            },
        ];

        const baseRun: PunchListRun = {
            file: '/tmp/routing-a16.json',
            digest: 'b'.repeat(64),
            id: 'routing-a16',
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
            const partitioned = partitionRareCriticalQuestions([q], baseRun, currentResult, 'audit-1', { runId: 'run-a16', occurrence: 0, attempt: 1 });

            assert.equal(partitioned.parked.length, 0, `direct offline routing ${tc.label}: free-form prose must fail closed`);
            assert.equal(partitioned.blocking.length, 1, `direct offline routing ${tc.label}: free-form prose must block offline`);
        }

        // Live `drive()` parity for the two Audit 16 reproducers:
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a16-au10-'));

        try {
            const xdgHome = join(workDir, 'xdg');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            const auditSteps = Array.from({ length: playbookStepCount('AUDIT') }, (_unused, idx) => ({
                step: idx + 1,
                status: 'done' as const,
                evidence: `Step ${idx + 1} done.`,
            }));

            for (const tc of [cases[0]!, cases[4]!]) {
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
                            name: 'audit16-stub',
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

    it('fails closed on inherited list defaults.effort and task/defaults subagents.effort when extendRun lacks a verified repository root (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a16-au34-'));

        try {
            const emptyXdg = join(workDir, 'xdg-empty');
            const altXdg = join(workDir, 'xdg-alt');
            const customStoreRoot = join(workDir, 'custom-store');
            const repoRoot = join(workDir, 'repo');

            mkdirSync(emptyXdg, { recursive: true });
            mkdirSync(altXdg, { recursive: true });
            mkdirSync(customStoreRoot, { recursive: true });
            mkdirSync(repoRoot, { recursive: true });

            git(repoRoot, 'init', '--quiet', '--initial-branch=develop');
            git(repoRoot, 'config', 'user.email', 'test@example.com');
            git(repoRoot, 'config', 'user.name', 'Test');
            writeFileSync(join(repoRoot, 'ladstack.json'), JSON.stringify({
                gate: ['true'],
                defaultProfile: 'anthropic-opus-5.5',
            }));
            writeFileSync(join(repoRoot, 'tracked.txt'), 'v1\n');
            git(repoRoot, 'add', '--all');
            git(repoRoot, 'commit', '--quiet', '-m', ':tada: Seed repo');
            const baseOid = git(repoRoot, 'rev-parse', 'HEAD');

            writeFileSync(join(repoRoot, 'tracked.txt'), 'v2\n');
            git(repoRoot, 'add', '--all');
            git(repoRoot, 'commit', '--quiet', '-m', ':sparkles: Advance commit');
            const taskOid = git(repoRoot, 'rev-parse', 'HEAD');

            const makeTaskRun = (id: string, done: boolean) => ({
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

            const modes = [
                {
                    label: 'defaults-effort-ultra',
                    makeBase: (id: string): PunchList => ({
                        schemaVersion: 1,
                        id,
                        kind: 'bugfix',
                        after: 'hold',
                        title: 'Inherited defaults effort',
                        goal: 'Check inherited defaults.effort validation.',
                        defaults: { effort: 'ultra' },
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
                    }),
                    makeNext: (): PunchList['tasks'][number] => ({
                        id: 'next',
                        title: 'Next task',
                        mode: 'NOTES_REVIEW',
                        allowed: 'read-only',
                        goal: 'Follow-up.',
                        steps: ['Review.'],
                        outcomes: ['Done.'],
                    }),
                    makeValidBase: (id: string): PunchList => ({
                        schemaVersion: 1,
                        id,
                        kind: 'bugfix',
                        after: 'hold',
                        title: 'Inherited defaults effort valid',
                        goal: 'Check valid inherited defaults.effort.',
                        defaults: { effort: 'xhigh' },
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
                    }),
                },
                {
                    label: 'task-subagents-effort-ultra',
                    makeBase: (id: string): PunchList => ({
                        schemaVersion: 1,
                        id,
                        kind: 'bugfix',
                        after: 'hold',
                        title: 'Inherited task subagents effort',
                        goal: 'Check inherited task subagents.effort validation.',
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
                    }),
                    makeNext: (): PunchList['tasks'][number] => ({
                        id: 'next',
                        title: 'Next task',
                        mode: 'NOTES_REVIEW',
                        allowed: 'read-only',
                        subagents: { effort: 'ultra' },
                        goal: 'Follow-up.',
                        steps: ['Review.'],
                        outcomes: ['Done.'],
                    }),
                    makeValidBase: (id: string): PunchList => ({
                        schemaVersion: 1,
                        id,
                        kind: 'bugfix',
                        after: 'hold',
                        title: 'Inherited task subagents effort valid',
                        goal: 'Check valid explicit effort.',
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
                    }),
                },
                {
                    label: 'defaults-subagents-effort-ultra',
                    makeBase: (id: string): PunchList => ({
                        schemaVersion: 1,
                        id,
                        kind: 'bugfix',
                        after: 'hold',
                        title: 'Inherited defaults subagents effort',
                        goal: 'Check inherited defaults.subagents.effort validation.',
                        defaults: { subagents: { effort: 'ultra' } },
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
                    }),
                    makeNext: (): PunchList['tasks'][number] => ({
                        id: 'next',
                        title: 'Next task',
                        mode: 'NOTES_REVIEW',
                        allowed: 'read-only',
                        goal: 'Follow-up.',
                        steps: ['Review.'],
                        outcomes: ['Done.'],
                    }),
                    makeValidBase: (id: string): PunchList => ({
                        schemaVersion: 1,
                        id,
                        kind: 'bugfix',
                        after: 'hold',
                        title: 'Inherited defaults subagents valid',
                        goal: 'Check valid defaults.',
                        defaults: { effort: 'xhigh' },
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
                    }),
                },
            ] as const;

            for (const mode of modes) {
                for (const listLoc of ['external', 'inside-repo'] as const) {
                    for (const storeLayout of ['alt-xdg', 'custom-store'] as const) {
                        const listId = `au34-${mode.label}-${listLoc}-${storeLayout}`.slice(0, 48);
                        const baseDoc = mode.makeBase(listId);
                        const baseText = JSON.stringify(baseDoc, null, 2);
                        const baseDigest = createHash('sha256').update(baseText).digest('hex');
                        const listFile = listLoc === 'external'
                            ? join(workDir, `${listId}.json`)
                            : join(repoRoot, `${listId}.json`);

                        writeFileSync(listFile, baseText);

                        const extendedDoc: PunchList = {
                            ...baseDoc,
                            tasks: [...baseDoc.tasks, mode.makeNext()],
                        };
                        const extendedText = JSON.stringify(extendedDoc, null, 2);

                        const runId = `20261128-010000-${mode.label.slice(0, 6)}-${listLoc.slice(0, 3)}-${storeLayout.slice(0, 3)}`;
                        const customStoreDir = join(customStoreRoot, listId, runId);

                        process.env['XDG_STATE_HOME'] = altXdg;
                        const store = storeLayout === 'alt-xdg'
                            ? new RunStore(repoRoot, runId)
                            : new RunStore(repoRoot, runId, customStoreDir);
                        const storeDir = store.directory;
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
                                tasks: [makeTaskRun('first', true)],
                            }],
                        };

                        store.save(state);
                        const loaded = store.load()!;

                        // Test BOTH empty XDG_STATE_HOME directory AND empty string XDG_STATE_HOME="".
                        for (const xdgValue of [emptyXdg, ''] as const) {
                            process.env['XDG_STATE_HOME'] = xdgValue;
                            const clone = structuredClone(loaded.punchLists[0]!);

                            assert.throws(
                                () => extendRun(clone, extendedText, [makeTaskRun('next', false)], [], { runningText: baseText }),
                                /cannot extend/i,
                                `${mode.label}/${listLoc}/${storeLayout}/xdg=${JSON.stringify(xdgValue)}: implicit extendRun must reject unsupported inherited ultra setting`,
                            );
                            assert.equal(clone.digest, baseDigest, `${mode.label}: failed extendRun must not mutate digest`);
                            assert.equal(clone.tasks.length, 1, `${mode.label}: failed extendRun must not append task`);
                        }

                        // Explicit repositoryRoot and storeDirectory reject unsupported ultra...
                        process.env['XDG_STATE_HOME'] = emptyXdg;
                        assert.throws(
                            () => extendRun(structuredClone(loaded.punchLists[0]!), extendedText, [makeTaskRun('next', false)], [], {
                                repositoryRoot: repoRoot,
                                runningText: baseText,
                            }),
                            /cannot extend/i,
                            `${mode.label}: explicit repositoryRoot must reject ultra on anthropic-opus-5.5`,
                        );
                        assert.throws(
                            () => extendRun(structuredClone(loaded.punchLists[0]!), extendedText, [makeTaskRun('next', false)], [], {
                                storeDirectory: storeDir,
                                runningText: baseText,
                            }),
                            /cannot extend/i,
                            `${mode.label}: explicit storeDirectory must reject ultra on anthropic-opus-5.5`,
                        );

                        // ...and accept valid xhigh with explicit repositoryRoot / storeDirectory!
                        const validBase = mode.makeValidBase(`${listId}-ok`.slice(0, 48));
                        const validBaseText = JSON.stringify(validBase, null, 2);
                        const validBaseDigest = createHash('sha256').update(validBaseText).digest('hex');
                        const validExt: PunchList = {
                            ...validBase,
                            tasks: [
                                ...validBase.tasks,
                                {
                                    id: 'next',
                                    title: 'Next task',
                                    mode: 'NOTES_REVIEW',
                                    allowed: 'read-only',
                                    effort: 'xhigh',
                                    goal: 'Follow-up.',
                                    steps: ['Review.'],
                                    outcomes: ['Done.'],
                                },
                            ],
                        };
                        const validRun: PunchListRun = {
                            ...structuredClone(loaded.punchLists[0]!),
                            id: validBase.id,
                            digest: validBaseDigest,
                        };

                        extendRun(validRun, JSON.stringify(validExt, null, 2), [makeTaskRun('next', false)], [], {
                            repositoryRoot: repoRoot,
                            runningText: validBaseText,
                        });
                        assert.deepEqual(validRun.tasks.map((task) => task.id), ['first', 'next']);
                    }
                }
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;

            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('rejects untagged sibling failures across cross-module imported suite callbacks, namespaces, factories, barrel re-exports, external helpers, and CJS require (AU-12)', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a16-au12-'));

        try {
            interface CrossModuleFixture {
                name: string;
                entryTestRel: string;
                files: Record<string, string>;
            }

            const fixtures: CrossModuleFixture[] = [
                {
                    name: 'named-esm-in-test',
                    entryTestRel: 'test/round.mjs',
                    files: {
                        'test/suites.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { it } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            "export function tax() { it('rounds', () => { assert.equal(1, 1); }); }",
                            "export function discount() { it('rounds', () => { assert.equal(ok(), true); }); }",
                        ].join('\n'),
                        'test/round.mjs': [
                            "import { describe } from 'node:test';",
                            "import { tax, discount } from './suites.mjs';",
                            'const opts = { concurrency: false };',
                            '// [R-17]',
                            "describe('Tax', opts, tax);",
                            "describe('Discount', opts, discount);",
                        ].join('\n'),
                    },
                },
                {
                    name: 'namespace-esm-in-test',
                    entryTestRel: 'test/round.mjs',
                    files: {
                        'test/suites.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { it } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            "export const tax = () => { it('rounds', () => { assert.equal(1, 1); }); };",
                            "export const discount = () => { it('rounds', () => { assert.equal(ok(), true); }); };",
                        ].join('\n'),
                        'test/round.mjs': [
                            "import { describe } from 'node:test';",
                            "import * as suites from './suites.mjs';",
                            'const opts = { concurrency: false };',
                            '// [R-17]',
                            "describe('Tax', opts, suites.tax);",
                            "describe('Discount', opts, suites.discount);",
                        ].join('\n'),
                    },
                },
                {
                    name: 'factory-esm-in-test',
                    entryTestRel: 'test/round.mjs',
                    files: {
                        'test/suites.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { it } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            'export function makeSuite(kind) {',
                            '    return () => {',
                            "        it('rounds', () => {",
                            '            if (kind === 1) assert.equal(ok(), true);',
                            '            else assert.equal(1, 1);',
                            '        });',
                            '    };',
                            '}',
                        ].join('\n'),
                        'test/round.mjs': [
                            "import { describe } from 'node:test';",
                            "import { makeSuite } from './suites.mjs';",
                            'const opts = { concurrency: false };',
                            'const taxSuite = makeSuite(0);',
                            'const discSuite = makeSuite(1);',
                            '// [R-17]',
                            "describe('Tax', opts, taxSuite);",
                            "describe('Discount', opts, discSuite);",
                        ].join('\n'),
                    },
                },
                {
                    name: 'barrel-reexport-esm',
                    entryTestRel: 'test/round.mjs',
                    files: {
                        'test/impl.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { it } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            "export function taxImpl() { it('rounds', () => { assert.equal(1, 1); }); }",
                            "export function discImpl() { it('rounds', () => { assert.equal(ok(), true); }); }",
                        ].join('\n'),
                        'test/index.mjs': "export { taxImpl as tax, discImpl as discount } from './impl.mjs';",
                        'test/round.mjs': [
                            "import { describe } from 'node:test';",
                            "import { tax, discount } from './index.mjs';",
                            'const opts = { concurrency: false };',
                            '// [R-17]',
                            "describe('Tax', opts, tax);",
                            "describe('Discount', opts, discount);",
                        ].join('\n'),
                    },
                },
                {
                    name: 'external-helper-dir',
                    entryTestRel: 'test/round.mjs',
                    files: {
                        'helpers/suites.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { it } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            "export function tax() { it('rounds', () => { assert.equal(1, 1); }); }",
                            "export function discount() { it('rounds', () => { assert.equal(ok(), true); }); }",
                        ].join('\n'),
                        'test/unrelated.mjs': [
                            "import { describe, it } from 'node:test';",
                            "describe('Other', () => { it('noop', () => {}); });",
                        ].join('\n'),
                        'test/round.mjs': [
                            "import { describe } from 'node:test';",
                            "import { tax, discount } from '../helpers/suites.mjs';",
                            'const opts = { concurrency: false };',
                            '// [R-17]',
                            "describe('Tax', opts, tax);",
                            "describe('Discount', opts, discount);",
                        ].join('\n'),
                    },
                },
                {
                    name: 'cjs-require-suites',
                    entryTestRel: 'test/round.cjs',
                    files: {
                        'test/suites.cjs': [
                            "const assert = require('node:assert/strict');",
                            "const { it } = require('node:test');",
                            "const { ok } = require('../src/flag.cjs');",
                            "function tax() { it('rounds', () => { assert.equal(1, 1); }); }",
                            "function discount() { it('rounds', () => { assert.equal(ok(), true); }); }",
                            'module.exports = { tax, discount };',
                        ].join('\n'),
                        'test/round.cjs': [
                            "const { describe } = require('node:test');",
                            "const { tax, discount } = require('./suites.cjs');",
                            'const opts = { concurrency: false };',
                            '// [R-17]',
                            "describe('Tax', opts, tax);",
                            "describe('Discount', opts, discount);",
                        ].join('\n'),
                    },
                },
                {
                    name: 'cross-module-helper-call',
                    entryTestRel: 'test/round.mjs',
                    files: {
                        'test/suites.mjs': [
                            "import assert from 'node:assert/strict';",
                            "import { describe, it } from 'node:test';",
                            "import { ok } from '../src/flag.mjs';",
                            "export function registerTax() { describe('Tax', () => { it('rounds', () => { assert.equal(1, 1); }); }); }",
                            "export function registerDiscount() { describe('Discount', () => { it('rounds', () => { assert.equal(ok(), true); }); }); }",
                        ].join('\n'),
                        'test/round.mjs': [
                            "import { registerTax, registerDiscount } from './suites.mjs';",
                            '// [R-17]',
                            'registerTax();',
                            'registerDiscount();',
                        ].join('\n'),
                    },
                },
            ];

            const runProofTrial = async (
                name: string,
                entryTestRel: string,
                files: Record<string, string>,
                baselineFlag: boolean,
            ) => {
                const repo = join(workDir, name);

                mkdirSync(join(repo, 'src'), { recursive: true });
                mkdirSync(join(repo, 'test'), { recursive: true });
                git(repo, 'init', '--quiet', '--initial-branch=develop');
                git(repo, 'config', 'user.email', 'test@example.com');
                git(repo, 'config', 'user.name', 'Test');

                writeFileSync(join(repo, '.gitignore'), 'junit.xml\n');
                writeFileSync(join(repo, 'src/flag.mjs'), `export const ok = () => ${baselineFlag};\n`);
                writeFileSync(join(repo, 'src/flag.cjs'), `module.exports = { ok: () => ${baselineFlag} };\n`);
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
                git(repo, 'commit', '--quiet', '-m', ':bug: Add cross-module test and fix');

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `au12-${name}`,
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'AU-12 cross-module proof attribution',
                    goal: 'Verify R-17 proof attribution across imported modules.',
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

            for (const fixture of fixtures) {
                const bad = await runProofTrial(fixture.name, fixture.entryTestRel, fixture.files, false);

                assert.ok(
                    bad.failures.length > 0,
                    `${fixture.name}: untagged Discount failure while tagged Tax passes on baseline MUST NOT earn R-17 proof credit (got proofs=${JSON.stringify(bad.proofs)})`,
                );
                assert.equal(
                    bad.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'),
                    false,
                    `${fixture.name}: untagged sibling failure must NOT earn onStartCommit=failed proof credit`,
                );
            }

            // Reciprocal positive control: when tagged Tax genuinely fails on baseline and passes on HEAD, credit IS earned!
            const good = await runProofTrial(
                'positive-named-esm',
                'test/round.mjs',
                {
                    'test/suites.mjs': [
                        "import assert from 'node:assert/strict';",
                        "import { it } from 'node:test';",
                        "import { ok } from '../src/flag.mjs';",
                        "export function tax() { it('rounds', () => { assert.equal(ok(), true); }); }",
                        "export function discount() { it('rounds', () => { assert.equal(1, 1); }); }",
                    ].join('\n'),
                    'test/round.mjs': [
                        "import { describe } from 'node:test';",
                        "import { tax, discount } from './suites.mjs';",
                        'const opts = { concurrency: false };',
                        '// [R-17]',
                        "describe('Tax', opts, tax);",
                        "describe('Discount', opts, discount);",
                    ].join('\n'),
                },
                false,
            );

            assert.deepEqual(good.failures, [], `positive control: genuine tagged cross-module failure on baseline must pass proofChecks (failures=${JSON.stringify(good.failures)})`);
            assert.equal(good.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true, 'positive control must earn R-17 proof credit');
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('matches Expat strict single-byte codec semantics for ANSI_X3.4-1968, Windows-1252 undefined C1 bytes, CP437, and ISO-8859-2 in parseJUnitReport and proofChecks (AU-13)', async () => {
        for (const pad of [1, 256, 1024]) {
            const spaces = ' '.repeat(pad);
            const buildXml = (enc: string, rawNameBytes: number[]): Buffer => Buffer.concat([
                Buffer.from(`<?xml version="1.0"${spaces}encoding="${enc}"?><testsuite tests="1" failures="0"><testcase classname="c" name="`, 'latin1'),
                Buffer.from(rawNameBytes),
                Buffer.from(' R-17"/></testsuite>', 'latin1'),
            ]);

            // 1. ANSI_X3.4-1968 (IANA US-ASCII alias) MUST reject non-ASCII 0xE9 and accept ASCII.
            assert.equal(parseJUnitReport(buildXml('ANSI_X3.4-1968', [0x63, 0x61, 0x66, 0xE9])).valid, false, `pad=${pad}: ANSI_X3.4-1968 must reject 0xE9`);
            assert.equal(parseJUnitReport(buildXml('ANSI_X3.4-1968', [0x63, 0x61, 0x66, 0x65])).valid, true, `pad=${pad}: ANSI_X3.4-1968 must accept ASCII`);

            // 2. Windows-1252 MUST reject all 5 undefined C1 bytes (0x81, 0x8D, 0x8F, 0x90, 0x9D) and accept valid 0x80 (€).
            for (const badByte of [0x81, 0x8D, 0x8F, 0x90, 0x9D]) {
                assert.equal(
                    parseJUnitReport(buildXml('windows-1252', [0x61, badByte, 0x62])).valid,
                    false,
                    `pad=${pad}: windows-1252 must reject undefined byte 0x${badByte.toString(16)}`,
                );
            }

            const win1252Ok = parseJUnitReport(buildXml('windows-1252', [0x61, 0x80, 0x62]));

            assert.equal(win1252Ok.valid, true, `pad=${pad}: windows-1252 valid 0x80 must be accepted (${win1252Ok.reason ?? ''})`);
            assert.equal(win1252Ok.cases[0]?.name, 'a€b R-17');

            // 3. CP437 / IBM437 MUST decode 0x82 as 'é' (café) matching Expat.
            const cp437Ok = parseJUnitReport(buildXml('CP437', [0x63, 0x61, 0x66, 0x82]));

            assert.equal(cp437Ok.valid, true, `pad=${pad}: CP437 caf\\x82 must be accepted (${cp437Ok.reason ?? ''})`);
            assert.equal(cp437Ok.cases[0]?.name, 'café R-17');

            // 4. ISO-8859-2 valid 0xE9 -> 'é', and unsupported multi-byte shift_jis -> rejected (matching Expat).
            const iso2Ok = parseJUnitReport(buildXml('ISO-8859-2', [0x63, 0x61, 0x66, 0xE9]));

            assert.equal(iso2Ok.valid, true, `pad=${pad}: ISO-8859-2 caf\\xE9 must be accepted (${iso2Ok.reason ?? ''})`);
            assert.equal(iso2Ok.cases[0]?.name, 'café R-17');
            assert.equal(parseJUnitReport(buildXml('shift_jis', [0x63, 0x61, 0x66, 0x65])).valid, false, `pad=${pad}: multi-byte shift_jis must be rejected matching Expat`);
        }

        // End-to-end `proofChecks` verification for ANSI_X3.4-1968 bad, windows-1252 bad/good, and CP437 good!
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a16-au13-'));

        try {
            const runCodecProof = async (label: string, enc: string, nameBytes: number[], pad: number) => {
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
                    `const prefix = Buffer.from('<?xml version="1.0"' + pad + 'encoding="${enc}"?><testsuite tests="1" failures="' + (ok ? 0 : 1) + '"><testcase classname="c" name="', 'latin1');`,
                    `const nameBuf = Buffer.from(${JSON.stringify(nameBytes)});`,
                    `const suffix = Buffer.from(' R-17">' + (ok ? '' : '<failure type="AssertionError">AssertionError</failure>') + '</testcase></testsuite>', 'latin1');`,
                    "writeFileSync('junit.xml', Buffer.concat([prefix, nameBuf, suffix]));",
                    'process.exit(ok ? 0 : 1);',
                ].join('\n'));
                writeFileSync(join(repo, 'flag.txt'), '1\n');
                git(repo, 'add', '--all');
                git(repo, 'commit', '--quiet', '-m', ':sparkles: Emit codec XML');

                const list: PunchList = {
                    schemaVersion: 1,
                    id: `au13-${label}`,
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'Codec XML proof',
                    goal: 'Verify single-byte codec parity in proofChecks.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    requirements: [{ id: 'R-17', summary: 'Codec XML', status: 'covered' }],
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

            const badAnsi = await runCodecProof('ansi-bad', 'ANSI_X3.4-1968', [0x63, 0x61, 0x66, 0xE9], 256);

            assert.ok(badAnsi.failures.length > 0, 'ANSI_X3.4-1968 with 0xE9 must fail proofChecks');
            assert.equal(badAnsi.proofs.length, 0);

            const badWin = await runCodecProof('win1252-bad', 'windows-1252', [0x61, 0x81, 0x62], 256);

            assert.ok(badWin.failures.length > 0, 'windows-1252 with undefined 0x81 must fail proofChecks');
            assert.equal(badWin.proofs.length, 0);

            const goodWin = await runCodecProof('win1252-good', 'windows-1252', [0x61, 0x80, 0x62], 256);

            assert.deepEqual(goodWin.failures, [], `windows-1252 with valid 0x80 must pass proofChecks (${JSON.stringify(goodWin.failures)})`);
            assert.equal(goodWin.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true);

            const goodCp437 = await runCodecProof('cp437-good', 'CP437', [0x63, 0x61, 0x66, 0x82], 256);

            assert.deepEqual(goodCp437.failures, [], `CP437 with caf\\x82 must pass proofChecks (${JSON.stringify(goodCp437.failures)})`);
            assert.equal(goodCp437.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('recomputes commit-backed cached origins against actual commit messages so reciprocal F-1 commits retain F-1 while LEFT-1 commits strip polluted F-1 across all five historical consumers (AU-38)', () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a16-au38-'));

        try {
            const repo = join(workDir, 'repo');

            mkdirSync(join(repo, 'src'), { recursive: true });
            git(repo, 'init', '--quiet', '--initial-branch=develop');
            git(repo, 'config', 'user.email', 'test@example.com');
            git(repo, 'config', 'user.name', 'Test');
            writeFileSync(join(repo, 'ladstack.json'), JSON.stringify({
                gate: ['true'],
                defaultProfile: 'anthropic-opus-5.5',
            }));
            writeFileSync(join(repo, 'src/left.ts'), 'export const left = 0;\n');
            writeFileSync(join(repo, 'src/f1.ts'), 'export const f1 = 0;\n');
            writeFileSync(join(repo, 'src/both.ts'), 'export const both = 0;\n');
            git(repo, 'add', '--all');
            git(repo, 'commit', '--quiet', '-m', ':tada: Seed repo');
            const seedSha = git(repo, 'rev-parse', 'HEAD');

            // Task `reconcile` fixes LEFT-1 in leftCommit, F-1 in f1Commit, and both in bothCommit.
            writeFileSync(join(repo, 'src/left.ts'), 'export const left = 1;\n');
            git(repo, 'add', '--all');
            git(repo, 'commit', '--quiet', '-m', ':bug: Fix LEFT-1 in left handler');
            const leftSha = git(repo, 'rev-parse', 'HEAD');

            writeFileSync(join(repo, 'src/f1.ts'), 'export const f1 = 1;\n');
            git(repo, 'add', '--all');
            git(repo, 'commit', '--quiet', '-m', ':bug: Fix F-1 in f1 handler');
            const f1Sha = git(repo, 'rev-parse', 'HEAD');

            writeFileSync(join(repo, 'src/both.ts'), 'export const both = 1;\n');
            git(repo, 'add', '--all');
            git(repo, 'commit', '--quiet', '-m', ':bug: Fix LEFT-1 and F-1 together');
            const bothSha = git(repo, 'rev-parse', 'HEAD');

            const runId = '20261128-020000-au38';
            const listId = 'au38-reciprocal';
            const list: PunchList = {
                schemaVersion: 1,
                id: listId,
                kind: 'bugfix',
                after: 'hold',
                title: 'Reciprocal commit-backed origin normalization',
                goal: 'Verify commit-backed cached origins match fresh findingOrigins.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'audit-1', title: 'Audit 1', mode: 'CLOSING_AUDIT', allowed: 'read-only', goal: 'Audit.', steps: ['Audit.'], outcomes: ['Audited.'] },
                    { id: 'reconcile', title: 'Reconcile', mode: 'REMEDIATION', allowed: 'code', goal: 'Fix.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
                    { id: 'audit-2', title: 'Audit 2', mode: 'CLOSING_AUDIT', allowed: 'read-only', goal: 'Re-audit.', steps: ['Audit.'], outcomes: ['Audited.'] },
                    { id: 'fix-2', title: 'Fix 2', mode: 'REMEDIATION', allowed: 'code', goal: 'Fix round 2.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
                ],
            };
            const listFile = join(repo, `${listId}.json`);
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);
            const listDigest = createHash('sha256').update(listText).digest('hex');

            const invalidVariants: { label: string; token: string }[] = [
                { label: 'foreign-colon', token: 'other-run/0/reconcile#1:finding:F-1' },
                { label: 'foreign-slash', token: `other-run/0/${listId}/reconcile/F-1#a1` },
                { label: 'wrong-occurrence', token: `${runId}/1/reconcile#1:finding:F-1` },
                { label: 'wrong-list', token: `${runId}/0/other-list/reconcile/F-1#a1` },
                { label: 'wrong-attempt', token: `${runId}/0/reconcile#9:finding:F-1` },
                { label: 'later-task', token: `${runId}/0/fix-2#1:finding:F-1` },
            ];
            const commitCases: {
                label: string;
                file: string;
                sha: string;
                cachedInFixOf: string[];
                expectedInFixOf: string[];
                expectedChain: string[];
            }[] = [
                {
                    label: 'f1-commit-keeps-both',
                    file: 'src/f1.ts:1',
                    sha: f1Sha,
                    cachedInFixOf: ['F-1', 'LEFT-1'],
                    expectedInFixOf: ['F-1', 'LEFT-1'],
                    expectedChain: ['F-2'],
                },
                {
                    label: 'left-commit-strips-polluted-f1',
                    file: 'src/left.ts:1',
                    sha: leftSha,
                    cachedInFixOf: ['LEFT-1', 'F-1'],
                    expectedInFixOf: ['LEFT-1'],
                    expectedChain: ['LEFT-1', 'F-2'],
                },
                {
                    label: 'both-commit-keeps-both',
                    file: 'src/both.ts:1',
                    sha: bothSha,
                    cachedInFixOf: ['LEFT-1', 'F-1'],
                    expectedInFixOf: ['LEFT-1', 'F-1'],
                    expectedChain: ['F-2'],
                },
            ];

            const gitClient = new Git(repo);
            const config = loadRepositoryConfig(repo);

            for (const cc of commitCases) {
                for (const variant of invalidVariants) {
                    const finding = {
                        id: 'F-2',
                        title: `Regression after LEFT-1 and ${variant.token}`,
                        location: cc.file,
                        severity: 'high' as const,
                        likelihood: 'routine' as const,
                        confidence: 'confirmed' as const,
                        lens: 'SECURITY' as const,
                        conditions: `Follows LEFT-1 while citing ${variant.token}`,
                        affects: 'Handler output.',
                        trigger: 'Normal call.',
                        fixed: false,
                        proofTest: null,
                    };
                    const cachedOrigin: FindingOrigin = {
                        occurrence: 0,
                        attempt: 1,
                        finding: 'F-2',
                        location: cc.file,
                        commit: cc.sha,
                        introducedBy: 'reconcile',
                        inFixOf: [...cc.cachedInFixOf],
                        missedBy: [],
                    };
                    const leftOrigin: FindingOrigin = {
                        occurrence: 0,
                        attempt: 1,
                        finding: 'LEFT-1',
                        location: 'src/left.ts:1',
                        commit: null,
                        introducedBy: 'audit-1',
                        inFixOf: ['ROOT-0'],
                        missedBy: [],
                    };
                    const baseTask = (id: string): TaskRun => ({
                        id,
                        profile: 'anthropic-opus-5.5',
                        status: 'done',
                        sessionId: `s-${id}`,
                        startCommit: seedSha,
                        endCommit: bothSha,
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
                    const audit1 = baseTask('audit-1');

                    audit1.endCommit = seedSha;
                    audit1.result = {
                        status: 'done',
                        summary: 'Found LEFT-1 and F-1.',
                        steps: [],
                        guidanceUsed: [],
                        findings: [
                            { ...finding, id: 'LEFT-1', title: 'Original LEFT-1', location: 'src/left.ts:1', conditions: 'Root cause ROOT-0.' },
                            { ...finding, id: 'F-1', title: 'Original F-1', location: 'src/f1.ts:1', conditions: 'Separate bug.' },
                        ],
                        questions: [],
                        notes: [],
                        dependenciesAdded: [],
                        commitMessage: null,
                        noChange: 'Read-only.',
                    };
                    audit1.origins = [leftOrigin];

                    const reconcile = baseTask('reconcile');

                    reconcile.startCommit = seedSha;
                    reconcile.endCommit = bothSha;
                    reconcile.result = {
                        status: 'done',
                        summary: 'Fixed LEFT-1 and F-1.',
                        steps: [],
                        guidanceUsed: [],
                        findings: [
                            { ...finding, id: 'LEFT-1', title: 'Fixed LEFT-1', location: 'src/left.ts:1', fixed: true, proofTest: 'left' },
                            { ...finding, id: 'F-1', title: 'Fixed F-1', location: 'src/f1.ts:1', fixed: true, proofTest: 'f1' },
                        ],
                        questions: [],
                        notes: [],
                        dependenciesAdded: [],
                        commitMessage: null,
                        noChange: null,
                    };

                    const audit2 = baseTask('audit-2');

                    audit2.startCommit = bothSha;
                    audit2.endCommit = bothSha;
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

                    const fix2 = baseTask('fix-2');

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
                        repository: repo,
                        createdAt: new Date().toISOString(),
                        status: 'running',
                        reason: null,
                        revision: 1,
                        punchLists: [run],
                    };

                    // Ground truth: fresh `findingOrigins` on the real repo commits!
                    const fresh = findingOrigins(gitClient, list, run, 'audit-2', [finding], bothSha, runId);

                    assert.equal(fresh.length, 1, `${cc.label}/${variant.label}: fresh findingOrigins must return 1 origin`);
                    assert.deepEqual(
                        fresh[0]!.inFixOf,
                        cc.expectedInFixOf,
                        `${cc.label}/${variant.label}: fresh findingOrigins mismatch`,
                    );

                    // 1. isForeignRunOrigin
                    assert.equal(isForeignRunOrigin(run, audit2, cachedOrigin, runId), false);

                    // 2. originChain (both with repo file AND with repo-less synthetic clone for single-ID commit cases!)
                    const chainWithRepo = originChain(run, 'F-2', 'audit-2', 1, runId);

                    assert.deepEqual(
                        chainWithRepo,
                        cc.expectedChain,
                        `${cc.label}/${variant.label}: originChain must match fresh attribution`,
                    );

                    if (cc.label !== 'both-commit-keeps-both') {
                        const detachedRun = structuredClone(run);

                        detachedRun.file = '/nonexistent/detached.json';
                        assert.deepEqual(
                            originChain(detachedRun, 'F-2', 'audit-2', 1, runId),
                            cc.expectedChain,
                            `${cc.label}/${variant.label}: detached repo-less originChain fallback must also match`,
                        );
                    }

                    // 3. buildScorecard
                    const scorecard = buildScorecard(state, [], [], false);
                    const scoreOrigin = scorecard.origins.find((o) => o.finding === 'F-2');

                    assert.ok(scoreOrigin !== undefined, `${cc.label}/${variant.label}: scorecard must contain F-2 origin`);
                    assert.deepEqual(
                        scoreOrigin.inFixOf,
                        fresh[0]!.inFixOf,
                        `${cc.label}/${variant.label}: buildScorecard inFixOf MUST equal fresh findingOrigins`,
                    );
                    assert.deepEqual(
                        scoreOrigin.chain,
                        cc.expectedChain,
                        `${cc.label}/${variant.label}: buildScorecard chain MUST match`,
                    );

                    // 4. tailSection & 5. taskPrompt: cached MUST match fresh findingOrigins byte-for-byte!
                    const freshRun: PunchListRun = structuredClone(run);

                    freshRun.tasks[2]!.origins = fresh;
                    const tail = tailSection(list, run, list.tasks[3]!, config.risk, runId).join('\n');
                    const freshTail = tailSection(list, freshRun, list.tasks[3]!, config.risk, runId).join('\n');
                    const prompt = taskPrompt(list, list.tasks[3]!, run, config, repo, undefined, [], [], runId);
                    const freshPrompt = taskPrompt(list, list.tasks[3]!, freshRun, config, repo, undefined, [], [], runId);
                    const expectedFixPhrase = `fix for ${fresh[0]!.inFixOf.join(', ')} (commit ${cc.sha.slice(0, 8)}, task reconcile)`;

                    assert.equal(tail, freshTail, `${cc.label}/${variant.label}: cached tailSection must match fresh tailSection`);
                    assert.equal(prompt, freshPrompt, `${cc.label}/${variant.label}: cached taskPrompt must match fresh taskPrompt`);
                    assert.ok(
                        tail.includes(expectedFixPhrase),
                        `${cc.label}/${variant.label}: tailSection must include "${expectedFixPhrase}" (got:\n${tail})`,
                    );
                    assert.ok(
                        prompt.includes(expectedFixPhrase),
                        `${cc.label}/${variant.label}: taskPrompt must include "${expectedFixPhrase}"`,
                    );
                }
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
