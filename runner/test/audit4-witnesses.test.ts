import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateProofWitness, findingReviewProblems, parseJUnitReport, proofChecks, ProofRestoreError, verifyTask } from '../src/checks.ts';
import { planRun, runCommand } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { extendRun } from '../src/extend.ts';
import { unresolvedCriticalSubjects } from '../src/findings.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { readLedger, recordDecision } from '../src/ledger.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import { publish, reconcile } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { drive, mergeHeldBranchDetailed, partitionRareCriticalQuestions } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { checkoutStateDirectory, RunStore } from '../src/state.ts';
import type { RunState } from '../src/state.ts';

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
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Base');

    return root;
}

function validPunchList(id: string): PunchList {
    return {
        schemaVersion: 1,
        id,
        kind: 'chore',
        after: 'hold',
        title: `List ${id}`,
        goal: 'Goal.',
        authority: [{ path: 'ladstack.json', governs: 'config' }],
        tasks: [{
            id: 'build',
            title: 'Build',
            mode: 'FEATURE_IMPLEMENTATION',
            goal: 'Done.',
            allowed: 'code',
            steps: ['Do it.'],
            outcomes: ['Done.'],
            checks: ['true'],
        }],
    };
}

describe('Closing Audit 4 independent witnesses', () => {
    it('keeps a first-run pending-activation snapshot visible and blocks competing plans after switching XDG roots (AU-54)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdgA = mkdtempSync(join(tmpdir(), 'lad-a4-au54-a-'));
        const xdgB = mkdtempSync(join(tmpdir(), 'lad-a4-au54-b-'));

        process.env['XDG_STATE_HOME'] = xdgA;

        try {
            const root = initMinimalRepo('lad-a4-au54-repo-');
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au54-list-')), 'next.json');

            writeFileSync(listFile, JSON.stringify(validPunchList('next-list')));

            // First run EVER in fresh custom XDG A fails activation with EACCES.
            const first = RunStore.reserve(root, new Date('2026-11-27T01:00:00.000Z'));
            const state: RunState = {
                runId: first.runId,
                repository: root,
                createdAt: '2026-11-27T01:00:00.000Z',
                status: 'running',
                reason: null,
                punchLists: [],
            };

            chmodSync(first.baseDirectory, 0o555);

            try {
                assert.throws(() => first.save(state), /EACCES|permission denied|lock/i);
            } finally {
                chmodSync(first.baseDirectory, 0o755);
            }

            assert.equal(existsSync(join(first.directory, '.activation-pending')), true);

            // Leased `lad run` in XDG A must refuse starting a second run AND recover the pending activation!
            const startExitInA = await runCommand('run', ['--repo', root, listFile]);

            assert.equal(startExitInA, 1);
            assert.equal(existsSync(join(first.directory, '.activation-pending')), false, 'leased lad run must recover pending activation marker (AU-54)');

            // Switch to fresh custom XDG B: discovery and valid plan preflight MUST STILL see the run from A!
            process.env['XDG_STATE_HOME'] = xdgB;

            assert.equal(RunStore.latest(root)?.runId, first.runId, 'XDG B must discover first-run pending-activation snapshot from XDG A (AU-54)');
            assert.deepEqual(
                RunStore.unfinished(root).map((entry) => entry.state.runId),
                [first.runId],
                'XDG B must list the unfinished run from XDG A (AU-54)',
            );

            const planInB = planRun(root, [listFile]);

            assert.ok(
                planInB.problems.some((line) => line.includes(first.runId)),
                `planRun in XDG B must refuse admitting a competing plan while ${first.runId} is unfinished (AU-54)`,
            );
            assert.equal(planInB.punchLists.length, 0);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('keeps an unregistered legacy held run in custom XDG A visible to planRun and latest after switching to custom XDG B (AU-26)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdgA = mkdtempSync(join(tmpdir(), 'lad-a4-au26-a-'));
        const xdgB = mkdtempSync(join(tmpdir(), 'lad-a4-au26-b-'));

        process.env['XDG_STATE_HOME'] = xdgA;

        try {
            const root = initMinimalRepo('lad-a4-au26-repo-');
            const linked = join(mkdtempSync(join(tmpdir(), 'lad-a4-au26-wt-')), 'linked');

            git(root, 'worktree', 'add', '--quiet', '-b', 'chore/linked', linked, 'develop');

            const legacyBase = checkoutStateDirectory(linked);
            const legacyRunId = '20251029-235959';

            mkdirSync(join(legacyBase, legacyRunId), { recursive: true });
            writeFileSync(join(legacyBase, legacyRunId, 'state.json'), JSON.stringify({
                runId: legacyRunId,
                repository: linked,
                createdAt: '2025-10-29T23:59:59.000Z',
                status: 'held',
                reason: 'held for review',
                punchLists: [],
            }));
            writeFileSync(join(legacyBase, 'current'), `${legacyRunId}\n`);

            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au26-list-')), 'valid.json');

            writeFileSync(listFile, JSON.stringify(validPunchList('next-valid')));

            // Step 1: Observe the legacy held run via planRun in custom XDG A (no mutating migration command yet).
            const planInA = planRun(root, [listFile]);

            assert.equal(planInA.punchLists.length, 0);
            assert.ok(planInA.problems.some((line) => line.includes(legacyRunId)));

            // Step 2: Switch to custom XDG B — discovery and valid plan preflight MUST STILL see the legacy held run!
            process.env['XDG_STATE_HOME'] = xdgB;
            assert.equal(RunStore.latest(root)?.runId, legacyRunId, 'custom XDG B must still see unregistered legacy held run from XDG A (AU-26)');
            assert.deepEqual(RunStore.unfinished(root).map((entry) => entry.state.runId), [legacyRunId]);

            const planInB = planRun(root, [listFile]);

            assert.equal(planInB.punchLists.length, 0, 'valid plan in custom XDG B must be refused while legacy held run exists in XDG A (AU-26)');
            assert.ok(planInB.problems.some((line) => line.includes(legacyRunId)));
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('rejects publication when installed dependencies flip A -> B during gate materialization and back to A before install (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-au11-xdg-'));

        try {
            const root = initMinimalRepo('lad-a4-au11-repo-');

            writeFileSync(join(root, '.gitignore'), 'vendor/\n');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                gate: ['test "$(cat vendor/pkg/data)" = B'],
                defaultProfile: 'anthropic-opus-5.5',
            }));
            mkdirSync(join(root, 'vendor', 'pkg'), { recursive: true });
            writeFileSync(join(root, 'vendor', 'pkg', 'data'), 'A');
            git(root, 'add', '.gitignore', 'ladstack.json');
            git(root, 'commit', '--quiet', '-m', ':wrench: Configure gate requiring B while vendor holds A');

            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/dep-window', 'develop');
            writeFileSync(join(root, 'topic.txt'), 'ok\n');
            git(root, 'add', 'topic.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add topic file');
            const H = git(root, 'rev-parse', 'chore/dep-window');

            git(root, 'switch', '--quiet', 'develop');

            const list = validPunchList('dep-window');
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au11-list-')), 'dep-window.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'dep-window', occurrence: 0,
                    branch: 'chore/dep-window', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            const lease = requireRepositoryLease(root);
            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };

            try {
                // Reproduce exact A -> B -> A TOCTOU window: ControlVersion hashes A, `afterPin` flips
                // live vendor to B right before gate materialization, and `beforeGate` flips live vendor back to A!
                const outcome = await publish(lease, ctx, {
                    state, run: state.punchLists[0]!, occurrence: 0, punchList: list,
                    by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [],
                }, {
                    afterPin: () => {
                        writeFileSync(join(root, 'vendor', 'pkg', 'data'), 'B');
                    },
                    beforeGate: () => {
                        writeFileSync(join(root, 'vendor', 'pkg', 'data'), 'A');
                    },
                });

                assert.notEqual(outcome.outcome, 'published', 'gate testing bytes B must NEVER publish under a ControlVersion receipt for bytes A (AU-11)');
                assert.equal(git(root, 'rev-parse', 'develop'), B, 'develop must stay at B when materialized gate dependencies diverge from pinned controls (AU-11)');
            } finally {
                lease.release();
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('rejects a Git-tracked top-level vendor symlink pointing outside the checkout before running the gate (AU-51)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-au51-xdg-'));

        try {
            const root = initMinimalRepo('lad-a4-au51-repo-');
            const externalDir = mkdtempSync(join(tmpdir(), 'lad-a4-au51-ext-'));

            symlinkSync(externalDir, join(root, 'vendor'));
            git(root, 'add', 'vendor');
            git(root, 'commit', '--quiet', '-m', ':wrench: Track external vendor symlink');

            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/tracked-vendor-link', 'develop');
            writeFileSync(join(root, 'topic.txt'), 'ok\n');
            git(root, 'add', 'topic.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add topic file');
            const H = git(root, 'rev-parse', 'chore/tracked-vendor-link');

            git(root, 'switch', '--quiet', 'develop');

            const list = validPunchList('tracked-vendor');
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au51-list-')), 'tracked-vendor.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'tracked-vendor', occurrence: 0,
                    branch: 'chore/tracked-vendor-link', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            const lease = requireRepositoryLease(root);
            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };

            try {
                const outcome = await publish(lease, ctx, {
                    state, run: state.punchLists[0]!, occurrence: 0, punchList: list,
                    by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [],
                });

                assert.notEqual(outcome.outcome, 'published', 'tracked external vendor symlink must never publish (AU-51)');
                assert.match(outcome.message ?? '', /symlink|outside gate checkout/i);
                assert.equal(store.events().filter((e) => e['type'] === 'gate.started').length, 0, 'gate command must never run when tracked vendor is a symlink (AU-51)');
                assert.equal(git(root, 'rev-parse', 'develop'), B);
            } finally {
                lease.release();
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('prevents a foreign worktree detached at H from acquiring a staged deletion when attempting switch to develop during commit (AU-19)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-au19-xdg-'));

        try {
            const root = initMinimalRepo('lad-a4-au19-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/au19-h', 'develop');
            writeFileSync(join(root, 'added.txt'), 'topic content\n');
            git(root, 'add', 'added.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add topic file');
            const H = git(root, 'rev-parse', 'chore/au19-h');

            git(root, 'switch', '--quiet', 'develop');

            // Foreign worktree starts DETACHED AT H (where `added.txt` exists, unlike B!).
            const foreignWt = mkdtempSync(join(tmpdir(), 'lad-a4-au19-wt-'));

            git(root, 'worktree', 'add', '--quiet', '--detach', foreignWt, H);

            const list = validPunchList('au19-h');
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au19-list-')), 'au19-h.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au19-h', occurrence: 0,
                    branch: 'chore/au19-h', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            const lease = requireRepositoryLease(root);
            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };
            let switchExit = -1;

            try {
                const outcome = await publish(lease, ctx, {
                    state, run: state.punchLists[0]!, occurrence: 0, punchList: list,
                    by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [],
                }, {
                    beforeCommit: () => {
                        const sw = spawnSync('git', ['switch', '--quiet', '--ignore-other-worktrees', 'develop'], { cwd: foreignWt, encoding: 'utf8' });

                        switchExit = sw.status ?? -1;
                    },
                });

                assert.notEqual(switchExit, 0, 'concurrent switch from detached H to develop must fail during prepared commit (AU-19)');
                assert.equal(outcome.outcome, 'published');
                assert.equal(git(foreignWt, 'rev-parse', 'HEAD'), H, 'foreign worktree must remain detached at H');
                assert.equal(existsSync(join(foreignWt, 'added.txt')), true, 'foreign worktree working tree file must remain intact (AU-19)');
                assert.equal(git(foreignWt, 'status', '--porcelain'), '', 'foreign worktree detached at H must NOT suffer a staged deletion (D added.txt) (AU-19)');
            } finally {
                lease.release();
                git(root, 'worktree', 'remove', '--force', foreignWt);
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('exits 0 when lad resume --merge finalizes a post-commit interrupted installation', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-merge-exit-xdg-'));

        try {
            const root = initMinimalRepo('lad-a4-merge-exit-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/recover-exit', 'develop');
            writeFileSync(join(root, 'done.txt'), 'ok\n');
            git(root, 'add', 'done.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add work');
            const H = git(root, 'rev-parse', 'chore/recover-exit');

            git(root, 'switch', '--quiet', 'develop');

            const list = validPunchList('recover-exit');
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-merge-exit-list-')), 'recover-exit.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'recover-exit', occurrence: 0,
                    branch: 'chore/recover-exit', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            // Simulate a crash immediately AFTER Git committed C + receipt and BEFORE post-commit state save.
            const lease = requireRepositoryLease(root);
            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };

            try {
                await assert.rejects(
                    () => publish(lease, ctx, {
                        state, run: state.punchLists[0]!, occurrence: 0, punchList: list,
                        by: 'operator', deleteTopic: true, skipRest: false, unresolvedCritical: [],
                    }, {
                        afterCommit: () => {
                            throw new Error('SIMULATED_POST_COMMIT_CRASH');
                        },
                    }),
                    /SIMULATED_POST_COMMIT_CRASH/,
                );
            } finally {
                lease.release();
            }

            // Re-running `lad resume --merge` must finalize recovery cleanly AND exit 0 (not 1!).
            const exit = await runCommand('resume', ['--repo', root, '--merge', '--delete-branch']);

            assert.equal(exit, 0, 'lad resume --merge after post-commit recovery must exit 0 instead of 1');
            const saved = store.load();

            assert.equal(saved.status, 'done');
            assert.equal(saved.punchLists[0]?.status, 'merged');
            assert.equal(store.events().filter((e) => e['type'] === 'punchList.merged').length, 1);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('rejects foreign-run refs, shared bare proofs, and proofless Critical settlements while accepting attempt-qualified reviews (AU-8)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-au8-xdg-'));

        try {
            const root = initMinimalRepo('lad-a4-au8-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au8', 'develop');
            writeFileSync(join(root, 'sample.txt'), 'patched\n');
            git(root, 'add', 'sample.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Patch sample');
            const H = git(root, 'rev-parse', 'bugfix/au8');

            git(root, 'switch', '--quiet', 'develop');

            const list: PunchList = {
                schemaVersion: 1,
                id: 'au8',
                kind: 'bugfix',
                after: 'hold',
                title: 'AU-8 settlement',
                goal: 'Verify Critical settlement.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Build.', allowed: 'code', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'fix', title: 'Fix', mode: 'REMEDIATION', goal: 'Fix.', allowed: 'code', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au8-list-')), 'au8.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const crit: ReviewFinding = {
                id: 'F-1', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'uncommon', title: 'Critical bug',
                location: 'sample.txt:1', conditions: 'Uncommon trigger.', fixed: false,
            };
            const blankResult = (overrides: Partial<TaskResult> = {}): TaskResult => ({
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null, ...overrides,
            });
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au8', occurrence: 0,
                    branch: 'bugfix/au8', base: 'develop', after: 'hold', status: 'held',
                    tasks: [
                        {
                            id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                            rounds: 0, turns: 1, attempt: 1, result: blankResult(), questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's2', startCommit: B, endCommit: B,
                            rounds: 0, turns: 2, attempt: 2,
                            recordedFindings: [{ attempt: 1, turn: 1, finding: crit }, { attempt: 2, turn: 2, finding: { ...crit, title: 'Second instance' } }],
                            result: blankResult({ findings: [crit] }), questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'fix', profile: 'google-gemini-4-neon', status: 'done', sessionId: 's3', startCommit: B, endCommit: H,
                            rounds: 0, turns: 1, attempt: 1,
                            proofs: [{ subject: 'finding', id: 'F-1', onStartCommit: 'failed' }],
                            result: blankResult({ findings: [{ ...crit, fixed: true }], findingReview: [] }),
                            questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            };

            const fixTask = state.punchLists[0]!.tasks[2]!;
            const openKeys = (): string[] => unresolvedCriticalSubjects(state, 0, list, state.punchLists[0]!).map((c) => c.subjectKey);

            // (a) Foreign-run canonical reference MUST NOT settle local attempt 2.
            fixTask.result!.findingReview = [{ finding: 'other-run-id/0/audit#2:finding:F-1', status: 'fixed', evidence: 'Verified.' }];
            assert.equal(openKeys().length, 2, 'foreign-run canonical ref must leave both local attempts open');

            // (b) Single attempt-qualified ref with one proof settles ONLY attempt 2.
            fixTask.result!.findingReview = [{ finding: 'audit#2:F-1', status: 'fixed', evidence: 'Verified.' }];
            assert.deepEqual(openKeys(), [`${store.runId}/0/audit#1:finding:F-1`]);

            // (c) Two attempt-qualified fixed reviews sharing ONE bare F-1 proof must settle NEITHER.
            fixTask.result!.findingReview = [
                { finding: 'audit#1:F-1', status: 'fixed', evidence: 'Verified.' },
                { finding: 'audit#2:F-1', status: 'fixed', evidence: 'Verified.' },
            ];
            assert.equal(openKeys().length, 2, 'two fixed attempts must not share a single bare proof');

            // (d) Ordinary remediation verification accepts attempt-qualified findingReview cleanly.
            assert.deepEqual(
                findingReviewProblems(['F-1'], [{ finding: 'audit#2:F-1', status: 'fixed', evidence: 'Verified.' }], [{ ...crit, fixed: true }]),
                [],
            );

            // (e) Saved declared-pair remediation WITHOUT `proofs` MUST hold for Critical decision in real publisher!
            delete fixTask.proofs;
            fixTask.result!.findingReview = [{ finding: 'audit#2:F-1', status: 'fixed', evidence: 'Legacy record.' }];
            assert.equal(openKeys().length, 2, 'absent proofs on declared remediation must keep Critical open');

            // Also verify single-attempt proofless remediation cannot publish past Critical decision!
            state.punchLists[0]!.tasks[1]!.recordedFindings = [{ attempt: 1, turn: 1, finding: crit }];
            state.punchLists[0]!.tasks[1]!.attempt = 1;
            fixTask.result!.findingReview = [{ finding: 'F-1', status: 'fixed', evidence: 'Legacy record.' }];
            store.save(state);

            const lease = requireRepositoryLease(root);
            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };

            try {
                const outcome = await mergeHeldBranchDetailed(store.load(), ctx, false);

                assert.equal(outcome.outcome, 'held-decision', 'proofless Critical remediation must hold for decision, never publish');
                assert.equal(git(root, 'rev-parse', 'develop'), B, 'develop must stay at B');
            } finally {
                lease.release();
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('keeps held runs with unresolved Critical, drifted list, or unfinished tasks held during receiptless external integration recovery (AU-9)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-au9-xdg-'));

        try {
            const root = initMinimalRepo('lad-a4-au9-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au9', 'develop');
            writeFileSync(join(root, 'work.txt'), 'change\n');
            git(root, 'add', 'work.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Change work');
            const H = git(root, 'rev-parse', 'bugfix/au9');

            git(root, 'switch', '--quiet', 'develop');
            // Externally merge H into develop without a LAD installation receipt.
            git(root, 'merge', '--no-ff', '--quiet', '-m', ':twisted_rightwards_arrows: External merge', 'bugfix/au9');
            const C = git(root, 'rev-parse', 'develop');

            const list: PunchList = {
                ...validPunchList('au9'),
                tasks: [
                    ...validPunchList('au9').tasks,
                    { id: 'optional', title: 'Optional', mode: 'FEATURE_IMPLEMENTATION', goal: 'Optional.', allowed: 'code', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au9-list-')), 'au9.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const crit: ReviewFinding = {
                id: 'F-A', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'rare',
                title: 'Rare critical', affects: 'user', trigger: 'rare path', location: 'work.txt:1', fixed: false,
            };
            const doneRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [crit],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };

            // Case 1: Receiptless external C with open Critical AND drifted punch list file on disk AND pending task.
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au9', occurrence: 0,
                    branch: 'bugfix/au9', base: 'develop', after: 'hold', status: 'held',
                    publication: {
                        id: 'pub-au9-1', revision: 1, run: store.runId, occurrence: 0,
                        baseRef: 'refs/heads/develop', topicRef: 'refs/heads/bugfix/au9',
                        B, H, C,
                        controls: { list: createHash('sha256').update(listText).digest('hex'), authority: 'a', policy: 'p', deployment: 'd', inventory: 'i', registry: 'r', environment: 'e', generation: 1 },
                        gate: null, group: null, authorization: null, skip: [[store.runId, 0, 'optional']], deleteTopic: false, after: 'hold', checkout: null, phase: 'testing',
                    },
                    tasks: [
                        {
                            id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                            rounds: 0, turns: 1, attempt: 1, result: doneRes, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'optional', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null,
                            rounds: 0, turns: 0, attempt: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            };

            store.save(state);
            // Mutate punch list on disk by one newline (Audit 4 held-external-drift scenario).
            writeFileSync(listFile, `${listText}\n`);

            const lease = requireRepositoryLease(root);
            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };

            try {
                // Pending optional task must block receiptless external merge!
                const recPending = await reconcile(lease, ctx, store.load());

                assert.notEqual(recPending.recoveryHold, null, 'receiptless external C with pending optional task must enter recovery hold');
                assert.equal(store.load().punchLists[0]?.status, 'held');

                // Even after all tasks are done, open Critical + drifted list must STILL stay held on drive()!
                const s2 = store.load();

                s2.punchLists[0]!.tasks[1]!.status = 'done';
                s2.punchLists[0]!.publication!.phase = 'testing';
                store.save(s2);

                const afterDrive = await drive(store.load(), ctx);

                assert.equal(afterDrive.status, 'held', 'drive after receiptless external C with open Critical/drifted list must stay held');
                assert.equal(afterDrive.punchLists[0]?.status, 'held', 'run must NEVER become merged without resolving Critical');
                assert.notEqual(afterDrive.punchLists[0]?.publication?.phase, 'external');

                // Even with restored matching punch list on disk, open Critical F-A MUST still keep run held!
                writeFileSync(listFile, listText);
                const s3 = store.load();

                s3.punchLists[0]!.publication!.phase = 'testing';
                store.save(s3);
                const afterRestoredList = await drive(store.load(), ctx);

                assert.equal(afterRestoredList.status, 'held', 'open Critical F-A must still block receiptless external merge');
                assert.equal(afterRestoredList.punchLists[0]?.status, 'held');
            } finally {
                lease.release();
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('blocks alternative policy and participial actions while parking pure dispositions describing customer email (AU-10)', () => {
        const rare: ReviewFinding = {
            id: 'F-2', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'rare',
            title: 'Rare edge case', affects: 'customer email', trigger: 'rare path', location: 'mail.ts:1', fixed: false,
        };
        const currentResult: TaskResult = {
            status: 'needs_input', summary: 'Question.', questions: [], guidanceUsed: [], steps: [], findings: [rare],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const run: RunState['punchLists'][number] = {
            file: '/x.json', digest: 'd', id: 'au10', occurrence: 0, branch: 'bugfix/au10', base: 'develop', after: 'hold', status: 'running',
            tasks: [{
                id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1', startCommit: 'a', endCommit: null,
                rounds: 0, turns: 1, attempt: 1,
                recordedFindings: [{ attempt: 1, turn: 1, finding: rare }],
                result: currentResult, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            }],
        };
        const origin = 'run-au10/0/build#1:finding:F-2';
        const route = (question: string): 'parked' | 'blocking' => {
            const split = partitionRareCriticalQuestions(
                [{ question, options: ['Yes', 'No'], recommendation: null, findingRefs: [origin] }],
                run,
                currentResult,
                'build',
                { runId: 'run-au10', occurrence: 0, attempt: 1 },
            );

            return split.parked.length === 1 ? 'parked' : 'blocking';
        };

        assert.equal(route('Should we accept or fix F-2?'), 'parked');
        assert.equal(route('Should we accept F-2 and send a customer renewal email?'), 'blocking');
        assert.equal(route('Should we accept F-2 or change the retention period to thirty days?'), 'blocking');
        assert.equal(route('Should we accept F-2, ordering a replacement on behalf of the buyer?'), 'blocking');
        // Unstructured free-form prose fails closed offline; structured kind="rare-critical-disposition" parks deterministically.
        assert.equal(route('Should we accept the risk of F-2 affecting customer email?'), 'blocking');
        const structured = partitionRareCriticalQuestions(
            [{ kind: 'rare-critical-disposition', question: '', options: ['Yes', 'No'], recommendation: null, findingRefs: [origin] }],
            run,
            currentResult,
            'build',
            { runId: 'run-au10', occurrence: 0, attempt: 1 },
        );
        assert.equal(structured.parked.length, 1);
    });

    it('recovers from ProofRestoreError inside a controller worktree while root stays on develop (AU-28)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-au28-xdg-'));

        try {
            const root = mkdtempSync(join(tmpdir(), 'lad-a4-au28-repo-'));

            git(root, 'init', '--quiet', '--initial-branch=develop');
            git(root, 'config', 'user.email', 'test@example.com');
            git(root, 'config', 'user.name', 'Test');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                gate: ['true'],
                defaultProfile: 'anthropic-opus-5.5',
                requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'node test/{ids}.mjs', runOne: 'node test/{test}.mjs', report: 'report.xml' },
            }));
            writeFileSync(join(root, 'sample.txt'), 'old');
            mkdirSync(join(root, 'test'), { recursive: true });
            writeFileSync(join(root, 'test', 'R-1.mjs'), [
                '// [R-1]',
                'import { readFileSync, writeFileSync } from "node:fs";',
                'const ok = readFileSync("sample.txt", "utf8") === "new";',
                'const fail = ok ? "" : "<failure type=\\"AssertionError\\">AssertionError: expected new, got old</failure>";',
                'writeFileSync("report.xml", "<testsuite tests=\\"1\\" failures=\\"" + Number(!ok) + "\\"><testcase classname=\\"c\\" name=\\"[R-1] sample\\">" + fail + "</testcase></testsuite>");',
                'process.exitCode = Number(!ok);',
            ].join('\n'));
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Base');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au28', 'develop');
            writeFileSync(join(root, 'sample.txt'), 'new');
            git(root, 'add', 'sample.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Update sample');
            const H = git(root, 'rev-parse', 'bugfix/au28');

            // Leave canonical root on develop!
            git(root, 'switch', '--quiet', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'au28', kind: 'bugfix', after: 'hold', title: 'AU-28', goal: 'Fix sample.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                requirements: [{ id: 'R-1', severity: 'critical', status: 'covered', summary: 'Sample is new.' }],
                tasks: [{
                    id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Fix.', allowed: 'code',
                    covers: ['R-1'], proveFirst: true,
                    steps: ['Update sample.'], outcomes: ['Sample updated.'], checks: ['true'],
                }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au28-list-')), 'au28.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const store = RunStore.reserve(root);
            const wtDir = join(store.directory, 'turns', 'preserved-au28');

            mkdirSync(join(store.directory, 'turns'), { recursive: true });
            git(root, 'worktree', 'add', '--lock', '--reason', 'lad-turn-build', '--quiet', wtDir, 'bugfix/au28');

            const steps = Array.from({ length: playbookStepCount('BUG_FIX') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'updated' }));
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au28', occurrence: 0,
                    branch: 'bugfix/au28', base: 'develop', after: 'hold', status: 'running',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1', startCommit: B, endCommit: null,
                        rounds: 0, turns: 1, attempt: 1,
                        turnWorktree: { path: wtDir, branch: 'bugfix/au28', preTurnHead: B, createdAt: new Date().toISOString() },
                        result: {
                            status: 'done', summary: 'Updated sample.', questions: [], guidanceUsed: [], steps, findings: [],
                            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                            story: [], requirementReview: [], walk: [], handoff: null,
                        },
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: true,
                    }],
                }],
            };

            store.save(state);

            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false };
            const origAtCommit = Git.prototype.atCommitWithPaths;

            Git.prototype.atCommitWithPaths = async function () {
                git(wtDir, 'switch', '--detach', '--quiet', B);
                throw new ProofRestoreError('Injected checkout restore failure');
            };

            try {
                await drive(store.load(), ctx);
            } finally {
                Git.prototype.atCommitWithPaths = origAtCommit;
            }

            const held = store.load().punchLists[0]?.recoveryHold;

            assert.ok(held, 'ProofRestoreError must persist recoveryHold');
            assert.equal(held.expectedHead, H);

            // While controller worktree is still detached, resume stays held.
            await drive(store.load(), ctx);
            assert.ok(store.load().punchLists[0]?.recoveryHold, 'detached controller worktree must stay held');

            // Restore exact branch & head in the controller worktree while root STAYS on develop!
            git(wtDir, 'switch', '--quiet', 'bugfix/au28');
            assert.equal(git(root, 'branch', '--show-current'), 'develop');

            await drive(store.load(), ctx);

            const recovered = store.load();

            assert.equal(recovered.punchLists[0]?.recoveryHold ?? null, null, 'restoring the held controller worktree must clear recoveryHold');
            assert.equal(recovered.punchLists[0]?.tasks[0]?.status, 'done', 'recovered task must complete proof verification and finish done');
            assert.deepEqual(recovered.punchLists[0]?.tasks[0]?.proofs, [{ subject: 'requirement', id: 'R-1', onStartCommit: 'failed' }]);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('refuses writable resume when recorded controller worktree was unlocked or replaced by another repository (AU-20)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-au20-xdg-'));

        try {
            const blockedResult: TaskResult = {
                status: 'blocked', summary: 'Paused.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };

            for (const mode of ['unlocked', 'replaced-other-repo'] as const) {
                const root = initMinimalRepo(`lad-a4-au20-${mode}-`);
                const B = git(root, 'rev-parse', 'develop');

                git(root, 'switch', '--quiet', '--create', 'chore/au20', 'develop');
                const list = validPunchList('au20');
                const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au20-list-')), 'au20.json');
                const listText = JSON.stringify(list);

                writeFileSync(listFile, listText);

                const store = RunStore.reserve(root);
                const state: RunState = {
                    runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1,
                    punchLists: [{
                        file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au20', occurrence: 0,
                        branch: 'chore/au20', base: 'develop', after: 'hold', status: 'running',
                        tasks: [{
                            id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null, startCommit: B, endCommit: null,
                            rounds: 0, turns: 0, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        }],
                    }],
                };

                store.save(state);

                let firstCwd = '';

                await drive(store.load(), {
                    root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false,
                    drivers: {
                        claude: {
                            async turn({ cwd }) {
                                firstCwd = cwd;
                                writeFileSync(join(cwd, 'draft.txt'), 'retained\n');

                                return { sessionId: 's1', output: blockedResult, error: null };
                            },
                        },
                    },
                });

                assert.ok(firstCwd !== '', 'initial turn must run in controller worktree');
                git(root, 'switch', '--quiet', 'develop');
                git(root, 'worktree', 'unlock', firstCwd);

                if (mode === 'replaced-other-repo') {
                    const moved = join(mkdtempSync(join(tmpdir(), 'lad-a4-au20-moved-')), 'ws');

                    git(root, 'worktree', 'move', firstCwd, moved);
                    const otherRepo = initMinimalRepo('lad-a4-au20-other-');

                    git(otherRepo, 'worktree', 'add', '--quiet', '-b', 'chore/au20', firstCwd);
                }

                let resumeLaunches = 0;
                const after = await drive(store.load(), {
                    root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false,
                    drivers: {
                        claude: {
                            async turn() {
                                resumeLaunches += 1;

                                return { sessionId: 's1', output: blockedResult, error: null };
                            },
                        },
                    },
                });

                assert.equal(resumeLaunches, 0, `${mode}: tampered controller worktree must fail closed with zero launches`);
                assert.equal(after.status, 'failed', `${mode}: run must halt failed on ownership/lock failure`);
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('dispatches subsequent writable tasks in fresh locked worktrees after resuming an earlier draft while root stays on develop (AU-61)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-au61-xdg-'));

        try {
            const root = initMinimalRepo('lad-a4-au61-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/au61', 'develop');
            const list: PunchList = {
                schemaVersion: 1, id: 'au61', kind: 'chore', after: 'hold', title: 'AU-61 two tasks', goal: 'Complete both tasks.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'first', title: 'First', mode: 'BUG_FIX', goal: 'First.', allowed: 'code', steps: ['Do first.'], outcomes: ['First done.'], checks: ['true'] },
                    { id: 'second', title: 'Second', mode: 'BUG_FIX', goal: 'Second.', allowed: 'code', steps: ['Do second.'], outcomes: ['Second done.'], checks: ['true'] },
                ],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au61-list-')), 'au61.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au61', occurrence: 0,
                    branch: 'chore/au61', base: 'develop', after: 'hold', status: 'running',
                    tasks: [
                        {
                            id: 'first', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null, startCommit: B, endCommit: null,
                            rounds: 0, turns: 0, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'second', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null,
                            rounds: 0, turns: 0, attempt: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            };

            store.save(state);

            const steps = Array.from({ length: playbookStepCount('BUG_FIX') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'done' }));
            const mkResult = (status: 'blocked' | 'done'): TaskResult => ({
                status, summary: status, questions: [], guidanceUsed: [], steps: status === 'done' ? steps : [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            });

            // Turn 1: `first` writes draft.txt in its locked controller worktree and blocks.
            await drive(store.load(), {
                root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false,
                drivers: {
                    claude: {
                        async turn({ cwd }) {
                            writeFileSync(join(cwd, 'draft.txt'), 'retained\n');

                            return { sessionId: 's1', output: mkResult('blocked'), error: null };
                        },
                    },
                },
            });

            // Operator switches canonical root cleanly to develop before resuming!
            git(root, 'switch', '--quiet', 'develop');

            const observed: { cwd: string; hadDraft: boolean }[] = [];
            const after = await drive(store.load(), {
                root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false,
                drivers: {
                    claude: {
                        async turn({ cwd }) {
                            const draftPath = join(cwd, 'draft.txt');
                            const hadDraft = existsSync(draftPath) && readFileSync(draftPath, 'utf8') === 'retained\n';

                            observed.push({ cwd, hadDraft });
                            writeFileSync(join(cwd, `work-${observed.length}.txt`), `step ${observed.length}\n`);
                            git(cwd, 'add', '--all');
                            git(cwd, 'commit', '--quiet', '-m', `:bug: Complete turn ${observed.length}`);

                            return { sessionId: `s-${observed.length}`, output: mkResult('done'), error: null };
                        },
                    },
                },
            });

            assert.equal(observed.length, 2, 'both resumed first task and subsequent second task must execute');
            assert.equal(observed[0]?.hadDraft, true, 'first task must recover its draft');
            assert.notEqual(observed[1]?.cwd, root, 'second task must run in its own locked controller worktree, not root');
            assert.deepEqual(after.punchLists[0]?.tasks.map((t) => [t.id, t.status]), [['first', 'done'], ['second', 'done']]);
            assert.equal(git(root, 'branch', '--show-current'), 'develop', 'root must remain untouched on develop');
            assert.equal(git(root, 'status', '--porcelain'), '', 'root must remain clean');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('rejects stale supplied running definitions, unverifiable existing-task drift, and keeps omitted insertion anchors aligned (AU-34)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-a4-au34-'));
        const original: PunchList = {
            schemaVersion: 1, id: 'ext-au34', kind: 'bugfix', after: 'hold', title: 'AU-34', goal: 'Goal.',
            authority: [{ path: 'ladstack.json', governs: 'config' }],
            tasks: [
                { id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Build.', allowed: 'code', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] },
                { id: 'required', title: 'Required', mode: 'BUG_FIX', goal: 'Required.', allowed: 'code', steps: ['Original step.'], outcomes: ['Done.'], checks: ['true'] },
            ],
        };
        const origText = JSON.stringify(original);
        const origFile = join(dir, 'orig.json');

        writeFileSync(origFile, origText);
        const origDigest = createHash('sha256').update(origText).digest('hex');
        const mkTaskRun = (id: string, status: 'done' | 'pending' = 'pending') => ({
            id, profile: 'anthropic-opus-5.5', status, sessionId: status === 'done' ? 's1' : null,
            startCommit: status === 'done' ? 'a' : null, endCommit: status === 'done' ? 'b' : null,
            rounds: 0, turns: status === 'done' ? 1 : 0, attempt: status === 'done' ? 1 : 0,
            result: null, questions: [], runnerQuestion: false, nextMessage: null,
            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
        });
        const newTaskDef = { id: 'another', title: 'Another', mode: 'BUG_FIX' as const, goal: 'Another.', allowed: 'code' as const, steps: ['Another.'], outcomes: ['Done.'], checks: ['true'] };

        // (a) Stale supplied options.running missing `required` MUST NOT override the digest-matched file on disk!
        const runA: RunState['punchLists'][number] = {
            file: origFile, digest: origDigest, id: 'ext-au34', occurrence: 0, branch: 'bugfix/ext-au34', base: 'develop', after: 'hold', status: 'running',
            tasks: [mkTaskRun('build', 'done'), mkTaskRun('required', 'pending')],
        };
        const removedChanged: PunchList = { ...original, tasks: [original.tasks[0]!, newTaskDef] };
        const staleRunning: PunchList = { ...original, tasks: [original.tasks[0]!] };

        assert.throws(
            () => extendRun(runA, JSON.stringify(removedChanged), [mkTaskRun('another')], [null], { running: staleRunning, changed: removedChanged }),
            /task required was removed|does not match pinned digest/i,
        );
        assert.equal(runA.digest, origDigest, 'stale running rejection must preserve run.digest');
        assert.deepEqual(runA.tasks.map((t) => t.id), ['build', 'required']);

        // (b) Omitted `before` positions MUST place inserted tasks at their exact serialized positions!
        const runB: RunState['punchLists'][number] = {
            file: origFile, digest: origDigest, id: 'ext-au34', occurrence: 0, branch: 'bugfix/ext-au34', base: 'develop', after: 'hold', status: 'running',
            tasks: [mkTaskRun('build', 'done'), mkTaskRun('required', 'pending')],
        };
        const insertedBeforeRequired: PunchList = { ...original, tasks: [original.tasks[0]!, newTaskDef, original.tasks[1]!] };

        extendRun(runB, JSON.stringify(insertedBeforeRequired), [mkTaskRun('another')], [], { changed: insertedBeforeRequired });
        assert.deepEqual(
            runB.tasks.map((t) => t.id),
            insertedBeforeRequired.tasks.map((t) => t.id),
            'in-memory and serialized task orders must NEVER diverge when before is omitted',
        );

        // (c) Mutating an existing task's steps after overwriting run.file (no verified running doc) MUST be rejected!
        const driftedFile = join(dir, 'drifted.json');
        const driftedDoc: PunchList = {
            ...original,
            tasks: [original.tasks[0]!, { ...original.tasks[1]!, steps: ['Different requirement.'] }, newTaskDef],
        };

        writeFileSync(driftedFile, JSON.stringify(driftedDoc));
        const runC: RunState['punchLists'][number] = {
            file: driftedFile, digest: origDigest, id: 'ext-au34', occurrence: 0, branch: 'bugfix/ext-au34', base: 'develop', after: 'hold', status: 'running',
            tasks: [mkTaskRun('build', 'done'), mkTaskRun('required', 'pending')],
        };

        assert.throws(
            () => extendRun(runC, JSON.stringify(driftedDoc), [mkTaskRun('another')], [null], { changed: driftedDoc }),
            /without the digest-matched prior punch list/i,
        );
        assert.equal(runC.digest, origDigest);
    });

    it('refuses baseline proof credit when only an untagged neighbor fails inside an unchanged test file with ordinary JUnit titles (AU-12)', async () => {
        const root = mkdtempSync(join(tmpdir(), 'lad-a4-au12-repo-'));

        git(root, 'init', '--quiet', '--initial-branch=develop');
        git(root, 'config', 'user.email', 'test@example.com');
        git(root, 'config', 'user.name', 'Test');
        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
            gate: ['true'],
            defaultProfile: 'anthropic-opus-5.5',
            requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'node test/cases.mjs {ids}', report: 'report.xml' },
        }));
        writeFileSync(join(root, 'tracked.txt'), 'before\n');
        mkdirSync(join(root, 'test'), { recursive: true });
        // Test file is committed BEFORE startCommit (unchanged on the topic branch!) with ordinary titles
        // and source-comment tag `// [R-7]` above `requires safe rounding` (which PASSES on baseline while
        // ONLY `formats decimals` fails on baseline).
        writeFileSync(join(root, 'test', 'cases.mjs'), [
            'import assert from "node:assert/strict";',
            'import { readFileSync, writeFileSync } from "node:fs";',
            'const after = readFileSync("tracked.txt", "utf8").trim() === "fixed";',
            'const checks = [',
            '  // [R-7]',
            '  ["requires safe rounding", () => assert.equal(false, false)],',
            '  ["formats decimals", () => assert.equal(!after, false)],',
            '];',
            'let n = 0;',
            'const cases = checks.map(([t, fn]) => {',
            '  let inner = "";',
            '  try { fn(); } catch (e) { n++; inner = `<failure type="${e.name}">${e.message}</failure>`; }',
            '  return `<testcase classname="spec" name="${t}">${inner}</testcase>`;',
            '}).join("");',
            'writeFileSync("report.xml", `<testsuite tests="2" failures="${n}">${cases}</testsuite>`);',
            'process.exitCode = n ? 1 : 0;',
        ].join('\n'));
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':tada: Base');

        git(root, 'switch', '--quiet', '--create', 'bugfix/au12', 'develop');
        const start = git(root, 'rev-parse', 'HEAD');

        writeFileSync(join(root, 'tracked.txt'), 'fixed\n');
        git(root, 'add', 'tracked.txt');
        git(root, 'commit', '--quiet', '-m', ':bug: Fix tracked behavior');

        const cfg = loadRepositoryConfig(root);
        const task = {
            id: 'build', title: 'Build', mode: 'BUG_FIX' as const, goal: 'Fix.', allowed: 'code' as const,
            covers: ['R-7'], proveFirst: true, steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'],
        };
        const res: TaskResult = {
            status: 'done', summary: 'Fixed.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const out = await proofChecks({
            git: new Git(root), root, config: cfg, punchList: validPunchList('au12'), task,
            run: {
                id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1', startCommit: start, endCommit: null,
                rounds: 0, turns: 1, attempt: 1, result: res, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            },
            result: res, log: () => undefined,
            runCommand: async (command, cwd) => {
                const spawned = spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8' });

                return {
                    exitCode: spawned.status ?? 1,
                    stdout: spawned.stdout ?? '',
                    stderr: spawned.stderr ?? '',
                    output: `${spawned.stdout ?? ''}${spawned.stderr ?? ''}`,
                    truncated: false,
                    timedOut: false,
                    signal: spawned.signal,
                    invocationId: 'inv-au12',
                    cleanupConfirmed: true,
                };
            },
        }, start);

        assert.ok(out.failures.length > 0, 'passing tagged target with failing untagged neighbor must NOT earn proof credit');
        assert.equal(out.proofs[0]?.onStartCommit, 'passed', 'target case passed on start commit');
    });

    it('rejects malformed XML 1.0 comments with trailing hyphen and processing instructions lacking valid targets (AU-13)', () => {
        const validPass = '<?xml version="1.0" encoding="UTF-8"?><testsuite tests="1" failures="0"><testcase classname="spec" name="[R-7] works"/></testsuite>';
        const malformedInputs = [
            '<testsuite tests="1" failures="1"><!-- audit ---><testcase classname="spec" name="[R-7] works"><failure type="AssertionError">AssertionError: expected 1, got 2</failure></testcase></testsuite>',
            '<testsuite tests="1" failures="1"><!---><testcase classname="spec" name="[R-7] works"><failure type="AssertionError">AssertionError: expected 1, got 2</failure></testcase></testsuite>',
            '<testsuite tests="1" failures="1"><?><testcase classname="spec" name="[R-7] works"><failure type="AssertionError">AssertionError: expected 1, got 2</failure></testcase></testsuite>',
            '<testsuite tests="1" failures="1"><??><testcase classname="spec" name="[R-7] works"><failure type="AssertionError">AssertionError: expected 1, got 2</failure></testcase></testsuite>',
            '<testsuite tests="1" failures="1"><? ?><testcase classname="spec" name="[R-7] works"><failure type="AssertionError">AssertionError: expected 1, got 2</failure></testcase></testsuite>',
            '<testsuite tests="1" failures="1"><?123 data?><testcase classname="spec" name="[R-7] works"><failure type="AssertionError">AssertionError: expected 1, got 2</failure></testcase></testsuite>',
            '<testsuite tests="1" failures="1"><?xml version="1.0"?><testcase classname="spec" name="[R-7] works"><failure type="AssertionError">AssertionError: expected 1, got 2</failure></testcase></testsuite>',
        ];

        assert.equal(parseJUnitReport(validPass).valid, true, 'valid XML 1.0 JUnit report must remain valid');

        for (const badXml of malformedInputs) {
            const parsed = parseJUnitReport(badXml);

            assert.equal(parsed.valid, false, `malformed XML must be rejected: ${badXml}`);

            const evalRes = evaluateProofWitness(
                { specDigest: 's', subject: 'requirement', id: 'R-7', oracleDigest: 'o', fixturesDigest: 'f', witnessedCaseIds: ['::spec::[R-7] works'] },
                { exitCode: 1, reportXml: badXml, startedAtMs: 1000, reportMtimeMs: 2000, timedOut: false, oracleDigest: 'o' },
                { exitCode: 0, reportXml: validPass, startedAtMs: 1000, reportMtimeMs: 2000, timedOut: false, oracleDigest: 'o' },
                { adapterConfigured: true },
            );

            assert.equal(evalRes.credited, false, `malformed XML must earn zero proof credit: ${badXml}`);
        }
    });

    it('retains detached checkout and unavailableHold when cleanupConfirmed is false even if report path is a directory (AU-62)', async () => {
        const root = mkdtempSync(join(tmpdir(), 'lad-a4-au62-repo-'));

        git(root, 'init', '--quiet', '--initial-branch=develop');
        git(root, 'config', 'user.email', 'test@example.com');
        git(root, 'config', 'user.name', 'Test');
        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
            gate: ['true'],
            defaultProfile: 'anthropic-opus-5.5',
            requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'node test/run.mjs {ids}', report: 'report.xml' },
        }));
        writeFileSync(join(root, 'tracked.txt'), 'before\n');
        mkdirSync(join(root, 'test'), { recursive: true });
        writeFileSync(join(root, 'test', 'run.mjs'), '// [R-7] [R-8]\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':tada: Base');

        git(root, 'switch', '--quiet', '--create', 'bugfix/au62', 'develop');
        const start = git(root, 'rev-parse', 'HEAD');

        writeFileSync(join(root, 'tracked.txt'), 'fixed\n');
        git(root, 'add', 'tracked.txt');
        git(root, 'commit', '--quiet', '-m', ':bug: Fix tracked');

        const task = {
            id: 'build', title: 'Build', mode: 'BUG_FIX' as const, goal: 'Fix.', allowed: 'code' as const,
            covers: ['R-7', 'R-8'], proveFirst: true, steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'],
        };
        const res: TaskResult = {
            status: 'done', summary: 'Fixed.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const calls: { command: string; branch: string }[] = [];
        const out = await proofChecks({
            git: new Git(root), root, config: loadRepositoryConfig(root), punchList: validPunchList('au62'), task,
            run: {
                id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1', startCommit: start, endCommit: null,
                rounds: 0, turns: 1, attempt: 1, result: res, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            },
            result: res, log: () => undefined,
            runCommand: async (command, cwd) => {
                const branch = git(cwd, 'branch', '--show-current');

                calls.push({ command, branch });

                if (branch !== '') {
                    const id = command.includes('R-8') ? 'R-8' : 'R-7';

                    writeFileSync(join(cwd, 'report.xml'), `<testsuite tests="1" failures="0"><testcase classname="spec" name="[${id}] works"/></testsuite>`);

                    return { exitCode: 0, stdout: '', stderr: '', output: '', truncated: false, timedOut: false, signal: null, invocationId: 'cand', cleanupConfirmed: true };
                }

                // Baseline command 1 replaces report.xml with a directory AND reports unconfirmed cleanup!
                mkdirSync(join(cwd, 'report.xml'), { recursive: true });

                return { exitCode: 124, stdout: '', stderr: '', output: 'timeout', truncated: false, timedOut: true, signal: 'SIGKILL', invocationId: 'base-1', cleanupConfirmed: false };
            },
        }, start);

        assert.equal(calls.length, 3, 'second baseline proof command must NOT execute after unconfirmed cleanup');
        assert.equal(git(root, 'branch', '--show-current'), 'bugfix/au62', 'isolated baseline must leave source checkout untouched on bugfix/au62 (PL-1 R-3 / AU-62)');
        assert.ok(out.unavailableHold !== undefined && /unconfirmed descendant/i.test(out.unavailableHold), 'unavailableHold must survive EISDIR report path');
        assert.deepEqual(out.failures, []);
    });

    it('rejects out-of-scope changes cheaply with zero gate calls when the sole inScope directory is renamed', async () => {
        const root = mkdtempSync(join(tmpdir(), 'lad-a4-row11-repo-'));

        git(root, 'init', '--quiet', '--initial-branch=develop');
        git(root, 'config', 'user.email', 'test@example.com');
        git(root, 'config', 'user.name', 'Test');
        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['full-gate'], defaultProfile: 'anthropic-opus-5.5' }));
        mkdirSync(join(root, 'app'), { recursive: true });
        writeFileSync(join(root, 'app', 'sample'), 'v1\n');
        writeFileSync(join(root, 'readme.md'), 'docs\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':tada: Base');

        git(root, 'switch', '--quiet', '--create', 'bugfix/rename-scope', 'develop');
        const start = git(root, 'rev-parse', 'HEAD');

        // Rename the sole inScope directory (`app` -> `newname`) AND modify an out-of-scope file (`readme.md`).
        git(root, 'mv', 'app', 'newname');
        writeFileSync(join(root, 'readme.md'), 'changed outside scope\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':bug: Rename app directory and edit readme');

        const executedCommands: string[] = [];
        const steps = Array.from({ length: playbookStepCount('BUG_FIX') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'done' }));
        const res: TaskResult = {
            status: 'done', summary: 'Renamed.', questions: [], guidanceUsed: [], steps, findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const verdict = await verifyTask({
            git: new Git(root), root, config: loadRepositoryConfig(root), punchList: validPunchList('row11'),
            task: {
                id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Fix.', allowed: 'code',
                inScope: ['app'], steps: ['Fix.'], outcomes: ['Done.'], checks: ['focused-check'],
            },
            run: {
                id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1', startCommit: start, endCommit: null,
                rounds: 0, turns: 1, attempt: 1, result: res, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            },
            result: res, log: () => undefined,
            runCommand: async (command) => {
                executedCommands.push(command);

                return { exitCode: 0, stdout: '', stderr: '', output: '', truncated: false, timedOut: false, signal: null, invocationId: 'cmd', cleanupConfirmed: true };
            },
        });

        assert.ok(verdict.failures.some((f) => f.includes('outside inScope (app)')), 'renamed inScope directory must still enforce scope');
        assert.deepEqual(executedCommands, [], 'out-of-scope failure must reject cheaply with ZERO focused-check or full-gate calls');
    });

    it('keeps linked-worktree archive keys and displayed history stable as another same-ID archive appears and goes offline (AU-37)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-au37-xdg-'));

        try {
            const root = initMinimalRepo('lad-a4-au37-repo-');
            const wt1 = join(mkdtempSync(join(tmpdir(), 'lad-a4-au37-wt1-')), 'wt1');
            const wt2 = join(mkdtempSync(join(tmpdir(), 'lad-a4-au37-wt2-')), 'wt2');

            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/wt1', wt1, 'develop');
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/wt2', wt2, 'develop');

            const collidingRunId = '20261118-120000';
            const dir1 = join(checkoutStateDirectory(wt1), collidingRunId);
            const dir2 = join(checkoutStateDirectory(wt2), collidingRunId);

            mkdirSync(dir1, { recursive: true });
            mkdirSync(dir2, { recursive: true });

            const baseRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };

            writeFileSync(join(dir1, 'state.json'), JSON.stringify({
                runId: collidingRunId, repository: wt1, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null,
                punchLists: [{
                    file: '/w1.json', digest: 'd1', id: 'list-a', branch: 'feature/wt1', base: 'develop', after: 'merge', status: 'merged',
                    tasks: [{
                        id: 'task-1', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                        rounds: 0, turns: 1, attempt: 1, result: { ...baseRes, notes: ['Archive 1 distinct note.'] }, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            }));

            const initial = readLedger(root);

            assert.equal(initial.length, 1);
            const key1 = initial[0]!.key;

            recordDecision(root, { at: '2026-11-18T13:00:00.000Z', kind: 'dismissed', reason: 'reviewed archive 1', keys: [key1] });
            assert.equal(readLedger(root)[0]?.status, 'dismissed');

            // Introduce Archive 2 with the exact same legacy timestamp runId!
            writeFileSync(join(dir2, 'state.json'), JSON.stringify({
                runId: collidingRunId, repository: wt2, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null,
                punchLists: [{
                    file: '/w2.json', digest: 'd2', id: 'list-b', branch: 'feature/wt2', base: 'develop', after: 'merge', status: 'merged',
                    tasks: [{
                        id: 'task-1', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2', startCommit: 'a', endCommit: 'c',
                        rounds: 0, turns: 1, attempt: 1, result: { ...baseRes, notes: ['Archive 2 distinct note.'] }, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            }));

            const both = readLedger(root);
            const firstWithBoth = both.find((n) => n.text === 'Archive 1 distinct note.');

            assert.equal(firstWithBoth?.key, key1, 'introducing Archive 2 must NEVER mutate Archive 1 key');
            assert.equal(firstWithBoth?.status, 'dismissed', 'introducing Archive 2 must NEVER lose Archive 1 dismissal');
            assert.deepEqual(firstWithBoth?.history.map((h) => h.kind), ['dismissed']);

            // Restore Archive 1, then take Archive 2 offline and bring it back!
            recordDecision(root, { at: '2026-11-18T14:00:00.000Z', kind: 'restored', keys: [key1] });
            renameSync(join(dir2, 'state.json'), join(dir2, 'offline.json'));

            const offlineFirst = readLedger(root).find((n) => n.text === 'Archive 1 distinct note.');

            assert.equal(offlineFirst?.key, key1, 'taking Archive 2 offline must NEVER mutate Archive 1 key');
            assert.equal(offlineFirst?.status, 'offered', 'taking Archive 2 offline must preserve restored status');
            assert.deepEqual(offlineFirst?.history.map((h) => h.kind), ['dismissed', 'restored']);

            renameSync(join(dir2, 'offline.json'), join(dir2, 'state.json'));
            const backFirst = readLedger(root).find((n) => n.text === 'Archive 1 distinct note.');

            assert.equal(backFirst?.key, key1);
            assert.equal(backFirst?.status, 'offered');
            assert.deepEqual(backFirst?.history.map((h) => h.kind), ['dismissed', 'restored']);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('prevents a historic unqualified flat dismissal from binding to attempt 1 of a multi-attempt occurrence-0 finding (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a4-au38-xdg-'));

        try {
            const root = initMinimalRepo('lad-a4-au38-repo-');
            const list: PunchList = {
                schemaVersion: 1, id: 'pay.v2', kind: 'bugfix', after: 'hold', title: 'AU-38', goal: 'Audit.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Done.'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au38-list-')), 'pay.v2.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const mkFinding = (attemptNum: number): ReviewFinding => ({
                id: 'F-1', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'rare',
                title: `Attempt ${attemptNum} finding`, location: `tracked.txt:${attemptNum}`, fixed: false, proofTest: null,
            });
            const store = RunStore.reserve(root, new Date('2025-08-01T00:00:00.000Z'));
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: '2025-08-01T00:00:00.000Z', status: 'done', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'pay.v2', occurrence: 0,
                    branch: 'bugfix/pay', base: 'develop', after: 'hold', status: 'merged',
                    tasks: [{
                        id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                        rounds: 1, turns: 2, attempt: 2,
                        recordedFindings: [
                            { attempt: 1, turn: 1, finding: mkFinding(1) },
                            { attempt: 2, turn: 2, finding: mkFinding(2) },
                        ],
                        result: {
                            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [mkFinding(2)],
                            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                            story: [], requirementReview: [], walk: [], handoff: null,
                        },
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            // Append a historic flat unqualified dismissal `<runId>/pay.v2/audit/F-1` at occurrence 0!
            const legacyBase = checkoutStateDirectory(root);

            mkdirSync(legacyBase, { recursive: true });
            writeFileSync(
                join(legacyBase, 'ledger.jsonl'),
                `${JSON.stringify({ kind: 'dismissed', at: '2025-08-02T00:00:00.000Z', reason: 'historic flat decision', keys: [`${store.runId}/pay.v2/audit/F-1`] })}\n`,
            );

            const rows = readLedger(root).filter((n) => n.source === 'finding' && n.id === 'F-1');

            assert.equal(rows.length, 2, 'both attempt 1 and attempt 2 must appear');
            assert.deepEqual(rows.map((r) => [r.attempt, r.status, r.history.length]), [
                [1, 'judge', 0],
                [2, 'judge', 0],
            ], 'ambiguous historic flat dismissal at occurrence 0 must attach to NEITHER attempt');

            // Dismissing attempt 1 by its explicit canonical key dismisses ONLY attempt 1!
            recordDecision(root, { at: '2025-08-03T00:00:00.000Z', kind: 'dismissed', reason: 'attempt 1 only', keys: [rows[0]!.key] });
            const afterExplicit = readLedger(root).filter((n) => n.source === 'finding' && n.id === 'F-1');

            assert.deepEqual(afterExplicit.map((r) => [r.attempt, r.status]), [[1, 'dismissed'], [2, 'judge']]);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('preserves identical equal-time ledger decisions across dismiss, restore, and re-dismiss across XDG roots (AU-63)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdgA = mkdtempSync(join(tmpdir(), 'lad-a4-au63-a-'));
        const xdgB = mkdtempSync(join(tmpdir(), 'lad-a4-au63-b-'));

        process.env['XDG_STATE_HOME'] = xdgA;

        try {
            const root = initMinimalRepo('lad-a4-au63-repo-');
            const store = RunStore.reserve(root);
            const list = validPunchList('au63');
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a4-au63-list-')), 'au63.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);
            store.save({
                runId: store.runId, repository: root, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au63', occurrence: 0,
                    branch: 'chore/au63', base: 'develop', after: 'hold', status: 'merged',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                        rounds: 0, turns: 1, attempt: 1,
                        result: {
                            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                            noChange: null, notes: ['Follow-up note for equal-time test.'], noteReview: [], findingReview: [],
                            coverage: [], brief: [], story: [], requirementReview: [], walk: [], handoff: null,
                        },
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            });

            const key = readLedger(root)[0]!.key;
            const sameTimestamp = '2026-11-18T15:00:00.000Z';
            const identicalDismiss = { at: sameTimestamp, kind: 'dismissed' as const, reason: 'reviewed', keys: [key] };

            // Dismiss in XDG A, restore in XDG B, then dismiss AGAIN with identical JSON at the exact same timestamp in XDG A!
            recordDecision(root, identicalDismiss);
            process.env['XDG_STATE_HOME'] = xdgB;
            recordDecision(root, { at: sameTimestamp, kind: 'restored', keys: [key] });
            process.env['XDG_STATE_HOME'] = xdgA;
            recordDecision(root, identicalDismiss);

            for (const xdg of [xdgA, xdgB]) {
                process.env['XDG_STATE_HOME'] = xdg;
                const row = readLedger(root)[0];

                assert.equal(row?.status, 'dismissed', `final equal-time dismissal must win in ${xdg}`);
                assert.deepEqual(row?.history.map((h) => h.kind), ['dismissed', 'restored', 'dismissed']);
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });
});
