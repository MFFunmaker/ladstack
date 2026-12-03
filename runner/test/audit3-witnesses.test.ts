import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { extendFromFile, planRun } from '../src/commands.ts';
import { evaluateProofWitness, parseJUnitReport, proofChecks, ProofRestoreError } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { restrictedReadOnlyEnv, streamRuntime } from '../src/drivers/driver.ts';
import { extendRun } from '../src/extend.ts';
import { unresolvedCriticalSubjects } from '../src/findings.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { readLedger, recordDecision, runStates } from '../src/ledger.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import { findProfile } from '../src/profiles.ts';
import { publish } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard } from '../src/report.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { drive, mergeHeldBranchDetailed, partitionRareCriticalQuestions } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { checkoutStateDirectory, RunStore } from '../src/state.ts';
import type { RunState } from '../src/state.ts';
import { submitGroupDisposition } from '../src/watch.ts';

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

function sampleState(repository: string, runId: string, status: RunState['status'], createdAt: string): RunState {
    return {
        runId,
        repository,
        createdAt,
        status,
        reason: status === 'held' ? 'held for review' : null,
        punchLists: [],
    };
}

describe('Closing Audit 3 independent witnesses', () => {
    it('discovers complete snapshots awaiting activation in latest, unfinished, and planRun (AU-54)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a3-au54-xdg-'));

        process.env['XDG_STATE_HOME'] = xdg;

        try {
            const root = initMinimalRepo('lad-a3-au54-repo-');
            const first = RunStore.reserve(root, new Date('2026-11-26T10:00:00.000Z'));

            first.save(sampleState(root, first.runId, 'done', '2026-11-26T10:00:00.000Z'));

            const second = RunStore.reserve(root, new Date('2026-11-26T10:05:00.000Z'));

            chmodSync(second.baseDirectory, 0o555);

            try {
                assert.throws(() => second.save(sampleState(root, second.runId, 'running', '2026-11-26T10:05:00.000Z')));
            } finally {
                chmodSync(second.baseDirectory, 0o755);
            }

            // Complete state.json + .activation-pending MUST NOT disappear from ordinary discovery or start preflight!
            assert.equal(existsSync(join(second.directory, 'state.json')), true);
            assert.equal(existsSync(join(second.directory, '.activation-pending')), true);
            assert.equal(RunStore.latest(root)?.runId, second.runId, 'RunStore.latest must discover complete pending-activation snapshot');
            assert.deepEqual(
                RunStore.unfinished(root).map((entry) => entry.state.runId),
                [second.runId],
                'RunStore.unfinished must report complete pending-activation snapshot',
            );

            const plan = planRun(root, [join(root, 'next.json')]);

            assert.ok(
                plan.problems.some((line) => line.includes(second.runId)),
                `planRun must refuse starting a new run while ${second.runId} awaits activation`,
            );

            // An under-lease command (`extendFromFile`) recovers pending activation and clears `.activation-pending`!
            extendFromFile(root, join(root, 'missing.json'));
            assert.equal(existsSync(join(second.directory, '.activation-pending')), false, 'under-lease entry point must recover pending activation and clear marker');
            assert.equal(readFileSync(join(second.baseDirectory, 'current'), 'utf8').trim(), second.runId);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('uses one unified discovery inventory so older held runs beat newer finished runs in the same root and survive XDG changes (AU-26)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdgA = mkdtempSync(join(tmpdir(), 'lad-a3-au26-a-'));
        const xdgB = mkdtempSync(join(tmpdir(), 'lad-a3-au26-b-'));
        const root = initMinimalRepo('lad-a3-au26-repo-');

        process.env['XDG_STATE_HOME'] = xdgA;

        try {
            // 1. Within ONE legacy root, create an older held run and a newer finished run whose `current` points to the newer finished run!
            const legacyBase = checkoutStateDirectory(root);
            const olderHeldId = '20261125-100000';
            const newerDoneId = '20261125-101000';

            mkdirSync(join(legacyBase, olderHeldId), { recursive: true });
            mkdirSync(join(legacyBase, newerDoneId), { recursive: true });
            writeFileSync(join(legacyBase, olderHeldId, 'state.json'), JSON.stringify(sampleState(root, olderHeldId, 'held', '2026-11-25T10:00:00.000Z')));
            writeFileSync(join(legacyBase, newerDoneId, 'state.json'), JSON.stringify(sampleState(root, newerDoneId, 'done', '2026-11-25T10:10:00.000Z')));
            writeFileSync(join(legacyBase, 'current'), `${newerDoneId}\n`);

            assert.deepEqual(RunStore.unfinished(root).map((entry) => entry.state.runId), [olderHeldId]);
            assert.equal(
                RunStore.latest(root)?.runId,
                olderHeldId,
                'RunStore.latest must match RunStore.unfinished and select the older held run over a newer finished current pointer in the same root',
            );

            // 2. Migrate under lease in XDG A (e.g. via any mutating command), then switch to XDG B: held run stays visible!
            extendFromFile(root, join(root, 'missing.json'));
            process.env['XDG_STATE_HOME'] = xdgB;
            assert.equal(RunStore.latest(root)?.runId, olderHeldId, 'migrated legacy held run must remain visible after switching XDG_STATE_HOME');
            assert.deepEqual(RunStore.unfinished(root).map((entry) => entry.state.runId), [olderHeldId]);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('prevents an already-detached foreign worktree from attaching to develop during prepared commit (AU-19)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au19-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au19-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/occ', 'develop');
            writeFileSync(join(root, 'occupancy.txt'), 'topic\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add occupancy file');
            const H = git(root, 'rev-parse', 'chore/occ');

            git(root, 'switch', '--quiet', 'develop');

            // Create an ALREADY-DETACHED foreign linked worktree at B BEFORE publication begins.
            const foreignWt = mkdtempSync(join(tmpdir(), 'lad-a3-au19-wt-'));

            git(root, 'worktree', 'add', '--quiet', '--detach', foreignWt, B);

            const list: PunchList = {
                schemaVersion: 1, id: 'occ', kind: 'chore', after: 'hold', title: 'Occ', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', goal: 'Done.', allowed: 'code', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au19-list-')), 'occ.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const store = RunStore.reserve(root);
            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'occ', occurrence: 0,
                    branch: 'chore/occ', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            const lease = requireRepositoryLease(root);
            const realGit = new Git(root);
            let switchDuringCommitExit = -1;

            // Wrap updateRefsTransactionInteractive to fire the exact Audit 3 timing probe:
            // attempt to attach the already-detached foreign worktree to `develop` IMMEDIATELY
            // after the installer's final occupancy check returns and BEFORE `commit` writes!
            const wrappedGit = Object.assign(Object.create(Git.prototype) as Git, realGit, {
                async updateRefsTransactionInteractive(
                    commands: string[],
                    beforeCommit?: () => void | Promise<void>,
                ) {
                    return realGit.updateRefsTransactionInteractive(commands, async () => {
                        await beforeCommit?.();
                        const sw = spawnSync('git', ['switch', '--quiet', '--ignore-other-worktrees', 'develop'], { cwd: foreignWt, encoding: 'utf8' });

                        switchDuringCommitExit = sw.status ?? -1;
                    });
                },
            });
            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: wrappedGit, print: () => undefined, interrupted: false, lease };

            try {
                const outcome = await publish(lease, ctx, {
                    state, run: state.punchLists[0]!, occurrence: 0, punchList: list,
                    by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [],
                });

                assert.notEqual(switchDuringCommitExit, 0, 'Git HEAD.lock must prevent detached foreign worktree from attaching to develop during prepared commit (AU-19)');
                assert.equal(outcome.outcome, 'published');
                assert.equal(git(foreignWt, 'status', '--porcelain'), '', 'foreign worktree must never suffer a staged deletion (D occupancy.txt)');
                assert.equal(git(foreignWt, 'branch', '--show-current'), '', 'foreign worktree must remain detached');
            } finally {
                lease.release();
                git(root, 'worktree', 'remove', '--force', foreignWt);
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('invalidates cached gate authorization when gitignored installed dependency bytes mutate with unchanged manifests (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au11-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au11-repo-');

            writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
            writeFileSync(join(root, 'package.json'), '{"name":"demo","version":"1.0.0"}\n');
            mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true });
            writeFileSync(join(root, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
            git(root, 'add', '.gitignore', 'package.json');
            git(root, 'commit', '--quiet', '-m', ':wrench: Add manifest and ignore node_modules');

            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/dep-drift', 'develop');
            writeFileSync(join(root, 'feature.txt'), 'ok\n');
            git(root, 'add', 'feature.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add feature');
            const H = git(root, 'rev-parse', 'chore/dep-drift');

            git(root, 'switch', '--quiet', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'dep-drift', kind: 'chore', after: 'hold', title: 'Dep drift', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', goal: 'Done.', allowed: 'code', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au11-list-')), 'dep-drift.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const rareCrit: ReviewFinding = {
                id: 'RC-DEP-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
                title: 'Rare dep issue', affects: 'runtime', trigger: 'rare', location: 'feature.txt:1', fixed: false,
            };
            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [rareCrit],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'dep-drift', occurrence: 0,
                    branch: 'chore/dep-drift', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false };
            const firstHold = await mergeHeldBranchDetailed(state, ctx, false);

            assert.equal(firstHold.outcome, 'held-decision');
            const pending = state.punchLists[0]!.pendingCritical!;

            // Mutate ONLY the gitignored installed dependency file — manifests stay byte-identical!
            writeFileSync(join(root, 'node_modules', 'dep', 'index.js'), 'module.exports = 999;\n');

            const resp = await submitGroupDisposition(root, {
                requestId: 'req-au11-stale-dep',
                run: pending.run,
                occurrence: pending.occurrence,
                revision: pending.revision,
                group: pending.group,
                decisions: [{ subject: pending.subjects[0]!.subject, choice: 'Accept', reason: 'Accepting stale dep group.' }],
            });

            assert.notEqual(resp.status, 200, 'mutated installed dependency bytes must invalidate prior Critical authorization (AU-11)');
            assert.equal(git(root, 'rev-parse', 'develop'), B, 'develop must stay at B when installed dependencies changed after gate');
            assert.ok(store.events().filter((e) => e['type'] === 'gate.started').length >= 2, 'invalidated dependency snapshot must trigger a fresh gate run');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('rejects a symlinked top-level node_modules dependency root before running the gate (AU-51)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au51-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au51-repo-');
            const externalDeps = mkdtempSync(join(tmpdir(), 'lad-a3-au51-extdeps-'));

            mkdirSync(join(externalDeps, 'pkg'), { recursive: true });
            writeFileSync(join(externalDeps, 'pkg', 'index.js'), 'module.exports = "outside";\n');
            symlinkSync(externalDeps, join(root, 'node_modules'));
            writeFileSync(join(root, '.gitignore'), 'node_modules\n');
            git(root, 'add', '.gitignore');
            git(root, 'commit', '--quiet', '-m', ':memo: Ignore node_modules');

            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/sym-root', 'develop');
            writeFileSync(join(root, 'f.txt'), 'ok\n');
            git(root, 'add', 'f.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add file');
            const H = git(root, 'rev-parse', 'chore/sym-root');

            git(root, 'switch', '--quiet', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'sym-root', kind: 'chore', after: 'hold', title: 'Sym root', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', goal: 'Done.', allowed: 'code', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au51-list-')), 'sym-root.json');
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
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'sym-root', occurrence: 0,
                    branch: 'chore/sym-root', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false };
            const res = await mergeHeldBranchDetailed(state, ctx, false);

            assert.notEqual(res.outcome, 'published', 'symlinked top-level node_modules must never publish (AU-51)');
            assert.match(res.message ?? '', /symlink|outside gate checkout/i);
            assert.equal(git(root, 'rev-parse', 'develop'), B, 'develop must stay at B');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('preserves admitted skip-rest intent on a Critical decision so Watch Accept completes publication cleanly (AU-64)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au64-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au64-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/skip-crit', 'develop');
            writeFileSync(join(root, 'work.txt'), 'done\n');
            git(root, 'add', 'work.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add work');
            const H = git(root, 'rev-parse', 'chore/skip-crit');

            git(root, 'switch', '--quiet', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'skip-crit', kind: 'chore', after: 'hold', title: 'Skip crit', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', goal: 'Built.', allowed: 'code', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] },
                    { id: 'optional-doc', title: 'Optional doc', mode: 'FEATURE_IMPLEMENTATION', goal: 'Optional.', allowed: 'code', steps: ['Doc.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au64-list-')), 'skip-crit.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const rareCrit: ReviewFinding = {
                id: 'RC-SKIP-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
                title: 'Rare early-merge finding', affects: 'admin', trigger: 'rare', location: 'work.txt:1', fixed: false,
            };
            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [rareCrit],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'stopped', reason: 'stopped', revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'skip-crit', occurrence: 0,
                    branch: 'chore/skip-crit', base: 'develop', after: 'hold', status: 'running',
                    tasks: [
                        {
                            id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                            rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'optional-doc', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null,
                            rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            };

            store.save(state);

            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false };
            const hold = await mergeHeldBranchDetailed(state, ctx, false, true);

            assert.equal(hold.outcome, 'held-decision', 'valid --skip-rest with rare Critical must enter decision hold');
            const pending = state.punchLists[0]!.pendingCritical!;

            // Watch Accept submits without skipRest=true; admitted skip intent must be preserved & revalidated!
            const acceptResp = await submitGroupDisposition(root, {
                requestId: 'req-au64-accept',
                run: pending.run,
                occurrence: pending.occurrence,
                revision: pending.revision,
                group: pending.group,
                decisions: [{ subject: pending.subjects[0]!.subject, choice: 'Accept', reason: 'Accept with optional task skipped.' }],
            });

            assert.equal(acceptResp.status, 200, `Watch Accept must complete admitted skip-rest decision instead of returning 409 (AU-64): ${acceptResp.lines.join('\n')}`);
            assert.notEqual(git(root, 'rev-parse', 'develop'), B, 'develop must advance to published merge commit C');
            const saved = store.load();

            assert.equal(saved.punchLists[0]?.status, 'merged');
            assert.equal(saved.punchLists[0]?.tasks[1]?.status, 'done');
            assert.equal(saved.punchLists[0]?.tasks[1]?.attempt, 0);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('prevents a bare remediation review from settling two audit attempts of the same Critical ID (AU-8)', () => {
        const list: PunchList = {
            schemaVersion: 1, id: 'au8-pair', kind: 'bugfix', title: 'AU-8 pair', goal: 'Goal.',
            authority: [{ path: 'ladstack.json', governs: 'config' }],
            tasks: [
                { id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Built.', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] },
                { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', allowed: 'read-only', goal: 'Audited.', steps: ['Audit.'], outcomes: ['Audited.'] },
                { id: 'remediate', title: 'Remediate', mode: 'REMEDIATION', profile: 'google-gemini-4-neon', allowed: 'code', goal: 'Fixed.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
            ],
        };
        const fAttempt1: ReviewFinding = {
            id: 'F-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'uncommon', confidence: 'confirmed',
            title: 'Attempt 1 critical defect', location: 'src/a.ts:10', fixed: false,
        };
        const fAttempt2: ReviewFinding = {
            id: 'F-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'uncommon', confidence: 'confirmed',
            title: 'Attempt 2 critical defect', location: 'src/a.ts:20', fixed: false,
        };
        const baseResult: TaskResult = {
            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const run: RunState['punchLists'][number] = {
            file: '/x.json', digest: 'd', id: 'au8-pair', occurrence: 0, branch: 'bugfix/au8-pair', base: 'develop', after: 'hold', status: 'held',
            tasks: [
                {
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's0', startCommit: 'a', endCommit: 'b',
                    rounds: 0, turns: 1, attempt: 1, result: baseResult, questions: [], runnerQuestion: false, nextMessage: null,
                    failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
                {
                    id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's1', startCommit: 'b', endCommit: 'b',
                    rounds: 1, turns: 2, attempt: 2,
                    recordedFindings: [
                        { attempt: 1, turn: 1, finding: fAttempt1 },
                        { attempt: 2, turn: 2, finding: fAttempt2 },
                    ],
                    result: { ...baseResult, findings: [fAttempt2] },
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
                {
                    id: 'remediate', profile: 'google-gemini-4-neon', status: 'done', sessionId: 's2', startCommit: 'b', endCommit: 'c',
                    rounds: 0, turns: 1, attempt: 1,
                    proofs: [{ subject: 'finding', id: 'F-1', onStartCommit: 'failed' }],
                    result: {
                        ...baseResult,
                        findings: [{ ...fAttempt2, fixed: true }],
                        // Bare `F-1` is ambiguous across attempts 1 & 2 and MUST settle NEITHER!
                        findingReview: [{ finding: 'F-1', status: 'fixed', evidence: 'commit c' }],
                    },
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
            ],
        };

        const openBare = unresolvedCriticalSubjects({ runId: 'run-au8' }, 0, list, run);

        assert.equal(openBare.length, 2, 'bare F-1 on declared audit/remediation pair must NOT settle two distinct attempts (AU-8)');

        // Attempt-qualified `audit#2:F-1` settles ONLY attempt 2, leaving attempt 1 open!
        run.tasks[2]!.result!.findingReview = [{ finding: 'audit#2:F-1', status: 'fixed', evidence: 'commit c' }];
        const openQualified = unresolvedCriticalSubjects({ runId: 'run-au8' }, 0, list, run);

        assert.equal(openQualified.length, 1, 'attempt-qualified review must settle only attempt 2');
        assert.equal(openQualified[0]?.subject[0][3], 1);
        assert.equal(openQualified[0]?.title, 'Attempt 1 critical defect');
    });

    it('retains held status and pending Critical group when punch-list bytes change on contained-tip resume (AU-9)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au9-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au9-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au9-drift', 'develop');
            const list: PunchList = {
                schemaVersion: 1, id: 'au9-drift', kind: 'bugfix', after: 'hold', title: 'AU-9 drift', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Done.', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au9-list-')), 'au9-drift.json');
            const originalText = JSON.stringify(list);

            writeFileSync(listFile, originalText);

            const rareCrit: ReviewFinding = {
                id: 'RC-DRIFT-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
                title: 'Rare drift finding', affects: 'auth', trigger: 'rare', location: 'src/a.ts:1', fixed: false,
            };
            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [rareCrit],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const runEntry: RunState['punchLists'][number] = {
                file: listFile, digest: createHash('sha256').update(originalText).digest('hex'), id: 'au9-drift', occurrence: 0,
                branch: 'bugfix/au9-drift', base: 'develop', after: 'hold', status: 'held',
                tasks: [{
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: B,
                    rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                    failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                }],
            };

            runEntry.pendingCritical = {
                run: store.runId, occurrence: 0, revision: 1, B, H: B, C: B, group: 'grp-au9',
                controls: { list: 'l', authority: 'a', policy: 'p', deployment: 'd', inventory: 'i', registry: 'r', environment: 'e', generation: 1 },
                subjects: unresolvedCriticalSubjects({ runId: store.runId }, 0, list, runEntry),
            };
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: 'held for decision', revision: 1,
                punchLists: [runEntry],
            };

            store.save(state);

            // Mutate punch-list bytes on disk with NO digest-matched copy in store.directory.
            writeFileSync(listFile, JSON.stringify({ ...list, goal: 'Mutated on disk.' }));

            await drive(state, { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false });

            assert.equal(state.status, 'held', 'drifted punch list on contained-tip resume must stay held (AU-9)');
            assert.equal(state.punchLists[0]?.status, 'held', 'occurrence must NOT be marked merged when punch list cannot be verified (AU-9)');
            assert.ok(state.punchLists[0]?.pendingCritical != null, 'pendingCritical group must NOT be cleared when punch list load fails (AU-9)');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('keeps mixed finding-disposition plus independent customer-action questions blocking instead of parking them (AU-10)', () => {
        const rareFinding: ReviewFinding = {
            id: 'F-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
            title: 'Rare session edge case', affects: 'sessions', trigger: 'rare', location: 'src/a.ts:1', fixed: false,
        };
        const currentResult: TaskResult = {
            status: 'needs_input', summary: 'Need confirmation.', questions: [], guidanceUsed: [], steps: [], findings: [rareFinding],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const run: RunState['punchLists'][number] = {
            file: '/x.json', digest: 'd', id: 'au10-mixed', occurrence: 0, branch: 'bugfix/au10', base: 'develop', after: 'hold', status: 'running',
            tasks: [{
                id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'running', sessionId: 's1', startCommit: 'a', endCommit: null,
                rounds: 0, turns: 1, attempt: 1,
                recordedFindings: [{ attempt: 1, turn: 1, finding: rareFinding }],
                result: currentResult, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            }],
        };

        const split = partitionRareCriticalQuestions([
            {
                question: 'Should we accept F-1 and send a customer renewal email?',
                options: ['Yes', 'No'],
                recommendation: null,
                findingRefs: ['run-au10/0/audit#1:finding:F-1'],
            },
            {
                question: 'Should we accept F-1 and update the onboarding banner?',
                options: ['Accept and update banner', 'Fix first'],
                recommendation: null,
                findingRefs: ['run-au10/0/audit#1:finding:F-1'],
                dispositionOnly: true,
            },
            {
                question: 'Should we accept or fix F-1?',
                options: ['Accept', 'Fix'],
                recommendation: null,
                findingRefs: ['run-au10/0/audit#1:finding:F-1'],
            },
        ], run, currentResult, 'audit', { runId: 'run-au10', occurrence: 0, attempt: 1 });

        assert.equal(split.parked.length, 1, 'only pure disposition-only rare Critical question may park (AU-10)');
        assert.equal(split.blocking.length, 2, 'questions mixing customer renewal email or independent actions must remain blocking (AU-10)');
    });

    it('replays identical Accept requestId as 200 for an externally contained topic with open Critical (AU-23)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au23-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au23-repo-');
            const baseStart = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au23-ext', 'develop');
            writeFileSync(join(root, 'ext.txt'), 'topic commit\n');
            git(root, 'add', 'ext.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add external topic commit');
            const H = git(root, 'rev-parse', 'bugfix/au23-ext');

            // Operator integrates topic externally into develop (H != B, H is ancestor of B).
            git(root, 'switch', '--quiet', 'develop');
            git(root, 'merge', '--quiet', '--no-ff', 'bugfix/au23-ext', '-m', ':twisted_rightwards_arrows: External integration');

            const list: PunchList = {
                schemaVersion: 1, id: 'au23-ext', kind: 'bugfix', after: 'hold', title: 'AU-23 ext', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Done.', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au23-list-')), 'au23-ext.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const rareCrit: ReviewFinding = {
                id: 'RC-EXT-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
                title: 'Rare external finding', affects: 'ext', trigger: 'rare', location: 'ext.txt:1', fixed: false,
            };
            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [rareCrit],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: 'held', revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au23-ext', occurrence: 0,
                    branch: 'bugfix/au23-ext', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: baseStart, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false };
            const hold = await mergeHeldBranchDetailed(state, ctx, false);

            assert.equal(hold.outcome, 'held-decision');
            const pending = state.punchLists[0]!.pendingCritical!;
            const reply = {
                requestId: 'req-au23-ext-accept',
                run: pending.run,
                occurrence: pending.occurrence,
                revision: pending.revision,
                group: pending.group,
                decisions: [{ subject: pending.subjects[0]!.subject, choice: 'Accept' as const, reason: 'Accepting external integration.' }],
            };

            const first = await submitGroupDisposition(root, reply);
            const second = await submitGroupDisposition(root, reply);

            assert.equal(first.status, 200, `first Accept on externally contained topic must succeed: ${first.lines.join('\n')}`);
            assert.equal(second.status, 200, `identical Accept replay on externally contained topic must return 200 instead of 400 (AU-23): ${second.lines.join('\n')}`);
            assert.equal(second.receipt?.requestId, reply.requestId);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('queues publication.decision durably with the Fix state save so post-save crashes flush it exactly once on replay (AU-47)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au47-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au47-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au47-fix', 'develop');
            writeFileSync(join(root, 'fix.txt'), 'topic\n');
            git(root, 'add', 'fix.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add fix target');
            const H = git(root, 'rev-parse', 'bugfix/au47-fix');

            git(root, 'switch', '--quiet', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'au47-fix', kind: 'bugfix', after: 'hold', title: 'AU-47 fix', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Done.', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au47-list-')), 'au47-fix.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const rareCrit: ReviewFinding = {
                id: 'RC-FIX-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
                title: 'Rare fixable finding', affects: 'auth', trigger: 'rare', location: 'fix.txt:1', fixed: false,
            };
            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [rareCrit],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: 'held', revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au47-fix', occurrence: 0,
                    branch: 'bugfix/au47-fix', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            const baseCtx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false };
            const hold = await mergeHeldBranchDetailed(state, baseCtx, false);

            assert.equal(hold.outcome, 'held-decision');
            const pending = state.punchLists[0]!.pendingCritical!;
            const fixReply = {
                requestId: 'req-au47-fix-crash',
                run: pending.run,
                occurrence: pending.occurrence,
                revision: pending.revision,
                group: pending.group,
                decisions: [{ subject: pending.subjects[0]!.subject, choice: 'Fix' as const, reason: 'Repair before merge.' }],
            };

            // Simulate a crash immediately AFTER Fix state save (`afterDecision`).
            const crashCtx: RunContext = {
                ...baseCtx,
                publicationHooks: {
                    afterDecision: () => {
                        throw new Error('SIMULATED_CRASH_AFTER_FIX_SAVE');
                    },
                },
            };

            await assert.rejects(() => mergeHeldBranchDetailed(store.load(), crashCtx, false, false, { reply: fixReply }), /SIMULATED_CRASH_AFTER_FIX_SAVE/);

            // Fresh replay after crash MUST acknowledge repair-requested AND flush `publication.decision` exactly once!
            const replay = await mergeHeldBranchDetailed(store.load(), baseCtx, false, false, { reply: fixReply });

            assert.equal(replay.outcome, 'repair-requested');
            const decisionEvents = store.events().filter((event) => event['type'] === 'publication.decision');

            assert.equal(decisionEvents.length, 1, 'post-save Fix crash followed by replay must flush exactly one publication.decision event (AU-47)');

            // Second replay must stay idempotent (still exactly one event).
            const replay2 = await mergeHeldBranchDetailed(store.load(), baseCtx, false, false, { reply: fixReply });

            assert.equal(replay2.outcome, 'repair-requested');
            assert.equal(store.events().filter((event) => event['type'] === 'publication.decision').length, 1);
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('recovers from a proof-restore hold once the exact expected branch and SHA are cleanly restored (AU-28)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au28-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au28-repo-');

            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                gate: ['true'],
                defaultProfile: 'anthropic-opus-5.5',
                requirementTests: {
                    paths: ['test'],
                    tag: '\\[{id}\\]',
                    run: 'node test/{ids}.mjs',
                    runOne: 'node test/{test}.mjs',
                    report: 'report.xml',
                },
            }));
            writeFileSync(join(root, 'feature.txt'), 'broken\n');
            writeFileSync(join(root, '.gitignore'), 'report.xml\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':wrench: Add baseline feature and test config');

            const startCommit = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au28-recover', 'develop');
            writeFileSync(join(root, 'feature.txt'), 'fixed\n');
            mkdirSync(join(root, 'test'), { recursive: true });
            writeFileSync(join(root, 'test', 'R-1.mjs'), [
                '// [R-1]',
                "import { readFileSync, writeFileSync } from 'node:fs';",
                "const ok = readFileSync('feature.txt', 'utf8').trim() === 'fixed';",
                "const xml = ok",
                "  ? '<testsuite tests=\"1\" failures=\"0\"><testcase classname=\"req\" name=\"[R-1] checks feature\"/></testsuite>'",
                "  : '<testsuite tests=\"1\" failures=\"1\"><testcase classname=\"req\" name=\"[R-1] checks feature\"><failure type=\"AssertionError\">AssertionError: Expected fixed, got broken</failure></testcase></testsuite>';",
                "writeFileSync('report.xml', xml);",
                "process.exit(ok ? 0 : 1);",
            ].join('\n'));
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix feature for R-1');
            const preProofHead = git(root, 'rev-parse', 'HEAD');

            const list: PunchList = {
                schemaVersion: 1, id: 'au28-recover', kind: 'bugfix', after: 'hold', title: 'AU-28 recover', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                requirements: [{ id: 'R-1', severity: 'critical', status: 'covered' }],
                tasks: [{
                    id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Fixed.',
                    steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'], covers: ['R-1'], proveFirst: true,
                }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au28-list-')), 'au28-recover.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const doneResult: TaskResult = {
                status: 'done', summary: 'Fixed.', questions: [], guidanceUsed: [],
                steps: Array.from({ length: playbookStepCount('BUG_FIX') }, (_, index) => ({ step: index + 1, status: 'done' as const, evidence: 'Fixed.' })),
                findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [],
                brief: [], story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au28-recover', occurrence: 0,
                    branch: 'bugfix/au28-recover', base: 'develop', after: 'hold', status: 'running',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1', startCommit, endCommit: null,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: true,
                    }],
                }],
            };

            store.save(state);

            // Step 1: Inject ProofRestoreError leaving checkout detached at startCommit.
            const realGit = new Git(root);
            const faultyGit = Object.assign(Object.create(Git.prototype) as Git, realGit, {
                async atCommitWithPaths() {
                    git(root, 'switch', '--quiet', '--detach', startCommit);
                    throw new ProofRestoreError('injected checkout restore fault');
                },
            });

            await drive(state, { root, config: loadRepositoryConfig(root), store, git: faultyGit, print: () => undefined, interrupted: false });
            assert.equal(state.status, 'held');
            assert.equal(state.punchLists[0]?.recoveryHold?.expectedBranch, 'bugfix/au28-recover');
            assert.equal(state.punchLists[0]?.recoveryHold?.expectedHead, preProofHead);

            // While still detached at startCommit, fresh drive MUST remain held!
            await drive(state, { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false });
            assert.equal(state.status, 'held');
            assert.ok(state.punchLists[0]?.recoveryHold != null);

            // Step 2: Operator cleanly restores exact expected branch and pre-proof SHA.
            git(root, 'switch', '--quiet', 'bugfix/au28-recover');
            assert.equal(git(root, 'rev-parse', 'HEAD'), preProofHead);

            // Step 3: Fresh drive MUST verify restoration, clear recoveryHold, retry proof, and complete the task!
            await drive(state, { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false });

            assert.equal(state.punchLists[0]?.recoveryHold, null, 'restoring exact branch and SHA must clear recoveryHold (AU-28)');
            assert.equal(state.punchLists[0]?.tasks[0]?.status, 'done', 'recovered drive must retry proof and finish the interrupted task (AU-28)');
            assert.equal(state.punchLists[0]?.tasks[0]?.proofs?.[0]?.onStartCommit, 'failed');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('refuses to mark a held contained-tip occurrence merged while a declared closing audit remains pending (AU-58)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au58-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au58-repo-');
            const baseStart = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au58-audit', 'develop');
            writeFileSync(join(root, 'impl.txt'), 'implemented\n');
            git(root, 'add', 'impl.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Implement build step');
            const H = git(root, 'rev-parse', 'bugfix/au58-audit');

            // Integrate H into develop externally while closing audit is still pending!
            git(root, 'switch', '--quiet', 'develop');
            git(root, 'merge', '--quiet', '--no-ff', 'bugfix/au58-audit', '-m', ':twisted_rightwards_arrows: External merge');

            const list: PunchList = {
                schemaVersion: 1, id: 'au58-audit', kind: 'bugfix', after: 'hold', title: 'AU-58 audit', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Built.', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] },
                    { id: 'audit', title: 'Closing audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', allowed: 'read-only', goal: 'Audited.', steps: ['Audit.'], outcomes: ['Audited.'] },
                ],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au58-list-')), 'au58-audit.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const doneResult: TaskResult = {
                status: 'done', summary: 'Built.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: 'held', revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au58-audit', occurrence: 0,
                    branch: 'bugfix/au58-audit', base: 'develop', after: 'hold', status: 'held',
                    tasks: [
                        {
                            id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: baseStart, endCommit: H,
                            rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'pending', sessionId: null, startCommit: null, endCommit: null,
                            rounds: 0, turns: 0, attempt: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            };

            store.save(state);
            await drive(state, { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false });

            assert.equal(state.status, 'held', 'contained-tip resume with pending closing audit must remain held (AU-58)');
            assert.equal(state.punchLists[0]?.status, 'held', 'occurrence must NOT be marked merged while closing audit is pending (AU-58)');
            assert.equal(state.punchLists[0]?.tasks[1]?.status, 'pending');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('classifies held H == B zero-commit resume as no-change rather than external integration (AU-48)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au48-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au48-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/au48-noop', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'au48-noop', kind: 'chore', after: 'hold', title: 'AU-48 noop', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'check', title: 'Check', mode: 'BUG_FIX', allowed: 'code', goal: 'Checked.', steps: ['Check.'], outcomes: ['Checked.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au48-list-')), 'au48-noop.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const doneResult: TaskResult = {
                status: 'done', summary: 'Already satisfied.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: 'already satisfied', notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: 'held', revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au48-noop', occurrence: 0,
                    branch: 'chore/au48-noop', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'check', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: B,
                        rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);
            await drive(state, { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false });

            assert.equal(state.punchLists[0]?.status, 'merged');
            assert.equal(state.punchLists[0]?.noChangeCompleted, true, 'zero-commit H == B held resume must set noChangeCompleted (AU-48)');
            assert.equal(state.punchLists[0]?.externalIntegration ?? null, null, 'zero-commit H == B held resume must NOT fabricate externalIntegration (AU-48)');

            const card = buildScorecard(state, store.events(), ['true'], false);

            assert.equal(card.punchLists[0]?.integration, 'no-change', 'scorecard must report integration="no-change" instead of "external" (AU-48)');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('blocks synthetic LC_* secrets and masks host user-systemd/D-Bus visibility in read-only native sessions (AU-1)', async () => {
        const filtered = restrictedReadOnlyEnv({
            PATH: '/usr/bin',
            LANG: 'en_US.UTF-8',
            LC_ALL: 'C.UTF-8',
            LC_VERIFIER_SECRET: 'leaked-lc-secret',
            XDG_RUNTIME_DIR: '/run/user/1000',
            DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        });

        assert.equal(filtered['LC_ALL'], 'C.UTF-8', 'standard POSIX LC_ALL must remain allowed');
        assert.equal(filtered['LC_VERIFIER_SECRET'], undefined, 'synthetic LC_VERIFIER_SECRET must NOT pass locale allowlist (AU-1)');
        assert.equal(filtered['XDG_RUNTIME_DIR'], undefined, 'host XDG_RUNTIME_DIR must NOT be forwarded (AU-1)');
        assert.equal(filtered['DBUS_SESSION_BUS_ADDRESS'], undefined, 'host DBUS_SESSION_BUS_ADDRESS must NOT be forwarded (AU-1)');

        const sandboxBase = mkdtempSync(join(tmpdir(), 'lad-a3-au1-'));
        const sourceDir = join(sandboxBase, 'source');
        const scratchDir = join(sandboxBase, 'scratch');

        mkdirSync(sourceDir, { recursive: true });
        mkdirSync(scratchDir, { recursive: true });

        const prevLcSecret = process.env['LC_VERIFIER_SECRET'];

        process.env['LC_VERIFIER_SECRET'] = 'top-secret-lc-value';

        const probeScript = [
            "const { spawnSync } = require('node:child_process');",
            "const fs = require('node:fs');",
            "const sc = spawnSync('systemctl', ['--user', 'show-environment'], { encoding: 'utf8', timeout: 3000 });",
            'console.log(JSON.stringify({',
            '  lcSecret: process.env.LC_VERIFIER_SECRET ?? null,',
            '  xdgRuntime: process.env.XDG_RUNTIME_DIR ?? null,',
            '  dbusAddr: process.env.DBUS_SESSION_BUS_ADDRESS ?? null,',
            '  runUserEntries: fs.existsSync("/run/user") ? fs.readdirSync("/run/user") : [],',
            '  systemctlExit: sc.status,',
            '}));',
        ].join(' ');
        const records: Record<string, unknown>[] = [];

        try {
            const root = initMinimalRepo('lad-a3-au1-repo-');
            const outcome = await streamRuntime(
                [process.execPath, '-e', probeScript],
                {
                    cwd: sourceDir,
                    message: '',
                    sessionId: null,
                    profile: findProfile('anthropic-opus-5.5')!,
                    effort: 'high',
                    subagentModel: null,
                    subagentEffort: null,
                    schema: {},
                    allowed: 'read-only',
                    readOnly: true,
                    readDirectories: [],
                    writableDirectories: [scratchDir],
                    scratchDirectory: scratchDir,
                    caps: loadRepositoryConfig(root).caps,
                    feed: () => {},
                    transcript: () => {},
                },
                (rec) => records.push(rec),
            );

            assert.equal(outcome.exitCode, 0, `read-only probe failed: ${outcome.stderr}`);
            assert.equal(records.length, 1);
            assert.equal(records[0]?.['lcSecret'], null, 'child must not inherit LC_VERIFIER_SECRET (AU-1)');
            assert.equal(records[0]?.['xdgRuntime'], null, 'child must not inherit XDG_RUNTIME_DIR (AU-1)');
            assert.equal(records[0]?.['dbusAddr'], null, 'child must not inherit DBUS_SESSION_BUS_ADDRESS (AU-1)');
            assert.deepEqual(records[0]?.['runUserEntries'], [], 'host /run/user must be masked inside read-only bwrap (AU-1)');
            assert.notEqual(records[0]?.['systemctlExit'], 0, 'read-only child must NOT be able to query host user systemd manager (AU-1)');
        } finally {
            if (prevLcSecret === undefined) delete process.env['LC_VERIFIER_SECRET'];
            else process.env['LC_VERIFIER_SECRET'] = prevLcSecret;
        }
    });

    it('removes only controller-owned worktrees without pruning unrelated temporarily unavailable foreign worktrees (AU-65)', () => {
        const root = initMinimalRepo('lad-a3-au65-repo-');
        const base = git(root, 'rev-parse', 'develop');

        git(root, 'branch', 'chore/foreign', base);
        git(root, 'branch', 'chore/turn', base);

        const foreignBase = mkdtempSync(join(tmpdir(), 'lad-a3-au65-foreign-'));
        const foreignWt = join(foreignBase, 'wt');
        const parkedForeignWt = join(foreignBase, 'wt-temporarily-away');
        const controllerWt = join(mkdtempSync(join(tmpdir(), 'lad-a3-au65-ctrl-')), 'turn-wt');

        git(root, 'worktree', 'add', '--quiet', foreignWt, 'chore/foreign');
        assert.equal(git(foreignWt, 'branch', '--show-current'), 'chore/foreign');

        // Temporarily move the unrelated foreign worktree away (e.g. unmounted volume or moved dir).
        renameSync(foreignWt, parkedForeignWt);

        const g = new Git(root);
        const added = g.addLockedBranchWorktree(controllerWt, 'chore/turn', base, 'lad-turn-au65');

        assert.equal(added.ok, true);
        g.removeLockedWorktree(controllerWt);

        // Return the unrelated foreign worktree to its original path.
        renameSync(parkedForeignWt, foreignWt);

        const statusRes = spawnSync('git', ['status', '--porcelain'], { cwd: foreignWt, encoding: 'utf8' });

        assert.equal(statusRes.status, 0, `unrelated foreign worktree must remain intact after controller cleanup (AU-65): ${statusRes.stderr}`);
        assert.ok(
            g.worktrees().some((wt) => wt.path.includes(foreignWt)),
            'unrelated foreign worktree registration must NOT be pruned by controller worktree cleanup (AU-65)',
        );
    });

    it('never hands the operator shared root checkout to a resumed writable turn when root has an untracked file (AU-20)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au20-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au20-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'feature/au20-dirty', 'develop');
            // Operator leaves an untracked file on the topic branch in `root`.
            writeFileSync(join(root, 'operator-untracked.txt'), 'mine\n');

            const list: PunchList = {
                schemaVersion: 1, id: 'au20-dirty', kind: 'feature', after: 'hold', title: 'AU-20 dirty', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Done.', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au20-list-')), 'au20-dirty.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'stopped', reason: 'stopped', revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au20-dirty', occurrence: 0,
                    branch: 'feature/au20-dirty', base: 'develop', after: 'hold', status: 'running',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null, startCommit: B, endCommit: null,
                        rounds: 0, turns: 0, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            let receivedRoot = false;
            const scriptedClaude = {
                async turn(request: { cwd: string }) {
                    if (request.cwd === root) {
                        receivedRoot = true;
                        git(root, 'switch', '--quiet', 'develop');
                        writeFileSync(join(request.cwd, 'leaked-into-develop.txt'), 'oops\n');
                    }

                    return {
                        sessionId: 's1',
                        output: {
                            status: 'blocked' as const, summary: 'Blocked.', questions: [], guidanceUsed: [], steps: [], findings: [],
                            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                            story: [], requirementReview: [], walk: [], handoff: null,
                        },
                        error: null,
                    };
                },
            };

            await drive(state, {
                root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false,
                drivers: { claude: scriptedClaude },
            });

            assert.equal(receivedRoot, false, 'resumed writable turn must NEVER receive the shared operator root checkout (AU-20)');
            assert.equal(existsSync(join(root, 'leaked-into-develop.txt')), false, 'operator develop checkout must never receive a writable turn write (AU-20)');
            assert.equal(state.status, 'stopped', 'dirty root without persisted worktree must stop cleanly instead of falling back to root (AU-20)');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('retains uncommitted drafts in the exclusive turn worktree across blocked and crash exits and reacquires it on resume (AU-61)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au61-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au61-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'feature/au61-draft', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'au61-draft', kind: 'feature', after: 'hold', title: 'AU-61 draft', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Done.', steps: ['Do.'], outcomes: ['Done.'], checks: ['test -f draft.txt'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a3-au61-list-')), 'au61-draft.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au61-draft', occurrence: 0,
                    branch: 'feature/au61-draft', base: 'develop', after: 'hold', status: 'running',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null, startCommit: B, endCommit: null,
                        rounds: 0, turns: 0, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            let firstCwd = '';
            const blockedDriver = {
                async turn(request: { cwd: string }) {
                    firstCwd = request.cwd;
                    writeFileSync(join(request.cwd, 'draft.txt'), 'in-progress draft\n');

                    return {
                        sessionId: 's1',
                        output: {
                            status: 'blocked' as const, summary: 'Need dependency.', questions: [], guidanceUsed: [], steps: [], findings: [],
                            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                            story: [], requirementReview: [], walk: [], handoff: null,
                        },
                        error: null,
                    };
                },
            };

            // Step 1: Turn writes `draft.txt` and returns `blocked` -> worktree AND draft MUST survive!
            await drive(state, {
                root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false,
                drivers: { claude: blockedDriver },
            });

            assert.equal(state.status, 'blocked');
            assert.notEqual(firstCwd, root);
            assert.equal(existsSync(join(firstCwd, 'draft.txt')), true, 'uncommitted draft in exclusive turn worktree must survive blocked exit (AU-61)');

            // Step 2: Simulate operator switching `root` to `develop` while the locked worktree still holds `feature/au61-draft`!
            git(root, 'switch', '--quiet', 'develop');

            let resumedCwd = '';
            let sawDraftOnResume = false;
            const resumeDriver = {
                async turn(request: { cwd: string }) {
                    resumedCwd = request.cwd;
                    sawDraftOnResume = existsSync(join(request.cwd, 'draft.txt')) && readFileSync(join(request.cwd, 'draft.txt'), 'utf8') === 'in-progress draft\n';
                    git(request.cwd, 'add', 'draft.txt');
                    git(request.cwd, 'commit', '--quiet', '-m', ':sparkles: Commit resumed draft');

                    return {
                        sessionId: 's1',
                        output: {
                            status: 'done' as const, summary: 'Committed draft.', questions: [], guidanceUsed: [],
                            steps: Array.from({ length: playbookStepCount('FEATURE_IMPLEMENTATION') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'Done.' })),
                            findings: [], dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                            story: [], requirementReview: [], walk: [], handoff: null,
                        },
                        error: null,
                    };
                },
            };

            // Fresh drive loaded from disk MUST reacquire the exact worktree, see `draft.txt`, and complete without failing `git switch`!
            const reloaded = store.load();

            await drive(reloaded, {
                root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false,
                drivers: { claude: resumeDriver },
            });

            assert.equal(resumedCwd, firstCwd, 'resume must reacquire the exact persisted turn worktree (AU-61)');
            assert.equal(sawDraftOnResume, true, 'resumed turn must observe preserved draft.txt intact (AU-61)');
            assert.equal(reloaded.punchLists[0]?.tasks[0]?.status, 'done', 'resumed turn must finish cleanly instead of stranding (AU-61)');
            assert.equal(existsSync(firstCwd), false, 'completed task must clean up its turn worktree once done');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('rejects direct extendRun revisions that remove an existing required task even when text matches options.changed (AU-34)', () => {
        const original: PunchList = {
            schemaVersion: 1, id: 'au34-ext', kind: 'bugfix', after: 'hold', title: 'AU-34', goal: 'Goal.',
            authority: [{ path: 'ladstack.json', governs: 'config' }],
            tasks: [
                { id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Built.', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] },
                { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', allowed: 'read-only', goal: 'Audited.', steps: ['Audit.'], outcomes: ['Audited.'] },
            ],
        };
        const originalText = JSON.stringify(original);
        const originalDigest = createHash('sha256').update(originalText).digest('hex');
        const removedAuditPlusNew: PunchList = {
            ...original,
            tasks: [
                original.tasks[0]!,
                { id: 'extra', title: 'Extra', mode: 'BUG_FIX', allowed: 'code', goal: 'Extra.', steps: ['Extra.'], outcomes: ['Extra.'], checks: ['true'] },
            ],
        };
        const removedText = JSON.stringify(removedAuditPlusNew);
        const run: RunState['punchLists'][number] = {
            file: '/nonexistent/au34.json', digest: originalDigest, id: 'au34-ext', occurrence: 0,
            branch: 'bugfix/au34-ext', base: 'develop', after: 'hold', status: 'running',
            tasks: [
                {
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                    rounds: 0, turns: 1, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                    failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
                {
                    id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'pending', sessionId: null, startCommit: null, endCommit: null,
                    rounds: 0, turns: 0, attempt: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                    failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
            ],
        };
        const addedTask = {
            id: 'extra', profile: 'anthropic-opus-5.5', status: 'pending' as const, sessionId: null, startCommit: null, endCommit: null,
            rounds: 0, turns: 0, attempt: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
        };

        assert.throws(
            () => extendRun(run, removedText, [addedTask], [null], { running: original, changed: removedAuditPlusNew }),
            /task audit was removed/i,
            'direct extendRun must reject a revision removing an existing required task (AU-34)',
        );
        assert.equal(run.digest, originalDigest, 'rejected extendRun must NOT alter run.digest (AU-34)');
        assert.deepEqual(run.tasks.map((t) => t.id), ['build', 'audit'], 'rejected extendRun must NOT mutate run.tasks (AU-34)');

        // Even WITHOUT options.running, direct extendRun MUST STILL reject removing an existing task!
        assert.throws(
            () => extendRun(run, removedText, [addedTask], [null], { changed: removedAuditPlusNew }),
            /task audit was removed/i,
            'direct extendRun without options.running must still reject removing an existing task (AU-34)',
        );
        assert.equal(run.digest, originalDigest);
    });

    it('rejects illegal XML 1.0 characters such as U+0001 inside CDATA sections and comments (AU-13)', () => {
        const cdataIllegal = '<testsuite tests="1" failures="0"><testcase classname="t" name="case-1"><system-out><![CDATA[ok\u0001bad]]></system-out></testcase></testsuite>';
        const commentIllegal = '<testsuite tests="1" failures="0"><!-- illegal \u0001 control --><testcase classname="t" name="case-1"/></testsuite>';
        const failXml = '<testsuite tests="1" failures="1"><testcase classname="t" name="case-1"><failure type="AssertionError">AssertionError: Expected 1, got 2</failure></testcase></testsuite>';

        assert.equal(parseJUnitReport(cdataIllegal).valid, false, 'U+0001 inside CDATA must invalidate JUnit XML (AU-13)');
        assert.equal(parseJUnitReport(commentIllegal).valid, false, 'U+0001 inside XML comment must invalidate JUnit XML (AU-13)');

        const spec = { specDigest: 's', subject: 'requirement' as const, id: 'R-1', oracleDigest: 'o', fixturesDigest: 'f' };
        const resCdata = evaluateProofWitness(spec, { exitCode: 1, reportXml: failXml, oracleDigest: 'o' }, { exitCode: 0, reportXml: cdataIllegal, oracleDigest: 'o' }, { adapterConfigured: true });
        const resComment = evaluateProofWitness(spec, { exitCode: 1, reportXml: failXml, oracleDigest: 'o' }, { exitCode: 0, reportXml: commentIllegal, oracleDigest: 'o' }, { adapterConfigured: true });

        assert.equal(resCdata.credited, false, 'CDATA containing U+0001 must earn zero proof credit (AU-13)');
        assert.equal(resComment.credited, false, 'comment containing U+0001 must earn zero proof credit (AU-13)');
    });

    it('rejects generic proxy errors, target-passed/neighbor-failed baselines, and failing neighbors in production proofChecks (AU-12)', async () => {
        const makeTwoRevisionRepo = (baselineCaseBody: string) => {
            const root = initMinimalRepo('lad-a3-au12-repo-');

            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                gate: ['true'],
                defaultProfile: 'anthropic-opus-5.5',
                requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'node test/{ids}.mjs', runOne: 'node test/{test}.mjs', report: 'report.xml' },
            }));
            writeFileSync(join(root, 'feature.txt'), 'before\n');
            writeFileSync(join(root, '.gitignore'), 'report.xml\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':wrench: Base revision');
            const start = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au12', 'develop');
            writeFileSync(join(root, 'feature.txt'), 'after\n');
            mkdirSync(join(root, 'test'), { recursive: true });
            writeFileSync(join(root, 'test', 'R-1.mjs'), [
                '// [R-1]',
                "import { readFileSync, writeFileSync } from 'node:fs';",
                "const after = readFileSync('feature.txt', 'utf8').trim() === 'after';",
                'if (after) {',
                "  writeFileSync('report.xml', '<testsuite tests=\"2\" failures=\"0\"><testcase classname=\"req\" name=\"[R-1] rejects invalid input\"/><testcase classname=\"req\" name=\"accepts valid neighbor\"/></testsuite>');",
                '  process.exit(0);',
                '}',
                baselineCaseBody,
            ].join('\n'));
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':bug: Apply candidate fix');

            return { root, start };
        };

        const runProofOn = (root: string, start: string) => {
            const list: PunchList = {
                schemaVersion: 1, id: 'au12', kind: 'bugfix', after: 'hold', title: 'AU-12', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                requirements: [{ id: 'R-1', severity: 'critical', status: 'covered' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Done.', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'], covers: ['R-1'], proveFirst: true }],
            };
            const doneResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };

            return proofChecks({
                git: new Git(root),
                root,
                config: loadRepositoryConfig(root),
                punchList: list,
                task: list.tasks[0]!,
                run: {
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1', startCommit: start, endCommit: null,
                    rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                    failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
                result: doneResult,
                log: () => undefined,
            }, start);
        };

        // 1. Generic proxy error containing the word "expected" -> MUST earn zero credit!
        const proxyRepo = makeTwoRevisionRepo([
            "writeFileSync('report.xml', '<testsuite tests=\"2\" failures=\"1\"><testcase classname=\"req\" name=\"[R-1] rejects invalid input\"><failure type=\"Error\">ProxyError: expected a JSON response</failure></testcase><testcase classname=\"req\" name=\"accepts valid neighbor\"/></testsuite>');",
            'process.exit(1);',
        ].join('\n'));
        const proxyRes = await runProofOn(proxyRepo.root, proxyRepo.start);

        assert.ok(proxyRes.failures.length > 0, 'generic ProxyError containing "expected" must earn zero credit in production proofChecks (AU-12)');
        assert.notEqual(proxyRes.proofs[0]?.onStartCommit, 'failed');

        // 2. Target PASSED on baseline while ONLY the neighbor failed -> MUST earn zero credit!
        const neighborOnlyRepo = makeTwoRevisionRepo([
            "writeFileSync('report.xml', '<testsuite tests=\"2\" failures=\"1\"><testcase classname=\"req\" name=\"[R-1] rejects invalid input\"/><testcase classname=\"req\" name=\"accepts valid neighbor\"><failure type=\"AssertionError\">AssertionError: Expected true, got false</failure></testcase></testsuite>');",
            'process.exit(1);',
        ].join('\n'));
        const neighborOnlyRes = await runProofOn(neighborOnlyRepo.root, neighborOnlyRepo.start);

        assert.ok(neighborOnlyRes.failures.length > 0, 'baseline where target passed and only neighbor failed must earn zero credit (AU-12)');
        assert.equal(neighborOnlyRes.proofs[0]?.onStartCommit, 'passed');

        // 3. BOTH target AND neighbor failed on baseline -> MUST earn zero credit!
        const bothFailedRepo = makeTwoRevisionRepo([
            "writeFileSync('report.xml', '<testsuite tests=\"2\" failures=\"2\"><testcase classname=\"req\" name=\"[R-1] rejects invalid input\"><failure type=\"AssertionError\">AssertionError: Expected after, got before</failure></testcase><testcase classname=\"req\" name=\"accepts valid neighbor\"><failure type=\"AssertionError\">AssertionError: neighbor broken</failure></testcase></testsuite>');",
            'process.exit(1);',
        ].join('\n'));
        const bothFailedRes = await runProofOn(bothFailedRepo.root, bothFailedRepo.start);

        assert.ok(bothFailedRes.failures.length > 0, 'baseline where neighbor control also failed must earn zero credit (AU-12)');
        assert.notEqual(bothFailedRes.proofs[0]?.onStartCommit, 'failed');

        // 4. Positive control: target fails on AssertionError AND neighbor passes on baseline -> CREDITED!
        const cleanRepo = makeTwoRevisionRepo([
            "writeFileSync('report.xml', '<testsuite tests=\"2\" failures=\"1\"><testcase classname=\"req\" name=\"[R-1] rejects invalid input\"><failure type=\"AssertionError\">AssertionError: Expected after, got before</failure></testcase><testcase classname=\"req\" name=\"accepts valid neighbor\"/></testsuite>');",
            'process.exit(1);',
        ].join('\n'));
        const cleanRes = await runProofOn(cleanRepo.root, cleanRepo.start);

        assert.deepEqual(cleanRes.failures, [], 'genuine target assertion failure with passing neighbor control must be credited (AU-12)');
        assert.equal(cleanRes.proofs[0]?.onStartCommit, 'failed');
    });

    it('aborts baseline proof dispatch immediately on unconfirmed cleanup without running later checks or switching branch back (AU-62)', async () => {
        const root = initMinimalRepo('lad-a3-au62-repo-');

        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
            gate: ['true'],
            defaultProfile: 'anthropic-opus-5.5',
            requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'node test/{ids}.mjs', runOne: 'node test/{test}.mjs', report: 'report.xml' },
        }));
        writeFileSync(join(root, 'feature.txt'), 'before\n');
        writeFileSync(join(root, '.gitignore'), 'report.xml\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':wrench: Base revision');
        const start = git(root, 'rev-parse', 'develop');

        git(root, 'switch', '--quiet', '--create', 'bugfix/au62', 'develop');
        writeFileSync(join(root, 'feature.txt'), 'after\n');
        mkdirSync(join(root, 'test'), { recursive: true });
        writeFileSync(join(root, 'test', 'R-1.mjs'), '// [R-1]\n');
        writeFileSync(join(root, 'test', 'R-2.mjs'), '// [R-2]\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':bug: Add tests for R-1 and R-2');

        const list: PunchList = {
            schemaVersion: 1, id: 'au62', kind: 'bugfix', after: 'hold', title: 'AU-62', goal: 'Goal.',
            authority: [{ path: 'ladstack.json', governs: 'config' }],
            requirements: [
                { id: 'R-1', severity: 'critical', status: 'covered' },
                { id: 'R-2', severity: 'critical', status: 'covered' },
            ],
            tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Done.', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'], covers: ['R-1', 'R-2'], proveFirst: true }],
        };
        const doneResult: TaskResult = {
            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const executed: { command: string; phase: 'candidate' | 'baseline' }[] = [];
        const realGit = new Git(root);
        let callNum = 0;

        const outcome = await proofChecks({
            git: realGit,
            root,
            config: loadRepositoryConfig(root),
            punchList: list,
            task: list.tasks[0]!,
            run: {
                id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1', startCommit: start, endCommit: null,
                rounds: 0, turns: 1, attempt: 1, result: doneResult, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            },
            result: doneResult,
            log: () => undefined,
            runCommand: async (command) => {
                callNum += 1;
                const phase = callNum <= 2 ? 'candidate' : 'baseline';

                executed.push({ command, phase });

                if (phase === 'candidate') {
                    const reqId = command.includes('R-1') ? 'R-1' : 'R-2';

                    writeFileSync(join(root, 'report.xml'), `<testsuite tests="1" failures="0"><testcase classname="req" name="[${reqId}] ok"/></testsuite>`);

                    return { exitCode: 0, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: `c-${callNum}`, cleanupConfirmed: true };
                }

                // Baseline R-1 fails with unconfirmed descendant cleanup -> R-2 MUST NEVER execute!
                if (command.includes('R-1')) {
                    writeFileSync(join(root, 'report.xml'), '<testsuite tests="1" failures="1"><testcase classname="req" name="[R-1] ok"><failure type="AssertionError">AssertionError: Expected after, got before</failure></testcase></testsuite>');

                    return { exitCode: 1, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'b-1', cleanupConfirmed: false };
                }

                writeFileSync(join(root, 'report.xml'), '<testsuite tests="1" failures="1"><testcase classname="req" name="[R-2] ok"><failure type="AssertionError">AssertionError: Expected after, got before</failure></testcase></testsuite>');

                return { exitCode: 1, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'b-2', cleanupConfirmed: true };
            },
        }, start);

        const baselineCommands = executed.filter((e) => e.phase === 'baseline').map((e) => e.command);

        assert.equal(baselineCommands.length, 1, 'second baseline requirement command must NEVER run after unconfirmed cleanup (AU-62)');
        assert.ok(outcome.unavailableHold !== undefined, 'unconfirmed baseline cleanup must return unavailableHold (AU-62)');
        assert.equal(outcome.proofs.length, 0, 'no proof credit may be recorded after unconfirmed cleanup (AU-62)');
        assert.equal(realGit.currentBranch(), 'bugfix/au62', 'isolated baseline must leave source checkout untouched on bugfix/au62 (PL-1 R-3 / AU-62)');
    });

    it('preserves both distinct linked-worktree archives that share the same legacy timestamp runId (AU-37)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au37-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au37-repo-');
            const wt1 = join(mkdtempSync(join(tmpdir(), 'lad-a3-au37-wt1-')), 'wt1');
            const wt2 = join(mkdtempSync(join(tmpdir(), 'lad-a3-au37-wt2-')), 'wt2');

            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/wt1', wt1, 'develop');
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/wt2', wt2, 'develop');

            const collidingRunId = '20261118-120000';
            const dir1 = join(checkoutStateDirectory(wt1), collidingRunId);
            const dir2 = join(checkoutStateDirectory(wt2), collidingRunId);

            mkdirSync(dir1, { recursive: true });
            mkdirSync(dir2, { recursive: true });
            const baseResult: TaskResult = {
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
                        rounds: 0, turns: 1, attempt: 1, result: { ...baseResult, notes: ['Archive 1 distinct note.'] }, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            }));
            writeFileSync(join(dir2, 'state.json'), JSON.stringify({
                runId: collidingRunId, repository: wt2, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null,
                punchLists: [{
                    file: '/w2.json', digest: 'd2', id: 'list-b', branch: 'feature/wt2', base: 'develop', after: 'merge', status: 'merged',
                    tasks: [{
                        id: 'task-1', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2', startCommit: 'a', endCommit: 'c',
                        rounds: 0, turns: 1, attempt: 1, result: { ...baseResult, notes: ['Archive 2 distinct note.'] }, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            }));

            const states = runStates(root).filter((s) => s.state.runId === collidingRunId);

            assert.equal(states.length, 2, 'runStates must preserve BOTH physical linked archives sharing a legacy timestamp runId (AU-37)');

            const rows = readLedger(root).filter((row) => row.runId === collidingRunId);
            const texts = rows.map((row) => row.text).sort();

            assert.deepEqual(texts, ['Archive 1 distinct note.', 'Archive 2 distinct note.'], 'readLedger must surface notes from BOTH colliding archives (AU-37)');
            assert.notEqual(rows[0]!.key, rows[1]!.key, 'colliding archive notes must have distinct canonical keys (AU-37)');
            assert.equal(rows.every((row) => row.ambiguousLegacy === true), true, 'colliding archives must be visibly marked ambiguousLegacy (AU-37)');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('resolves historic flat compatibility aliases only when identifying one unique subject across attempts (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a3-au38-xdg-'));

        try {
            const root = initMinimalRepo('lad-a3-au38-repo-');
            const list: PunchList = {
                schemaVersion: 1, id: 'retry-occ1', kind: 'bugfix', after: 'hold', title: 'Retry occ1', goal: 'Goal.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', allowed: 'read-only', goal: 'Audited.', steps: ['Audit.'], outcomes: ['Audited.'] }],
            };
            const listFile = join(root, 'retry-occ1.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const f1: ReviewFinding = {
                id: 'F-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
                title: 'Attempt 1 F-1', location: 'src/a.ts:10', fixed: false,
            };
            const f2: ReviewFinding = {
                id: 'F-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
                title: 'Attempt 2 F-1', location: 'src/a.ts:20', fixed: false,
            };
            const baseResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const runId = store.runId;

            store.save({
                runId, repository: root, createdAt: '2026-11-26T01:00:00.000Z', status: 'done', reason: null,
                punchLists: [
                    {
                        file: '/earlier.json', digest: 'd0', id: 'earlier', occurrence: 0, branch: 'bugfix/earlier', base: 'develop', after: 'merge', status: 'merged',
                        tasks: [],
                    },
                    {
                        file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'retry-occ1', occurrence: 1, branch: 'bugfix/retry-occ1', base: 'develop', after: 'hold', status: 'merged',
                        tasks: [{
                            id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'a',
                            rounds: 1, turns: 2, attempt: 2,
                            recordedFindings: [{ attempt: 1, turn: 1, finding: f1 }, { attempt: 2, turn: 2, finding: f2 }],
                            result: { ...baseResult, findings: [f2] }, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        }],
                    },
                ],
            });

            // Apply ONE historic flat dismissal targeting the legacy unqualified flat key `<runId>/retry-occ1/audit/F-1`.
            recordDecision(root, {
                at: '2026-11-26T02:00:00.000Z',
                kind: 'dismissed',
                reason: 'historic flat dismissal',
                keys: [`${runId}/retry-occ1/audit/F-1`],
            });

            const rows = readLedger(root).filter((row) => row.source === 'finding' && row.id === 'F-1');

            assert.equal(rows.length, 2, 'both attempts of F-1 on occurrence 1 must appear');
            assert.equal(
                rows.every((row) => row.status === 'judge'),
                true,
                'one ambiguous historic flat dismissal must NEVER dismiss both attempt 1 and attempt 2 (AU-38)',
            );
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('preserves chronological ledger decision order and cross-XDG visibility after switching XDG_STATE_HOME (AU-63)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdgA = mkdtempSync(join(tmpdir(), 'lad-a3-au63-a-'));
        const xdgB = mkdtempSync(join(tmpdir(), 'lad-a3-au63-b-'));

        try {
            const root = initMinimalRepo('lad-a3-au63-repo-');

            process.env['XDG_STATE_HOME'] = xdgA;

            const store = RunStore.reserve(root);
            const baseResult: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: ['Cross-XDG decision ordering note.'], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };

            store.save({
                runId: store.runId, repository: root, createdAt: '2026-11-26T00:30:00.000Z', status: 'done', reason: null,
                punchLists: [{
                    file: '/au63.json', digest: 'd63', id: 'au63-list', occurrence: 0, branch: 'chore/au63', base: 'develop', after: 'merge', status: 'merged',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                        rounds: 0, turns: 1, attempt: 1, result: baseResult, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            });

            const [initial] = readLedger(root);

            assert.ok(initial !== undefined);
            assert.equal(initial.status, 'offered');

            // 1. Dismiss in XDG A at 01:00.
            recordDecision(root, { at: '2026-11-26T01:00:00.000Z', kind: 'dismissed', reason: 'dismissed in A', keys: [initial.key] });
            assert.equal(readLedger(root)[0]?.status, 'dismissed');

            // 2. Switch to XDG B and restore at 02:00.
            process.env['XDG_STATE_HOME'] = xdgB;
            recordDecision(root, { at: '2026-11-26T02:00:00.000Z', kind: 'restored', keys: [initial.key] });

            const inB = readLedger(root).find((entry) => entry.key === initial.key);

            assert.equal(inB?.status, 'offered', 'XDG B must display restored status=offered immediately (AU-63)');
            assert.deepEqual(inB?.history.map((d) => d.kind), ['dismissed', 'restored'], 'XDG B must preserve chronological [dismissed, restored] order (AU-63)');

            // 3. Switch back to XDG A -> must ALSO display restored status=offered with both decisions in order!
            process.env['XDG_STATE_HOME'] = xdgA;
            const inA = readLedger(root).find((entry) => entry.key === initial.key);

            assert.equal(inA?.status, 'offered', 'XDG A must observe the later restore recorded in XDG B (AU-63)');
            assert.deepEqual(inA?.history.map((d) => d.kind), ['dismissed', 'restored'], 'XDG A must preserve chronological [dismissed, restored] order (AU-63)');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });
});
