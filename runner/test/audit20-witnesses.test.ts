import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { loadRepositoryConfig } from '../src/config.ts';
import { extendRun } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import { originChain } from '../src/origins.ts';
import type { FindingOrigin } from '../src/origins.ts';
import { cleanGitEnv, requireRepositoryLease } from '../src/ownership.ts';
import { publish, receiptRefFor } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard } from '../src/report.ts';
import type { RunContext } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState, TaskRun } from '../src/state.ts';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env: cleanGitEnv(), encoding: 'utf8' }).trim();
}

describe('Closing Audit 20 domain-bug regression witnesses', () => {
    it('materializes all dependency roots before strict symlink validation so cross-root node_modules -> vendor links publish cleanly (AU-11)', async () => {
        if (process.platform !== 'linux') return;

        const prevXdg = process.env['XDG_STATE_HOME'];
        const baseDir = mkdtempSync(join(tmpdir(), 'lad-a20-au11-'));

        try {
            const xdgHome = join(baseDir, 'xdg-state');
            const root = join(baseDir, 'repo-cross-root');

            mkdirSync(xdgHome, { recursive: true });
            mkdirSync(root, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            git(root, 'init', '--quiet', '--initial-branch=develop');
            git(root, 'config', 'user.email', 'test@example.com');
            git(root, 'config', 'user.name', 'Test');
            writeFileSync(join(root, '.gitignore'), 'node_modules/ignored.txt\nvendor/bin/target.sh\n');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                defaultProfile: 'anthropic-opus-5.5',
                gate: ['./node_modules/.bin/tool'],
            }));
            mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
            mkdirSync(join(root, 'vendor', 'bin'), { recursive: true });
            writeFileSync(join(root, 'node_modules', 'ignored.txt'), 'installed\n');
            writeFileSync(join(root, 'vendor', 'bin', 'target.sh'), '#!/bin/sh\nexit 0\n');
            chmodSync(join(root, 'vendor', 'bin', 'target.sh'), 0o755);
            symlinkSync('../../vendor/bin/target.sh', join(root, 'node_modules', '.bin', 'tool'));
            git(root, 'add', '.gitignore', 'ladstack.json', 'node_modules/.bin/tool');
            git(root, 'commit', '--quiet', '-m', ':tada: Base with cross-root symlink');
            const baseOid = git(root, 'rev-parse', 'HEAD');

            git(root, 'checkout', '--quiet', '-b', 'bugfix/au11-cross-root');
            writeFileSync(join(root, 'app.txt'), 'ok\n');
            git(root, 'add', 'app.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Change');
            const headOid = git(root, 'rev-parse', 'HEAD');

            const listFile = join(baseDir, 'pl.json');
            const list: PunchList = {
                schemaVersion: 1,
                id: 'au11-cross-root',
                kind: 'bugfix',
                after: 'merge',
                title: 'Cross-root dependency symlink',
                goal: 'Publish tracked node_modules/.bin/tool -> ../../vendor/bin/target.sh.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{
                    id: 'fix-1',
                    title: 'Fix',
                    mode: 'BUG_FIX',
                    allowed: 'code',
                    goal: 'Fix.',
                    steps: ['Fix.'],
                    outcomes: ['Fixed.'],
                }],
            };
            const listText = JSON.stringify(list, null, 2);

            writeFileSync(listFile, listText);
            const listDigest = createHash('sha256').update(listText).digest('hex');

            const store = RunStore.reserve(root);
            const run: PunchListRun = {
                file: listFile,
                digest: listDigest,
                id: list.id,
                occurrence: 0,
                branch: 'bugfix/au11-cross-root',
                base: 'develop',
                after: 'merge',
                runId: store.runId,
                status: 'running',
                tasks: [{
                    id: 'fix-1',
                    profile: 'anthropic-opus-5.5',
                    status: 'done',
                    sessionId: 's1',
                    startCommit: baseOid,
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
            };
            const state: RunState = {
                runId: store.runId,
                repository: root,
                createdAt: new Date().toISOString(),
                status: 'running',
                reason: null,
                revision: 1,
                punchLists: [run],
            };

            store.save(state);
            const lease = requireRepositoryLease(root);

            try {
                const ctx: RunContext = {
                    root,
                    config: loadRepositoryConfig(root),
                    store,
                    git: new Git(root),
                    drivers: {},
                    print: () => undefined,
                    interrupted: false,
                    lease,
                };
                const res = await publish(lease, ctx, {
                    state,
                    run,
                    occurrence: 0,
                    punchList: list,
                    by: 'runner',
                    deleteTopic: false,
                    skipRest: false,
                    unresolvedCritical: [],
                });

                assert.equal(res.outcome, 'published', `cross-root node_modules -> vendor symlink must publish cleanly (got ${res.outcome}: ${res.message})`);
                assert.ok(res.publication !== null, 'publication record expected');
                const receipt = new Git(root).resolveExactRef(receiptRefFor(res.publication.id));

                assert.ok(receipt !== null, 'publication receipt must be installed');
            } finally {
                lease.release();
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it('enforces full loadRepositoryConfig parity (including missing defaultProfile) and resolves moved linked worktrees via primary provenance in extendRun (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a20-au34-'));

        try {
            const xdgHome = join(workDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            // 1. Committed ladstack.json missing defaultProfile must fail extendRun identically to CLI validate.
            const badRepo = join(workDir, 'bad-repo');

            mkdirSync(badRepo, { recursive: true });
            git(badRepo, 'init', '--quiet', '--initial-branch=develop');
            git(badRepo, 'config', 'user.email', 'test@example.com');
            git(badRepo, 'config', 'user.name', 'Test');
            writeFileSync(join(badRepo, 'ladstack.json'), JSON.stringify({ gate: ['true'] }));
            git(badRepo, 'add', 'ladstack.json');
            git(badRepo, 'commit', '--quiet', '-m', ':tada: Missing defaultProfile');
            const badHead = git(badRepo, 'rev-parse', 'HEAD');

            const baseTask = {
                id: 'review-1',
                title: 'Review 1',
                mode: 'NOTES_REVIEW' as const,
                allowed: 'read-only' as const,
                profile: 'openai-gpt-6.2-astra',
                goal: 'Review.',
                steps: ['Review.'],
                outcomes: ['Done.'],
            };
            const baseList: PunchList = {
                schemaVersion: 1,
                id: 'au34-missing-default',
                kind: 'bugfix',
                after: 'hold',
                title: 'Missing defaultProfile',
                goal: 'Verify extendRun rejects invalid ladstack.json.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [baseTask],
            };
            const changedList: PunchList = {
                ...baseList,
                tasks: [
                    baseTask,
                    { ...baseTask, id: 'review-2', title: 'Review 2' },
                ],
            };
            const baseFile = join(workDir, 'bad-base.json');
            const baseText = JSON.stringify(baseList, null, 2);
            const changedText = JSON.stringify(changedList, null, 2);

            writeFileSync(baseFile, baseText);
            const badStore = RunStore.reserve(badRepo);
            const badState: RunState = {
                runId: badStore.runId,
                repository: badRepo,
                createdAt: new Date().toISOString(),
                status: 'held',
                reason: 'held',
                revision: 1,
                punchLists: [{
                    file: baseFile,
                    digest: createHash('sha256').update(baseText).digest('hex'),
                    id: baseList.id,
                    occurrence: 0,
                    branch: 'develop',
                    base: 'develop',
                    after: 'hold',
                    runId: badStore.runId,
                    status: 'done',
                    tasks: [{
                        id: 'review-1',
                        profile: 'openai-gpt-6.2-astra',
                        status: 'done',
                        sessionId: 's1',
                        startCommit: badHead,
                        endCommit: badHead,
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

            badStore.save(badState);
            const pendingTask: TaskRun = {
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
            };

            assert.throws(
                () => extendRun(badStore.load().punchLists[0]!, changedText, [{ ...pendingTask }], [null], { runningText: baseText }),
                /defaultProfile/,
                'extendRun must reject ladstack.json missing defaultProfile',
            );

            // 2. Moved linked worktree (`git worktree move`): reopening via primary checkout MUST resolve
            //    the moved owning worktree (`wtMoved`), NEVER borrow `primary`'s `develop` settings or files!
            const primary = join(workDir, 'primary');
            const wtOld = join(workDir, 'wt-old');
            const wtMoved = join(workDir, 'wt-moved');

            mkdirSync(primary, { recursive: true });
            git(primary, 'init', '--quiet', '--initial-branch=develop');
            git(primary, 'config', 'user.email', 'test@example.com');
            git(primary, 'config', 'user.name', 'Test');
            writeFileSync(join(primary, 'ladstack.json'), JSON.stringify({
                defaultProfile: 'openai-gpt-6.2-astra',
                gate: ['true'],
            }));
            git(primary, 'add', 'ladstack.json');
            git(primary, 'commit', '--quiet', '-m', ':tada: Valid config on develop');
            git(primary, 'worktree', 'add', '--quiet', '-b', 'bugfix/au34-wt', wtOld);
            // Branch-only readFirst file that exists ONLY in the linked worktree (not in `primary`).
            writeFileSync(join(wtOld, 'branch-note.md'), 'Branch-only authority.\n');
            git(wtOld, 'add', 'branch-note.md');
            git(wtOld, 'commit', '--quiet', '-m', ':memo: Add branch-only readFirst note');
            const wtHead = git(wtOld, 'rev-parse', 'HEAD');

            const okBaseFile = join(workDir, 'ok-base.json');
            const changedWithBranchReadFirst: PunchList = {
                ...baseList,
                tasks: [
                    baseTask,
                    { ...baseTask, id: 'review-2', title: 'Review 2', readFirst: [{ path: 'branch-note.md', role: 'reference' }] },
                ],
            };
            const changedBranchText = JSON.stringify(changedWithBranchReadFirst, null, 2);

            writeFileSync(okBaseFile, baseText);
            const wtStore = RunStore.reserve(wtOld);

            wtStore.save({
                runId: wtStore.runId,
                repository: wtOld,
                createdAt: new Date().toISOString(),
                status: 'held',
                reason: 'held',
                revision: 1,
                punchLists: [{
                    file: okBaseFile,
                    digest: createHash('sha256').update(baseText).digest('hex'),
                    id: baseList.id,
                    occurrence: 0,
                    branch: 'bugfix/au34-wt',
                    base: 'develop',
                    after: 'hold',
                    runId: wtStore.runId,
                    status: 'done',
                    tasks: [{
                        id: 'review-1',
                        profile: 'openai-gpt-6.2-astra',
                        status: 'done',
                        sessionId: 's1',
                        startCommit: wtHead,
                        endCommit: wtHead,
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
            git(primary, 'worktree', 'move', wtOld, wtMoved);

            const foundPrimary = RunStore.find(primary, wtStore.runId);

            assert.ok(foundPrimary !== null, 'RunStore.find(primary) must locate run created in moved worktree');

            // Mode A: loaded-run provenance resolves `wtMoved` and accepts branch-only `readFirst` file!
            const loadedRunA = foundPrimary.load().punchLists[0]!;

            extendRun(loadedRunA, changedBranchText, [{ ...pendingTask }], [null], { runningText: baseText });
            assert.equal(loadedRunA.tasks.length, 2, 'extendRun via loaded-run provenance must resolve moved worktree and its branch-only readFirst file');

            // Mode B: explicit storeDirectory resolves `wtMoved` too!
            const loadedRunB = foundPrimary.load().punchLists[0]!;

            extendRun(loadedRunB, changedBranchText, [{ ...pendingTask }], [null], { runningText: baseText, storeDirectory: foundPrimary.directory });
            assert.equal(loadedRunB.tasks.length, 2, 'extendRun via storeDirectory must resolve moved worktree and its branch-only readFirst file');

            // Mode C: unreadable owner `ladstack.json` in `wtMoved` MUST fail closed even though `primary`'s `ladstack.json` is readable!
            const ownerConfigPath = join(wtMoved, 'ladstack.json');

            chmodSync(ownerConfigPath, 0o000);
            try {
                assert.throws(
                    () => extendRun(foundPrimary.load().punchLists[0]!, changedText, [{ ...pendingTask }], [null], { runningText: baseText }),
                    /EACCES|permission denied/i,
                    'unreadable owner ladstack.json in moved worktree must reject extension instead of falling back to primary',
                );
            } finally {
                chmodSync(ownerConfigPath, 0o644);
            }

            // Mode D: stricter/invalid committed `ladstack.json` in `wtMoved` MUST reject even though `primary` on `develop` is valid!
            writeFileSync(ownerConfigPath, JSON.stringify({ gate: ['true'] }));
            git(wtMoved, 'add', 'ladstack.json');
            git(wtMoved, 'commit', '--quiet', '-m', ':wrench: Drop defaultProfile on topic branch');
            assert.throws(
                () => extendRun(foundPrimary.load().punchLists[0]!, changedText, [{ ...pendingTask }], [null], { runningText: baseText }),
                /defaultProfile/,
                'invalid ladstack.json in moved owning worktree must reject extension rather than using primary develop settings',
            );
            assert.throws(
                () => extendRun(foundPrimary.load().punchLists[0]!, changedText, [{ ...pendingTask }], [null], { runningText: baseText, storeDirectory: foundPrimary.directory }),
                /defaultProfile/,
                'storeDirectory extension must also enforce moved owning worktree settings',
            );

            // Mode E: unlinked/vanished worktree (raw rename without `git worktree move`) MUST fail closed instead of borrowing `primary` on `develop`!
            const wtUnlinked = join(workDir, 'wt-unlinked');

            renameSync(wtMoved, wtUnlinked);
            assert.throws(
                () => extendRun(foundPrimary.load().punchLists[0]!, changedText, [{ ...pendingTask }], [null], { runningText: baseText }),
                /cannot uniquely identify owning repository/i,
                'vanished worktree must fail closed rather than authorizing with primary checkout on another branch',
            );
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('attaches primary provenance in RunStore.earlier() after a linked worktree moves and rejects foreign same-second @hash qualified references (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a20-au38-'));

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

            git(primary, 'worktree', 'add', '--quiet', '-b', 'bugfix/au38-a20', linkedOld);
            writeFileSync(join(linkedOld, 'app.ts'), 'export const a = 2;\n');
            git(linkedOld, 'add', 'app.ts');
            git(linkedOld, 'commit', '--quiet', '-m', ':bug: Joint fix for LEFT-1 and F-1 (LEFT-1, F-1)');
            const jointSha = git(linkedOld, 'rev-parse', 'HEAD');

            const listId = 'au38-earlier-hash';
            const list: PunchList = {
                schemaVersion: 1,
                id: listId,
                kind: 'bugfix',
                after: 'hold',
                title: 'AU-38 earlier provenance and same-second archive hash',
                goal: 'Verify RunStore.earlier() provenance and @hash archive disambiguation.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'audit-1', title: 'Audit 1', mode: 'CLOSING_AUDIT', allowed: 'read-only', profile: 'openai-gpt-6.2-astra', goal: 'Audit.', steps: ['Audit.'], outcomes: ['Done.'] },
                    { id: 'reconcile', title: 'Reconcile', mode: 'REMEDIATION', allowed: 'code', profile: 'anthropic-opus-5.5', goal: 'Fix.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'audit-2', title: 'Audit 2', mode: 'CLOSING_AUDIT', allowed: 'read-only', profile: 'openai-gpt-6.2-astra', goal: 'Audit 2.', steps: ['Audit.'], outcomes: ['Done.'] },
                ],
            };
            const listFile = join(externalDir, `${listId}.json`);
            const listText = JSON.stringify(list, null, 2);

            writeFileSync(listFile, listText);
            const listDigest = createHash('sha256').update(listText).digest('hex');

            // 1. Save earlier run from linkedOld, then a later run from primary, then move linkedOld away!
            const earlierRunId = '20261128-120000';
            const earlierStore = new RunStore(linkedOld, earlierRunId);

            mkdirSync(earlierStore.directory, { recursive: true });
            const localDirHash = createHash('sha256').update(realpathSync(earlierStore.directory)).digest('hex').slice(0, 8);
            const foreignDirHash = localDirHash === 'deadbeef' ? 'cafebabe' : 'deadbeef';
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
                    { id: 'LEFT-1', lens: 'EXECUTION_PATH', confidence: 'confirmed', severity: 'high', likelihood: 'routine', title: 'Left', affects: 'a', trigger: 't', location: 'app.ts:1', fixed: false },
                    { id: 'F-1', lens: 'EXECUTION_PATH', confidence: 'confirmed', severity: 'high', likelihood: 'routine', title: 'Primary', affects: 'a', trigger: 't', location: 'app.ts:1', fixed: false },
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
                summary: 'Fixed.',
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
            const audit2 = mkTask('audit-2', 'openai-gpt-6.2-astra');

            audit2.startCommit = jointSha;
            audit2.endCommit = jointSha;
            audit2.result = {
                status: 'done',
                summary: 'Found A-1 and B-1.',
                steps: [],
                guidanceUsed: [],
                findings: [
                    {
                        id: 'A-1',
                        lens: 'EXECUTION_PATH',
                        confidence: 'confirmed',
                        severity: 'high',
                        likelihood: 'routine',
                        title: 'Regression after LEFT-1 and other-run/0/reconcile#1:finding:F-1',
                        affects: 'a',
                        trigger: 't',
                        location: 'app.ts:1',
                        fixed: false,
                    },
                    {
                        id: 'B-1',
                        lens: 'EXECUTION_PATH',
                        confidence: 'confirmed',
                        severity: 'high',
                        likelihood: 'routine',
                        title: `Named reference to foreign same-second archive ${earlierRunId}@${foreignDirHash}/0/reconcile#1:finding:F-1`,
                        affects: 'a',
                        trigger: 't',
                        location: 'app.ts:1',
                        fixed: false,
                    },
                ],
                questions: [],
                notes: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: 'Read-only.',
            };
            const originA1: FindingOrigin = {
                occurrence: 0,
                attempt: 1,
                finding: 'A-1',
                location: 'app.ts:1',
                commit: jointSha,
                introducedBy: 'reconcile',
                inFixOf: ['LEFT-1', 'F-1'],
                missedBy: [],
            };
            const originB1: FindingOrigin = {
                occurrence: 0,
                attempt: 1,
                finding: 'B-1',
                location: 'app.ts:1',
                commit: null,
                introducedBy: 'reconcile',
                inFixOf: ['F-1'],
                missedBy: [],
            };

            audit2.origins = [originA1, originB1];
            earlierStore.save({
                runId: earlierRunId,
                repository: linkedOld,
                createdAt: new Date().toISOString(),
                status: 'held',
                reason: 'held',
                revision: 1,
                punchLists: [{
                    file: listFile,
                    digest: listDigest,
                    id: listId,
                    occurrence: 0,
                    branch: 'bugfix/au38-a20',
                    base: 'develop',
                    after: 'hold',
                    runId: earlierRunId,
                    status: 'done',
                    tasks: [audit1, reconcile, audit2],
                }],
            });

            // Save a newer run so `laterStore.earlier(4)` returns `earlierRunId`.
            const laterStore = new RunStore(primary, '20261128-120500');

            laterStore.save({
                runId: '20261128-120500',
                repository: primary,
                createdAt: new Date().toISOString(),
                status: 'held',
                reason: 'held',
                revision: 1,
                punchLists: [],
            });

            // Relocate linked worktree away.
            renameSync(linkedOld, linkedMoved);

            // Check 1: `RunStore.earlier()` attaches primary provenance so `buildScorecard` and `originChain` retain F-1!
            const earlierStates = laterStore.earlier(4);

            assert.equal(earlierStates.length, 1, 'earlier() must return the prior run');
            const earlierState = earlierStates[0]!;
            const earlierCard = buildScorecard(earlierState, [], ['true'], false);
            const a1Origin = earlierCard.origins.find((o) => o.finding === 'A-1');

            assert.deepEqual(a1Origin?.inFixOf, ['LEFT-1', 'F-1'], 'earlier() scorecard must retain F-1 from joint-fix commit in primary');
            assert.deepEqual(a1Origin?.chain, ['A-1'], 'earlier() scorecard chain must remain [A-1]');
            assert.deepEqual(originChain(earlierState.punchLists[0]!, 'A-1', 'audit-2', 1, earlierRunId), ['A-1']);

            // Check 2: Foreign same-second `@<otherHash>` archive reference MUST NOT be attributed to local F-1!
            const cliProc = spawnSync(
                process.execPath,
                ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'runner/src/cli.ts'), 'report', '--repo', primary, '--run', earlierRunId, '--json'],
                { cwd: unrelatedCwd, encoding: 'utf8', env: { ...process.env, XDG_STATE_HOME: xdgHome } },
            );

            assert.equal(cliProc.status, 0, `lad report must exit 0 (stderr=${cliProc.stderr})`);
            const cliCard = JSON.parse(cliProc.stdout) as { origins: { finding: string; inFixOf: string[] }[] };

            assert.equal(
                cliCard.origins.some((o) => o.finding === 'B-1'),
                false,
                `lad report must drop B-1 whose only reference names foreign same-second archive @${foreignDirHash} (got ${JSON.stringify(cliCard.origins)})`,
            );
            assert.ok(resolve(earlierStore.directory).length > 0);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
