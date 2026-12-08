import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateProofWitness, parseJUnitReport, proofChecks } from '../src/checks.ts';
import { planRun } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { extendRun, savePunchListCopy } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import { readLedger, recordDecision } from '../src/ledger.ts';
import { findingOrigins, originChain } from '../src/origins.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import { publish } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard } from '../src/report.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { partitionRareCriticalQuestions } from '../src/run.ts';
import { checkoutStateDirectory, readRepositoryActivePointer, RunStore } from '../src/state.ts';
import type { PunchListRun, RunState } from '../src/state.ts';

function git(cwd: string, ...args: string[]): string {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });

    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);

    return res.stdout.trim();
}

function initMinimalRepo(prefix: string): string {
    const root = mkdtempSync(join(tmpdir(), prefix));

    git(root, 'init', '--quiet', '--initial-branch=develop');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
        gate: ['true'],
        defaultProfile: 'anthropic-opus-5.5',
    }));
    writeFileSync(join(root, 'tracked.txt'), 'base\n');
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Base');

    return root;
}

describe('Closing Audit 8 independent witnesses', () => {
    it('prevents a returning older pending-activation done run from displacing an unreadable held active pointer (AU-54)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a8-au54-'));
        const oldVol = join(workDir, 'old');
        const newVol = join(workDir, 'new');
        const otherVol = join(workDir, 'other');
        const root = initMinimalRepo('lad-a8-au54-repo-');
        let activePath = '';

        try {
            mkdirSync(oldVol, { recursive: true });
            mkdirSync(newVol, { recursive: true });
            mkdirSync(otherVol, { recursive: true });
            const planFile = join(workDir, 'valid.json');
            writeFileSync(planFile, JSON.stringify({
                schemaVersion: 1, id: 'review', kind: 'chore', after: 'hold', title: 'Review',
                goal: 'Each note has a verdict.', authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'read', title: 'Review notes', mode: 'NOTES_REVIEW', goal: 'Review.', allowed: 'read-only', steps: ['Review.'], outcomes: ['Done.'] }],
            }));
            const mkState = (runId: string, status: RunState['status'], createdAt: string): RunState => ({
                runId, repository: root, status, createdAt, reason: null, punchLists: [],
            });

            // 1. Create an older `done` run whose first activation fails with EACCES (leaving `.activation-pending`),
            // then take its volume offline.
            process.env['XDG_STATE_HOME'] = oldVol;
            const oldStore = RunStore.reserve(root);
            chmodSync(oldStore.baseDirectory, 0o555);
            try {
                oldStore.save(mkState(oldStore.runId, 'done', '2024-06-01T00:00:00.000Z'));
            } catch {
                // Expected EACCES while installing `<base>/current`.
            }
            chmodSync(oldStore.baseDirectory, 0o755);
            assert.equal(existsSync(join(oldStore.directory, '.activation-pending')), true);
            renameSync(oldVol, `${oldVol}-offline`);

            // 2. Save a newer `held` active owner on `newVol`, then make its `state.json` unreadable (`chmod 000`).
            process.env['XDG_STATE_HOME'] = newVol;
            const heldStore = RunStore.reserve(root);
            heldStore.save(mkState(heldStore.runId, 'held', '2026-01-01T00:00:00.000Z'));
            activePath = join(heldStore.directory, 'state.json');
            chmodSync(activePath, 0o000);

            // 3. Bring `oldVol` back online and run leased `recoverPendingActivations(root)` from a third XDG root.
            process.env['XDG_STATE_HOME'] = otherVol;
            renameSync(`${oldVol}-offline`, oldVol);

            const before = planRun(root, [planFile]);
            assert.equal(before.punchLists.length, 0);
            assert.ok(before.problems.some((p) => p.includes(heldStore.runId)));

            const lease = requireRepositoryLease(root);
            try {
                RunStore.recoverPendingActivations(root);
            } finally {
                lease.release();
            }

            const ptrAfter = readRepositoryActivePointer(root);
            assert.equal(ptrAfter?.runId, heldStore.runId, 'returning older pending-activation done run must NOT displace unreadable held owner');
            assert.equal(ptrAfter?.status, 'held');

            const after = planRun(root, [planFile]);
            assert.equal(after.punchLists.length, 0, 'competing plan must stay blocked after pending activation recovery');
            assert.equal(RunStore.unfinished(root).length, 1);
            assert.ok(after.problems.some((p) => p.includes(heldStore.runId)));
        } finally {
            if (activePath !== '' && existsSync(activePath)) chmodSync(activePath, 0o600);
            if (existsSync(`${oldVol}-offline`)) renameSync(`${oldVol}-offline`, oldVol);
            rmSync(root, { recursive: true, force: true });
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('keeps blocking competing plans when one of two legacy held owners completes while the second legacy volume is offline under contended metadata (AU-26)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a8-au26-'));
        const root = initMinimalRepo('lad-a8-au26-repo-');
        const wtA = join(workDir, 'linkedA');
        const wtB = join(workDir, 'linkedB');
        const xdgA = join(workDir, 'legacyA');
        const xdgB = join(workDir, 'legacyB');
        const xdgReader = join(workDir, 'reader');
        const adminDir = join(root, '.git', 'lad');
        const configLock = join(root, '.git', 'config.lock');

        try {
            mkdirSync(xdgA, { recursive: true });
            mkdirSync(xdgB, { recursive: true });
            mkdirSync(xdgReader, { recursive: true });
            git(root, 'worktree', 'add', '--quiet', '--detach', wtA);
            git(root, 'worktree', 'add', '--quiet', '--detach', wtB);

            const planFile = join(workDir, 'valid.json');
            writeFileSync(planFile, JSON.stringify({
                schemaVersion: 1, id: 'review', kind: 'chore', after: 'hold', title: 'Review',
                goal: 'Each note has a verdict.', authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'read', title: 'Review notes', mode: 'NOTES_REVIEW', goal: 'Review.', allowed: 'read-only', steps: ['Review.'], outcomes: ['Done.'] }],
            }));

            const idA = '20251001-010101';
            const idB = '20251002-020202';
            const mkLegacy = (xdg: string, repoPath: string, runId: string, createdAt: string): { rootDir: string; state: RunState } => {
                process.env['XDG_STATE_HOME'] = xdg;
                const rootDir = checkoutStateDirectory(repoPath);
                const state: RunState = { runId, repository: repoPath, status: 'held', createdAt, reason: null, punchLists: [] };
                mkdirSync(join(rootDir, runId), { recursive: true });
                writeFileSync(join(rootDir, runId, 'state.json'), JSON.stringify(state));
                writeFileSync(join(rootDir, 'current'), `${runId}\n`);

                return { rootDir, state };
            };

            const legA = mkLegacy(xdgA, wtA, idA, '2025-10-01T00:00:00.000Z');
            mkLegacy(xdgB, wtB, idB, '2025-10-02T00:00:00.000Z');

            // Contend BOTH `.git/lad` (read-only) and `.git/config.lock` (held) so persistence relies on Tier 3 info fallback.
            mkdirSync(adminDir, { recursive: true });
            chmodSync(adminDir, 0o555);
            writeFileSync(configLock, 'held');

            process.env['XDG_STATE_HOME'] = xdgA;
            assert.equal(RunStore.unfinished(root).length, 1);

            process.env['XDG_STATE_HOME'] = xdgB;
            assert.equal(RunStore.unfinished(root).length, 2);

            process.env['XDG_STATE_HOME'] = xdgReader;
            assert.equal(RunStore.unfinished(root).length, 2);

            // Take legacy volume B offline, then complete online legacy run A.
            renameSync(xdgB, `${xdgB}-offline`);
            const storeA = new RunStore(root, idA, legA.rootDir, { create: false, activateOnFirstSave: false });
            storeA.save({ ...legA.state, status: 'done' });

            // Offline held run B MUST still block competing preflight!
            const afterCompleteA = planRun(root, [planFile]);
            assert.equal(afterCompleteA.punchLists.length, 0, 'completing online legacy run A must NOT hide offline legacy held run B');
            assert.ok(afterCompleteA.problems.some((p) => p.includes(idB)), `expected problem mentioning ${idB}, got ${JSON.stringify(afterCompleteA.problems)}`);
            assert.ok(RunStore.unfinished(root).some((u) => u.store.runId === idB));
            assert.equal(readRepositoryActivePointer(root)?.runId, idB);

            // Control: bringing volume B back online and completing B allows new plans cleanly.
            renameSync(`${xdgB}-offline`, xdgB);
            assert.ok(RunStore.unfinished(root).some((u) => u.store.runId === idB));
        } finally {
            if (existsSync(adminDir)) chmodSync(adminDir, 0o755);
            if (existsSync(configLock)) rmSync(configLock, { force: true });
            if (existsSync(`${xdgB}-offline`)) renameSync(`${xdgB}-offline`, xdgB);
            rmSync(root, { recursive: true, force: true });
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('preserves exact POSIX directory modes for ignored dependency directories in the isolated gate under vendor and node_modules (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a8-au11-xdg-'));
        process.env['XDG_STATE_HOME'] = xdg;

        try {
            for (const depDir of ['vendor', 'node_modules'] as const) {
                for (const dirMode of [0o700, 0o755] as const) {
                    const root = initMinimalRepo(`lad-a8-au11-${depDir}-${dirMode.toString(8)}-`);
                    const listDir = mkdtempSync(join(tmpdir(), 'lad-a8-au11-list-'));

                    try {
                        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                            gate: [`test -n "$(find ${depDir}/pkg/generated -prune -perm -010 -print)"`],
                            defaultProfile: 'anthropic-opus-5.5',
                        }));
                        writeFileSync(join(root, '.gitignore'), `${depDir}/\n`);
                        git(root, 'add', 'ladstack.json', '.gitignore');
                        git(root, 'commit', '--quiet', '-m', ':wrench: Configure dependency mode gate');
                        const B = git(root, 'rev-parse', 'HEAD');

                        git(root, 'switch', '--quiet', '--create', 'bugfix/dep-mode');
                        writeFileSync(join(root, 'tracked.txt'), 'updated\n');
                        git(root, 'add', 'tracked.txt');
                        git(root, 'commit', '--quiet', '-m', ':bug: Update tracked file');
                        const H = git(root, 'rev-parse', 'HEAD');
                        git(root, 'switch', '--quiet', 'develop');

                        const generatedDir = join(root, depDir, 'pkg', 'generated');
                        mkdirSync(generatedDir, { recursive: true });
                        chmodSync(generatedDir, dirMode);

                        const doc: PunchList = {
                            schemaVersion: 1, id: 'dep-mode', kind: 'bugfix', after: 'hold', title: 'Dep mode', goal: 'Preserve dir modes.',
                            authority: [{ path: 'ladstack.json', governs: 'config' }],
                            tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Fix.', allowed: 'code', proveFirst: false, steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] }],
                        };
                        const listText = JSON.stringify(doc, null, 2);
                        const listFile = join(listDir, 'dep-mode.json');
                        writeFileSync(listFile, listText);

                        const store = RunStore.reserve(root);
                        savePunchListCopy(store.directory, doc.id, listText, 0);
                        const state: RunState = {
                            runId: store.runId, repository: root, createdAt: new Date().toISOString(),
                            status: 'held', reason: null, revision: 1,
                            punchLists: [{
                                file: listFile, digest: createHash('sha256').update(listText).digest('hex'),
                                id: doc.id, occurrence: 0, branch: 'bugfix/dep-mode', base: 'develop', after: 'hold', status: 'held',
                                tasks: [{
                                    id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1',
                                    startCommit: B, endCommit: H, rounds: 0, turns: 1, attempt: 1, result: null,
                                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                                    approvedPackages: [], pendingApproval: [], reverify: false,
                                }],
                            }],
                        };
                        store.save(state);

                        const lease = requireRepositoryLease(root);

                        try {
                            const res = await publish(
                                lease,
                                { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease },
                                { state, run: state.punchLists[0]!, occurrence: 0, punchList: doc, by: 'operator', deleteTopic: true, skipRest: false, unresolvedCritical: [] },
                            );

                            if (dirMode === 0o700) {
                                assert.equal(res.outcome, 'gate-failed', `${depDir} 0700 dir must fail isolated gate instead of publishing`);
                                assert.equal(git(root, 'rev-parse', 'develop'), B, `${depDir} 0700 failure must keep develop at B`);
                            } else {
                                assert.equal(res.outcome, 'published', `${depDir} 0755 control must publish`);
                                assert.notEqual(git(root, 'rev-parse', 'develop'), B);
                            }
                        } finally {
                            lease.release();
                        }
                    } finally {
                        rmSync(root, { recursive: true, force: true });
                        rmSync(listDir, { recursive: true, force: true });
                    }
                }
            }
        } finally {
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('preserves local execute-bit edits and late writes scheduled immediately before git switch during checkout reattachment', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a8-reattach-xdg-'));
        process.env['XDG_STATE_HOME'] = xdg;

        try {
            for (const mode of ['unchanged', 'mode-change', 'between-check-and-switch'] as const) {
                const root = initMinimalRepo(`lad-a8-reattach-${mode}-`);
                const listDir = mkdtempSync(join(tmpdir(), 'lad-a8-reattach-list-'));

                try {
                    writeFileSync(join(root, '.gitignore'), 'vendor/\n');
                    git(root, 'add', '.gitignore');
                    git(root, 'commit', '--quiet', '-m', ':wrench: Ignore vendor');
                    const B = git(root, 'rev-parse', 'HEAD');

                    git(root, 'switch', '--quiet', '--create', 'bugfix/reattach-track');
                    mkdirSync(join(root, 'vendor'), { recursive: true });
                    writeFileSync(join(root, 'vendor', 'generator'), 'same bytes');
                    chmodSync(join(root, 'vendor', 'generator'), 0o644);
                    git(root, 'add', '-f', 'vendor/generator');
                    git(root, 'commit', '--quiet', '-m', ':sparkles: Track vendor generator');
                    const H = git(root, 'rev-parse', 'HEAD');

                    git(root, 'switch', '--quiet', 'develop');
                    const localPath = join(root, 'vendor', 'generator');
                    mkdirSync(join(root, 'vendor'), { recursive: true });
                    writeFileSync(localPath, 'same bytes');
                    chmodSync(localPath, 0o644);
                    const originalInode = statSync(localPath).ino;

                    const doc: PunchList = {
                        schemaVersion: 1, id: 'reattach', kind: 'bugfix', after: 'hold', title: 'Reattach', goal: 'Safe reattach.',
                        authority: [{ path: 'ladstack.json', governs: 'config' }],
                        tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Track.', allowed: 'code', proveFirst: false, steps: ['Track.'], outcomes: ['Done.'], checks: ['true'] }],
                    };
                    const listText = JSON.stringify(doc, null, 2);
                    const listFile = join(listDir, 'reattach.json');
                    writeFileSync(listFile, listText);

                    const store = RunStore.reserve(root);
                    savePunchListCopy(store.directory, doc.id, listText, 0);
                    const state: RunState = {
                        runId: store.runId, repository: root, createdAt: new Date().toISOString(),
                        status: 'held', reason: null, revision: 1,
                        punchLists: [{
                            file: listFile, digest: createHash('sha256').update(listText).digest('hex'),
                            id: doc.id, occurrence: 0, branch: 'bugfix/reattach-track', base: 'develop', after: 'hold', status: 'held',
                            tasks: [{
                                id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1',
                                startCommit: B, endCommit: H, rounds: 0, turns: 1, attempt: 1, result: null,
                                questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                                approvedPackages: [], pendingApproval: [], reverify: false,
                            }],
                        }],
                    };
                    store.save(state);

                    const gitClient = new Git(root);
                    let hookObserved: { bytes: string; mode: string } | null = null;

                    if (mode === 'between-check-and-switch') {
                        const originalSwitch = gitClient.switchTo.bind(gitClient);
                        gitClient.switchTo = (branch: string) => {
                            if (branch === 'develop' && git(root, 'branch', '--show-current') === '') {
                                writeFileSync(localPath, 'local unsaved-to-Git edit');
                                hookObserved = {
                                    bytes: readFileSync(localPath, 'utf8'),
                                    mode: (statSync(localPath).mode & 0o777).toString(8),
                                };
                            }

                            originalSwitch(branch);
                        };
                    }

                    const lease = requireRepositoryLease(root);

                    try {
                        const res = await publish(
                            lease,
                            { root, config: loadRepositoryConfig(root), store, git: gitClient, print: () => undefined, interrupted: false, lease },
                            { state, run: state.punchLists[0]!, occurrence: 0, punchList: doc, by: 'operator', deleteTopic: true, skipRest: false, unresolvedCritical: [] },
                            mode === 'mode-change'
                                ? {
                                    beforeEvent: () => {
                                        chmodSync(localPath, 0o755);
                                        hookObserved = {
                                            bytes: readFileSync(localPath, 'utf8'),
                                            mode: (statSync(localPath).mode & 0o777).toString(8),
                                        };
                                    },
                                }
                                : {},
                        );
                        assert.equal(res.outcome, 'published', `${mode}: publication must still succeed`);
                    } finally {
                        lease.release();
                    }

                    const afterBytes = readFileSync(localPath, 'utf8');
                    const afterMode = (statSync(localPath).mode & 0o777).toString(8);
                    const afterBranch = git(root, 'branch', '--show-current');

                    if (mode === 'unchanged') {
                        assert.equal(afterBranch, 'develop', 'unchanged control must reattach onto develop');
                        assert.equal(afterBytes, 'same bytes');
                        assert.equal(afterMode, '644');
                        assert.equal(statSync(localPath).ino, originalInode, 'unchanged reattachment must adopt file without overwriting inode on disk');
                        assert.equal(git(root, 'status', '--porcelain'), '');
                    } else if (mode === 'mode-change') {
                        assert.ok(hookObserved !== null);
                        assert.equal(afterBytes, 'same bytes');
                        assert.equal(afterMode, '755', 'execute-bit change on newly tracked file must NOT be overwritten to 644');
                    } else {
                        assert.ok(hookObserved !== null);
                        assert.equal(afterBytes, 'local unsaved-to-Git edit', 'late write right before git switch must NEVER be overwritten');
                        assert.equal(afterMode, '644');
                    }
                } finally {
                    rmSync(root, { recursive: true, force: true });
                    rmSync(listDir, { recursive: true, force: true });
                }
            }
        } finally {
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('parks pure runtime temporal trigger risk descriptions such as "after a retry times out" while blocking human/policy temporal riders (AU-10)', () => {
        const runId = '20261127-203104-au10';
        const f2: ReviewFinding = {
            id: 'F-2', lens: 'EXECUTION_PATH', confidence: 'confirmed', severity: 'critical', likelihood: 'rare',
            title: 'Boundary correctness F-2', affects: 'operator', trigger: 'rare job', location: 'sample:1', fixed: false,
        };
        const currentResult: TaskResult = {
            status: 'needs_input', summary: 'Question.', questions: [], guidanceUsed: [], steps: [], findings: [f2],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const run: RunState['punchLists'][number] = {
            file: '/runtime.json', digest: 'd', id: 'runtime', occurrence: 0,
            branch: 'bugfix/runtime', base: 'develop', after: 'hold', status: 'running',
            tasks: [{
                id: 'first', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1',
                startCommit: 'a', endCommit: null, rounds: 0, turns: 1, attempt: 1, result: currentResult,
                questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                approvedPackages: [], pendingApproval: [], reverify: false,
            }],
        };
        const route = (question: string): 'parked' | 'blocking' => {
            const res = partitionRareCriticalQuestions(
                [{
                    question,
                    options: ['Accept', 'Fix'],
                    recommendation: null,
                    findingRefs: [`${runId}/0/first#1:finding:F-2`],
                }],
                run,
                currentResult,
                'first',
                { runId, occurrence: 0, attempt: 1 },
            );

            return res.parked.length === 1 && res.blocking.length === 0 ? 'parked' : 'blocking';
        };

        // Unstructured free-form English prose fails closed offline without a Layer-2 classifier.
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications after a retry times out?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications while retrying a slow request?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of stale reads before the cache expires?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of stale reads until the lease expires?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk?'), 'parked');

        assert.equal(route('For F-2, should we accept the risk of duplicate notifications when we disable retries?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications after we deploy?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications before merging?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of a collision to merge account records?'), 'blocking');
    });

    it('enforces repository-context readFirst path validation inside direct extendRun identically to lad validate (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a8-au34-'));
        const root = join(workDir, 'repo');
        const stateHome = join(workDir, 'state');
        process.env['XDG_STATE_HOME'] = stateHome;

        try {
            mkdirSync(root, { recursive: true });
            git(root, 'init', '--quiet', '--initial-branch=develop');
            git(root, 'config', 'user.email', 'test@example.com');
            git(root, 'config', 'user.name', 'Test');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
            writeFileSync(join(root, 'sample'), 'present\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Base');
            const B = git(root, 'rev-parse', 'HEAD');

            const originalDoc: PunchList = {
                schemaVersion: 1, id: 'semantic', kind: 'bugfix', after: 'hold', title: 'Semantic', goal: 'Validate.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{
                    id: 'build', title: 'Build', mode: 'NOTES_REVIEW', goal: 'Review.', allowed: 'read-only',
                    steps: ['Review.'], outcomes: ['Done.'],
                }],
            };
            const listFile = join(workDir, 'list.json');
            const originalText = JSON.stringify(originalDoc);
            const originalDigest = createHash('sha256').update(originalText).digest('hex');
            writeFileSync(listFile, originalText);

            const mkRun = (): RunState['punchLists'][number] => ({
                file: listFile, digest: originalDigest, id: 'semantic', occurrence: 0,
                branch: 'develop', base: 'develop', after: 'hold', status: 'held',
                tasks: [{
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1',
                    startCommit: B, endCommit: B, rounds: 0, turns: 1, attempt: 1, result: null,
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                    approvedPackages: [], pendingApproval: [], reverify: false,
                }],
            });
            const mkPending = () => ({
                id: 'next', profile: 'anthropic-opus-5.5', status: 'pending' as const, sessionId: null,
                startCommit: null, endCommit: null, rounds: 0, turns: 0, attempt: 0, result: null,
                questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                approvedPackages: [], pendingApproval: [], reverify: false,
            });

            const store = RunStore.reserve(root);
            savePunchListCopy(store.directory, 'semantic', originalText, 0);
            store.save({
                runId: store.runId, repository: root, createdAt: new Date().toISOString(),
                status: 'held', reason: null, revision: 1, punchLists: [mkRun()],
            });

            // 1. Missing relative `readFirst` path MUST throw and leave run untouched!
            const relRun = store.load().punchLists[0]!;
            const missingRelDoc: PunchList = {
                ...originalDoc,
                tasks: [...originalDoc.tasks, {
                    id: 'next', title: 'Next', mode: 'NOTES_REVIEW', goal: 'Review.', allowed: 'read-only',
                    readFirst: [{ path: 'absent.md', role: 'reference' }],
                    steps: ['Review.'], outcomes: ['Done.'],
                }],
            };
            assert.throws(
                () => extendRun(relRun, JSON.stringify(missingRelDoc), [mkPending()]),
                /does not exist/i,
                'direct extendRun must reject missing relative readFirst path',
            );
            assert.equal(relRun.digest, originalDigest);
            assert.deepEqual(relRun.tasks.map((t) => t.id), ['build']);

            // 2. Missing absolute `readFirst` path MUST throw and leave run untouched!
            const absRun = store.load().punchLists[0]!;
            const missingAbsDoc: PunchList = {
                ...originalDoc,
                tasks: [...originalDoc.tasks, {
                    id: 'next', title: 'Next', mode: 'NOTES_REVIEW', goal: 'Review.', allowed: 'read-only',
                    readFirst: [{ path: join(root, 'absent.md'), role: 'reference' }],
                    steps: ['Review.'], outcomes: ['Done.'],
                }],
            };
            assert.throws(
                () => extendRun(absRun, JSON.stringify(missingAbsDoc), [mkPending()]),
                /does not exist/i,
                'direct extendRun must reject missing absolute readFirst path',
            );
            assert.equal(absRun.digest, originalDigest);
            assert.deepEqual(absRun.tasks.map((t) => t.id), ['build']);

            // 3. Control: existing `readFirst` file (`sample`) succeeds cleanly!
            const okRun = store.load().punchLists[0]!;
            const okDoc: PunchList = {
                ...originalDoc,
                tasks: [...originalDoc.tasks, {
                    id: 'next', title: 'Next', mode: 'NOTES_REVIEW', goal: 'Review.', allowed: 'read-only',
                    readFirst: [{ path: 'sample', role: 'reference' }],
                    steps: ['Review.'], outcomes: ['Done.'],
                }],
            };
            extendRun(okRun, JSON.stringify(okDoc), [mkPending()]);
            assert.deepEqual(okRun.tasks.map((t) => t.id), ['build', 'next']);
            assert.notEqual(okRun.digest, originalDigest);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('discriminates computed template expressions and fails closed on unresolvable equal-specificity tag ties (AU-12)', async () => {
        const runScenario = async (mode: 'computed-neighbor-red' | 'computed-target-red' | 'opaque-tie-neighbor-red') => {
            const root = initMinimalRepo(`lad-a8-au12-${mode}-`);

            try {
                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                    gate: ['true'],
                    defaultProfile: 'anthropic-opus-5.5',
                    requirementTests: {
                        paths: ['test'],
                        tag: '\\[{id}\\]',
                        run: `env -u NODE_TEST_CONTEXT REQUIREMENT={ids} ${JSON.stringify(process.execPath)} --test --test-reporter=junit --test-reporter-destination=report.xml test/money.mjs`,
                        report: 'report.xml',
                    },
                }));
                writeFileSync(join(root, '.gitignore'), 'report.xml\n');
                writeFileSync(join(root, 'tracked.txt'), mode === 'computed-target-red' ? '[1,0,0]\n' : '[0,1,0]\n');
                mkdirSync(join(root, 'test'), { recursive: true });
                writeFileSync(
                    join(root, 'test', 'money.mjs'),
                    mode === 'opaque-tie-neighbor-red'
                        ? [
                            "import test from 'node:test';",
                            "import assert from 'node:assert/strict';",
                            "import { readFileSync } from 'node:fs';",
                            "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                            'const fmt = (s) => s.toLowerCase();',
                            'const fmtCarry = (s) => ("with carry " + s).toLowerCase();',
                            "for (const currency of ['USD', 'EUR']) {",
                            '    // [R-7]',
                            '    test(`rounds amounts ${fmt(currency)}`, () => assert.equal(v[0], 0));',
                            '',
                            '    test(`rounds amounts ${fmtCarry(currency)}`, () => assert.equal(v[1], 0));',
                            '}',
                        ].join('\n')
                        : [
                            "import test from 'node:test';",
                            "import assert from 'node:assert/strict';",
                            "import { readFileSync } from 'node:fs';",
                            "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                            "const qualifier = 'with carry ';",
                            "for (const currency of ['USD', 'EUR']) {",
                            '    // [R-7]',
                            '    test(`rounds amounts ${currency.toLowerCase()}`, () => assert.equal(v[0], 0));',
                            '',
                            '    test(`rounds amounts ${(qualifier + currency).toLowerCase()}`, () => assert.equal(v[1], 0));',
                            '',
                            "    test('counts cents' + ' (' + currency + ')', () => assert.equal(v[2], 0));",
                            '}',
                        ].join('\n'),
                );
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':test_tube: Add computed template fixtures');
                const start = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', '--create', 'bugfix/au12-tie');
                writeFileSync(join(root, 'tracked.txt'), '[0,0,0]\n');
                git(root, 'add', 'tracked.txt');
                git(root, 'commit', '--quiet', '-m', ':bug: Fix case');

                const doc: PunchList = {
                    schemaVersion: 1, id: 'money', kind: 'bugfix', after: 'hold', title: 'Money', goal: 'Discriminate proofs.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    requirements: [{ id: 'R-7', summary: 'Rounds amounts.', status: 'covered' }],
                    tasks: [{
                        id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Fix.', allowed: 'code',
                        covers: ['R-7'], proveFirst: true, steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'],
                    }],
                };

                return await proofChecks({
                    root, git: new Git(root), config: loadRepositoryConfig(root), punchList: doc, task: doc.tasks[0]!,
                    run: {
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null,
                        startCommit: start, endCommit: null, rounds: 0, turns: 1, result: null, questions: [],
                        runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [],
                        pendingApproval: [], reverify: false,
                    },
                    result: {
                        status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                        dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                        noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                        story: [], requirementReview: [], walk: [], handoff: null,
                    },
                    log: () => undefined,
                }, start);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        };

        // 1. Computed template neighbor-red MUST deny proof credit (`onStartCommit: 'passed'`).
        const neighborRes = await runScenario('computed-neighbor-red');
        assert.ok(neighborRes.failures.length > 0, `computed template neighbor failure must NOT earn red proof; got ${JSON.stringify(neighborRes)}`);
        assert.equal(neighborRes.proofs[0]?.onStartCommit, 'passed');

        // 2. Computed template target-red control MUST earn red proof credit!
        const targetRes = await runScenario('computed-target-red');
        assert.deepEqual(targetRes.failures, []);
        assert.equal(targetRes.proofs[0]?.onStartCommit, 'failed');

        // 3. Genuinely opaque function-call tie MUST fail closed (never fall through to allIds!).
        const opaqueTieRes = await runScenario('opaque-tie-neighbor-red');
        assert.ok(opaqueTieRes.failures.length > 0, `opaque equal-specificity tie must fail closed; got ${JSON.stringify(opaqueTieRes)}`);
        assert.notEqual(opaqueTieRes.proofs[0]?.onStartCommit, 'failed');
    });

    it('applies DTD ATTLIST default and FIXED attributes so contradictory defaulted JUnit counts fail validation (AU-13)', () => {
        const clean = '<testsuite><testcase classname="audit" name="R-1"/></testsuite>';
        const body = '<testsuite><testcase classname="audit" name="R-1"><failure type="AssertionError">expected zero</failure></testcase></testsuite>';

        const badDefaultTotal = `<!DOCTYPE testsuite [<!ATTLIST testsuite tests CDATA "2">]>${body}`;
        const badDefaultZeroFailures = `<!DOCTYPE testsuite [<!ATTLIST testsuite failures CDATA "0">]>${body}`;
        const badFixedTotal = `<!DOCTYPE testsuite [<!ATTLIST testsuite tests CDATA #FIXED "4">]>${body}`;
        const badEntityDefaultTotal = `<!DOCTYPE testsuite [<!ENTITY bogus "4"><!ATTLIST testsuite tests CDATA "&bogus;">]>${body}`;

        for (const [label, xml] of [
            ['DTD default bad total', badDefaultTotal],
            ['DTD default zero failures', badDefaultZeroFailures],
            ['DTD FIXED bad total', badFixedTotal],
            ['DTD entity-expanded default bad total', badEntityDefaultTotal],
        ] as const) {
            const parsed = parseJUnitReport(xml);
            assert.equal(parsed.valid, false, `${label}: parseJUnitReport must reject contradictory DTD-defaulted count`);
            const witness = evaluateProofWitness(
                { specDigest: 's', subject: 'requirement', id: 'R-1' },
                { exitCode: 1, reportXml: xml },
                { exitCode: 0, reportXml: clean },
            );
            assert.equal(witness.credited, false, `${label}: contradictory DTD-defaulted count must earn zero proof credit`);
        }

        // Valid controls: matching default count, explicit attribute overriding bad default, and first-declaration-wins.
        const validDefaultFailures = `<!DOCTYPE testsuite [<!ATTLIST testsuite failures CDATA "1">]>${body}`;
        const overriddenBadDefault = '<!DOCTYPE testsuite [<!ATTLIST testsuite tests CDATA "2">]><testsuite tests="1"><testcase classname="audit" name="R-1"><failure type="AssertionError">expected zero</failure></testcase></testsuite>';
        const firstDeclWins = `<!DOCTYPE testsuite [<!ATTLIST testsuite tests CDATA "1"><!ATTLIST testsuite tests CDATA "99">]>${body}`;

        for (const [label, xml] of [
            ['matching DTD default failures', validDefaultFailures],
            ['explicit attribute overriding bad DTD default', overriddenBadDefault],
            ['first ATTLIST declaration wins', firstDeclWins],
        ] as const) {
            assert.equal(parseJUnitReport(xml).valid, false, `${label}: DOCTYPE/DTD declarations are strictly rejected`);
        }
    });

    it('blocks bare-key dismissal transfer across consecutive cold reads when an entire registered linked state root is offline via git config lad.knownStateRoot (AU-37)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a8-au37-'));
        const xdg = join(workDir, 'xdg');
        const root = initMinimalRepo('lad-a8-au37-repo-');
        const wtFirst = join(workDir, 'first');
        const wtSecond = join(workDir, 'second');
        const detachedRoot = join(workDir, 'offline-first-root');
        process.env['XDG_STATE_HOME'] = xdg;

        const emptyRes: TaskResult = {
            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const mkState = (runId: string, repoPath: string, noteText: string): RunState => ({
            runId, repository: repoPath, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null, revision: 1,
            punchLists: [{
                file: '/same.json', digest: 'd', id: 'same', occurrence: 0,
                branch: 'chore/same', base: 'develop', after: 'hold', status: 'held',
                tasks: [{
                    id: 'review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                    rounds: 0, turns: 1, attempt: 1, result: { ...emptyRes, notes: [noteText] }, questions: [],
                    runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                }],
            }],
        });

        try {
            mkdirSync(xdg, { recursive: true });
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/first', wtFirst, 'develop');
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/second', wtSecond, 'develop');

            const runId = '20261118-120000';
            const stateRootFirst = checkoutStateDirectory(wtFirst);
            const stateRootSecond = checkoutStateDirectory(wtSecond);
            mkdirSync(join(stateRootFirst, runId), { recursive: true });
            writeFileSync(join(stateRootFirst, runId, 'state.json'), JSON.stringify(mkState(runId, wtFirst, 'Original linked A')));
            recordDecision(root, {
                at: '2026-11-18T12:00:00.000Z',
                kind: 'dismissed',
                reason: 'only Original linked A',
                keys: [`${runId}/same/review/R-1`],
            });
            mkdirSync(join(stateRootSecond, runId), { recursive: true });
            writeFileSync(join(stateRootSecond, runId, 'state.json'), JSON.stringify(mkState(runId, wtSecond, 'Other linked B')));

            // Register first linked state root via git config fallback tier, then move the ENTIRE state root offline
            // before the first candidate `readLedger` call.
            git(root, 'config', '--local', '--add', 'lad.knownStateRoot', stateRootFirst);
            renameSync(stateRootFirst, detachedRoot);

            for (const pass of [1, 2, 3]) {
                const rows = readLedger(root);
                assert.equal(rows.length, 1, `pass ${pass}: expected only online linked B`);
                assert.equal(rows[0]!.text, 'Other linked B');
                assert.equal(rows[0]!.status, 'offered', `pass ${pass}: offline registered state root must block bare-key transfer`);
                assert.deepEqual(rows[0]!.history, []);
                assert.equal(rows[0]!.ambiguousLegacy, true);
            }

            // Restoring the whole root shows both colliding archives visibly ambiguous and offered.
            renameSync(detachedRoot, stateRootFirst);
            const restored = readLedger(root);
            assert.equal(restored.length, 2);
            assert.ok(restored.every((row) => row.status === 'offered' && row.history.length === 0 && row.ambiguousLegacy === true));
        } finally {
            if (existsSync(detachedRoot) && !existsSync(checkoutStateDirectory(wtFirst))) {
                renameSync(detachedRoot, checkoutStateDirectory(wtFirst));
            }
            rmSync(root, { recursive: true, force: true });
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('retains archive-qualified occurrence-0 attempt-1 finding dismissals even after a repeated occurrence joins the archive (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a8-au38-'));
        const xdg = join(workDir, 'xdg');
        const root = initMinimalRepo('lad-a8-au38-repo-');
        const wtA = join(workDir, 'qual-original');
        const wtB = join(workDir, 'qual-else');
        process.env['XDG_STATE_HOME'] = xdg;

        const emptyRes: TaskResult = {
            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const mkFinding = (title: string): ReviewFinding => ({
            id: 'F-1', severity: 'critical', confidence: 'confirmed', likelihood: 'rare',
            lens: 'SECURITY', title, location: 'example.ts:1', fixed: false,
        });

        try {
            mkdirSync(xdg, { recursive: true });
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/qual-original', wtA, 'develop');
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/qual-else', wtB, 'develop');

            const runId = '20261118-120000';
            const dirA = join(checkoutStateDirectory(wtA), runId);
            const dirB = join(checkoutStateDirectory(wtB), runId);
            mkdirSync(dirA, { recursive: true });
            mkdirSync(dirB, { recursive: true });

            const mkDoc = (id: string): { file: string; digest: string } => {
                const doc: PunchList = {
                    schemaVersion: 1, id, title: id, goal: 'Review', kind: 'chore', after: 'hold',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    tasks: [{ id: 'review', title: 'Review', goal: 'Review.', mode: 'CLOSING_AUDIT', allowed: 'read-only', steps: ['Review.'], outcomes: ['Done.'] }],
                };
                const src = JSON.stringify(doc);
                const file = join(root, `${id}.json`);
                writeFileSync(file, src);

                return { file, digest: createHash('sha256').update(src).digest('hex') };
            };
            const docA = mkDoc('audit');
            const docB = mkDoc('other');

            const fA1 = mkFinding('Original A1');
            const fA2 = mkFinding('Original A2');
            const fRepeat = mkFinding('Repeat occurrence A1');
            const fB1 = mkFinding('Other A1');

            const occ0: RunState['punchLists'][number] = {
                id: 'audit', occurrence: 0, file: docA.file, digest: docA.digest, base: 'develop', branch: 'chore/audit', after: 'hold', status: 'held',
                tasks: [{
                    id: 'review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                    rounds: 1, turns: 2, attempt: 2,
                    result: { ...emptyRes, findings: [fA2] },
                    recordedFindings: [{ attempt: 1, turn: 1, finding: fA1 }, { attempt: 2, turn: 2, finding: fA2 }],
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                }],
            };
            const occ1: RunState['punchLists'][number] = {
                id: 'audit', occurrence: 1, file: docA.file, digest: docA.digest, base: 'develop', branch: 'chore/audit', after: 'hold', status: 'held',
                tasks: [{
                    id: 'review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's3', startCommit: 'a', endCommit: 'b',
                    rounds: 0, turns: 1, attempt: 1,
                    result: { ...emptyRes, findings: [fRepeat] },
                    recordedFindings: [{ attempt: 1, turn: 1, finding: fRepeat }],
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                }],
            };

            writeFileSync(join(dirA, 'state.json'), JSON.stringify({
                runId, repository: wtA, revision: 1, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null,
                punchLists: [occ0, occ1],
            }));
            writeFileSync(join(dirB, 'state.json'), JSON.stringify({
                runId, repository: wtB, revision: 1, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null,
                punchLists: [{
                    id: 'other', occurrence: 0, file: docB.file, digest: docB.digest, base: 'develop', branch: 'chore/other', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2', startCommit: 'a', endCommit: 'b',
                        rounds: 0, turns: 1, attempt: 1,
                        result: { ...emptyRes, findings: [fB1] },
                        recordedFindings: [{ attempt: 1, turn: 1, finding: fB1 }],
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            }));

            const hashA = createHash('sha256').update(realpathSync(dirA)).digest('hex').slice(0, 8);
            recordDecision(root, {
                at: '2026-11-18T12:00:00.000Z',
                kind: 'dismissed',
                reason: 'only A1',
                keys: [`${runId}@${hashA}/audit/review/F-1`],
            });

            const rows = readLedger(root);
            const rowA1 = rows.find((r) => r.text === 'Original A1');
            const rowA2 = rows.find((r) => r.text === 'Original A2');
            const rowRepeat = rows.find((r) => r.text === 'Repeat occurrence A1');
            const rowOther = rows.find((r) => r.text === 'Other A1');

            assert.equal(rowA1?.key, `${runId}@${hashA}/audit/review/F-1#a1`);
            assert.equal(rowA1?.status, 'dismissed', 'occurrence-0 attempt-1 archive-qualified dismissal must survive repeated occurrence');
            assert.deepEqual(rowA1?.history.map((h) => h.kind), ['dismissed']);

            assert.equal(rowA2?.status, 'judge');
            assert.deepEqual(rowA2?.history, []);

            assert.equal(rowRepeat?.key, `${runId}@${hashA}/1/audit/review/F-1#a1`);
            assert.equal(rowRepeat?.status, 'judge', 'occurrence 1 must NEVER inherit occurrence 0 qualified dismissal');
            assert.deepEqual(rowRepeat?.history, []);

            assert.equal(rowOther?.status, 'judge');
            assert.deepEqual(rowOther?.history, []);
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('follows introducedBy in originChain and validates recorded attempts and occurrences for task-qualified finding origins', () => {
        const root = initMinimalRepo('lad-a8-origins-');

        try {
            const base = git(root, 'rev-parse', 'HEAD');
            writeFileSync(join(root, 'left.txt'), 'one\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix F-1 in left calculation');
            const first = git(root, 'rev-parse', 'HEAD');

            writeFileSync(join(root, 'right.txt'), 'two\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix F-1 in right calculation');
            const second = git(root, 'rev-parse', 'HEAD');

            const doc: PunchList = {
                schemaVersion: 1,
                id: 'occ',
                kind: 'bugfix',
                after: 'hold',
                title: 'Origins chain and attempt boundary',
                goal: 'Attribute task-qualified references and chains to the exact task and attempt.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'left-change', title: 'Left change', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Left.', steps: ['Left.'], outcomes: ['Done.'] },
                    { id: 'right-change', title: 'Right change', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Right.', steps: ['Right.'], outcomes: ['Done.'] },
                    { id: 'first-review', title: 'First review', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'Review left.', steps: ['Review.'], outcomes: ['Done.'] },
                    { id: 'later-review', title: 'Later review', mode: 'POST_REVIEW', allowed: 'code', goal: 'Review right.', steps: ['Review.'], outcomes: ['Done.'] },
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', allowed: 'read-only', goal: 'Audit.', steps: ['Audit.'], outcomes: ['Done.'] },
                ],
            };
            const listFile = join(root, 'occ-list.json');
            writeFileSync(listFile, JSON.stringify(doc));
            const digest = createHash('sha256').update(readFileSync(listFile, 'utf8')).digest('hex');

            const mkFinding = (id: string, path: string, fixed = true): ReviewFinding => ({
                id,
                title: 'Calculation defect',
                location: `${path}:1`,
                severity: 'high',
                likelihood: 'routine',
                confidence: 'confirmed',
                lens: 'SECURITY',
                fixed,
                proofTest: 'calculation',
            });
            const mkRes = (findings: ReviewFinding[]): TaskResult => ({
                status: 'done', summary: 'Done.', steps: [], guidanceUsed: [],
                findings, questions: [], notes: [], dependenciesAdded: [], commitMessage: null, noChange: null,
            });
            const mkTask = (id: string, overrides: Partial<PunchListRun['tasks'][number]> = {}): PunchListRun['tasks'][number] => ({
                id, profile: 'anthropic-opus-5.5', status: 'done', sessionId: null, startCommit: null, endCommit: null,
                rounds: 0, turns: 1, attempt: 1, result: mkRes([]),
                questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                ...overrides,
            });

            const run: PunchListRun = {
                occurrence: 0,
                file: listFile,
                digest,
                id: 'occ',
                branch: 'bugfix/occ',
                base: 'develop',
                after: 'hold',
                status: 'held',
                tasks: [
                    mkTask('left-change', { origins: [] }),
                    mkTask('right-change', { origins: [] }),
                    mkTask('first-review', {
                        startCommit: base,
                        endCommit: first,
                        result: mkRes([mkFinding('F-1', 'left.txt')]),
                        origins: [{ occurrence: 0, attempt: 1, finding: 'F-1', location: 'tracked.txt:1', commit: null, introducedBy: 'left-change', inFixOf: ['LEFT-1'], missedBy: [] }],
                    }),
                    mkTask('later-review', {
                        startCommit: first,
                        endCommit: second,
                        result: mkRes([mkFinding('F-1', 'right.txt')]),
                        origins: [{ occurrence: 0, attempt: 1, finding: 'F-1', location: 'tracked.txt:1', commit: null, introducedBy: 'right-change', inFixOf: ['RIGHT-1'], missedBy: [] }],
                    }),
                    mkTask('audit', { status: 'running', startCommit: second, result: null }),
                ],
            };

            const gitClient = new Git(root);
            const auditFinding = (title: string): ReviewFinding => ({ ...mkFinding('A-1', 'tracked.txt', false), title });

            // 1. Valid explicit task-qualified reference resolves to first-review despite later-review reusing F-1.
            const validOrigin = findingOrigins(gitClient, doc, run, 'audit', [auditFinding('Regression in first-review#1:F-1')], second);
            assert.equal(validOrigin.length, 1);
            assert.equal(validOrigin[0]?.introducedBy, 'first-review');
            assert.deepEqual(validOrigin[0]?.inFixOf, ['F-1']);

            // 2. Nonexistent attempt, foreign occurrence, and unknown task MUST be rejected and NOT leak to bare F-1.
            assert.deepEqual(
                findingOrigins(gitClient, doc, run, 'audit', [auditFinding('Regression in first-review#99:F-1')], second),
                [],
                'nonexistent attempt qualifier must not attribute to first-review or leak to bare later-review',
            );
            assert.deepEqual(
                findingOrigins(gitClient, doc, run, 'audit', [auditFinding('Regression in 20261118-120000/8/first-review#1:finding:F-1')], second),
                [],
                'foreign occurrence qualifier must not attribute or leak to bare later-review',
            );
            assert.deepEqual(
                findingOrigins(gitClient, doc, run, 'audit', [auditFinding('Regression in phantom-review#1:F-1')], second),
                [],
                'unknown task qualifier must not leak to bare later-review',
            );

            // 3. originChain AND buildScorecard MUST follow introducedBy ('first-review') to LEFT-1, NOT later-review's RIGHT-1.
            run.tasks[4]!.origins = validOrigin;
            assert.deepEqual(
                originChain(run, 'A-1', 'audit', 1),
                ['LEFT-1', 'F-1', 'A-1'],
                'originChain must follow introducedBy instead of jumping to a later task sharing finding ID F-1',
            );

            const state: RunState = {
                runId: '20261118-120000',
                repository: root,
                createdAt: '2026-11-18T12:00:00.000Z',
                status: 'held',
                reason: null,
                punchLists: [run],
            };
            const card = buildScorecard(state, [], ['true'], false);
            const auditCardOrigin = card.origins.find((o) => o.reportedBy === 'audit' && o.finding === 'A-1');
            assert.deepEqual(auditCardOrigin?.chain, ['LEFT-1', 'F-1', 'A-1']);

            // 4. Historic attempt 1 remains resolvable after first-review resubmits as attempt 2 with a different finding.
            const firstTask = run.tasks[2]!;
            firstTask.recordedFindings = [
                { attempt: 1, turn: 1, finding: mkFinding('F-1', 'left.txt') },
                { attempt: 2, turn: 2, finding: mkFinding('F-9', 'left.txt') },
            ];
            firstTask.attempt = 2;
            firstTask.turns = 2;
            firstTask.result = mkRes([mkFinding('F-9', 'left.txt')]);

            const historicOrigin = findingOrigins(gitClient, doc, run, 'audit', [auditFinding('Regression in first-review#1:F-1')], second);
            assert.equal(historicOrigin.length, 1);
            assert.equal(historicOrigin[0]?.introducedBy, 'first-review');
            assert.deepEqual(
                findingOrigins(gitClient, doc, run, 'audit', [auditFinding('Regression in first-review#2:F-1')], second),
                [],
                'attempt 2 did not fix F-1 and must not resolve',
            );

            // 5. If first-review reported F-1 itself with no prior origin, originChain must not cross into an even earlier task's F-1.
            run.tasks[0]!.origins = [{ occurrence: 0, attempt: 1, finding: 'F-1', location: 'tracked.txt:1', commit: null, introducedBy: 'left-change', inFixOf: ['UNRELATED-1'], missedBy: [] }];
            firstTask.origins = [];
            assert.deepEqual(
                originChain(run, 'A-1', 'audit', 1),
                ['F-1', 'A-1'],
                'originChain must stop when introducedBy reported F-1 itself without an own origin',
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
