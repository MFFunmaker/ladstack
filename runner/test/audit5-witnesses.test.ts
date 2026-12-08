import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateProofWitness, findingReviewProblems, isPathPattern, parseJUnitReport, proofChecks, verifyTask } from '../src/checks.ts';
import { planRun, runCommand } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { extendRun, savePunchListCopy } from '../src/extend.ts';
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
import { checkoutStateDirectory, repositoryStateDirectory, RunStore } from '../src/state.ts';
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

function validReadOnlyList(id: string): PunchList {
    return {
        schemaVersion: 1,
        id,
        kind: 'chore',
        after: 'hold',
        title: `List ${id}`,
        goal: 'Review notes.',
        authority: [{ path: 'ladstack.json', governs: 'config' }],
        tasks: [{
            id: 'read',
            title: 'Review notes',
            mode: 'NOTES_REVIEW',
            goal: 'Each note has a verdict.',
            allowed: 'read-only',
            steps: ['Review.'],
            outcomes: ['Done.'],
        }],
    };
}

describe('Closing Audit 5 independent witnesses', () => {
    it('blocks competing plans fail-closed when the active pointer names a running owner whose state volume is temporarily offline (AU-54)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdgA = mkdtempSync(join(tmpdir(), 'lad-a5-au54-a-'));
        const xdgB = mkdtempSync(join(tmpdir(), 'lad-a5-au54-b-'));

        process.env['XDG_STATE_HOME'] = xdgA;

        try {
            const root = initMinimalRepo('lad-a5-au54-repo-');
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a5-au54-list-')), 'valid.json');

            writeFileSync(listFile, JSON.stringify(validReadOnlyList('review')));

            const first = RunStore.reserve(root, new Date('2025-01-01T00:00:00.000Z'));
            const firstState: RunState = {
                runId: first.runId, repository: root, createdAt: '2025-01-01T00:00:00.000Z',
                status: 'running', reason: null, revision: 1, punchLists: [],
            };

            chmodSync(first.baseDirectory, 0o555);
            try {
                assert.throws(() => first.save(firstState), /EACCES/i);
            } finally {
                chmodSync(first.baseDirectory, 0o755);
            }

            // Leased start in XDG A recovers the pending activation and registers active-run.json.
            const startExit = await runCommand('run', ['--repo', root, listFile]);

            assert.equal(startExit, 1, 'leased start must refuse competing plan while first run is running');

            // Switch to XDG B, then take XDG A completely offline!
            process.env['XDG_STATE_HOME'] = xdgB;
            const offlinePath = `${xdgA}-offline`;

            renameSync(xdgA, offlinePath);
            try {
                const unfinishedOffline = RunStore.unfinished(root);
                const planOffline = planRun(root, [listFile]);

                assert.equal(unfinishedOffline.length, 1, 'offline active pointer must still report 1 unfinished run');
                assert.equal(unfinishedOffline[0]?.state.runId, first.runId);
                assert.equal(planOffline.punchLists.length, 0, 'offline active pointer must block competing plan admission');
                assert.ok(planOffline.problems.length > 0, 'planRun must report blocking problem when active pointer volume is offline');
            } finally {
                renameSync(offlinePath, xdgA);
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('preserves cross-XDG discovery of a legacy held worktree run even when .git/lad was temporarily unwritable during initial discovery (AU-26)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdgA = mkdtempSync(join(tmpdir(), 'lad-a5-au26-a-'));
        const xdgB = mkdtempSync(join(tmpdir(), 'lad-a5-au26-b-'));

        process.env['XDG_STATE_HOME'] = xdgA;

        try {
            const root = initMinimalRepo('lad-a5-au26-repo-');
            const wt = join(mkdtempSync(join(tmpdir(), 'lad-a5-au26-wt-')), 'wt');

            git(root, 'worktree', 'add', '--detach', '--quiet', wt);
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a5-au26-list-')), 'valid.json');

            writeFileSync(listFile, JSON.stringify(validReadOnlyList('review')));

            const legacyBase = checkoutStateDirectory(wt);
            const legacyId = '20251001-020304';

            mkdirSync(join(legacyBase, legacyId), { recursive: true });
            writeFileSync(join(legacyBase, legacyId, 'state.json'), JSON.stringify({
                runId: legacyId, repository: wt, createdAt: '2025-10-01T02:03:04.000Z',
                status: 'held', reason: null, punchLists: [],
            }));
            writeFileSync(join(legacyBase, 'current'), legacyId);

            // Make `<git-common-dir>/lad` temporarily unwritable during discovery in XDG A!
            const ladAdmin = join(root, '.git', 'lad');

            mkdirSync(ladAdmin, { recursive: true });
            chmodSync(ladAdmin, 0o555);
            try {
                const seenA = planRun(root, [listFile]);

                assert.equal(seenA.punchLists.length, 0);
                assert.equal(RunStore.unfinished(root).length, 1);
            } finally {
                chmodSync(ladAdmin, 0o755);
            }

            // Switch to XDG B after permissions are restored: legacy held run from XDG A must STILL block!
            process.env['XDG_STATE_HOME'] = xdgB;
            const seenB = planRun(root, [listFile]);

            assert.equal(RunStore.unfinished(root).length, 1, 'XDG B must still see legacy held run discovered while .git/lad was unwritable');
            assert.equal(seenB.punchLists.length, 0, 'XDG B must refuse competing plan');
            assert.ok(seenB.problems.some((p) => p.includes(legacyId)));
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('publishes a legitimate Git-tracked vendor file update cleanly when root is checked out on develop (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a5-au11-xdg-'));

        try {
            const root = initMinimalRepo('lad-a5-au11-repo-');

            mkdirSync(join(root, 'vendor'), { recursive: true });
            writeFileSync(join(root, 'vendor', 'lib.js'), 'export const version = 1;\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add tracked vendor library');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/vendor-update', 'develop');
            writeFileSync(join(root, 'vendor', 'lib.js'), 'export const version = 2;\n');
            git(root, 'add', 'vendor/lib.js');
            git(root, 'commit', '--quiet', '-m', ':bug: Update tracked vendor library');
            const H = git(root, 'rev-parse', 'chore/vendor-update');

            // Return canonical root cleanly to develop (where vendor/lib.js is still version 1!).
            git(root, 'switch', '--quiet', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'vendor-update', kind: 'chore', after: 'hold', title: 'Update vendor', goal: 'Update tracked vendor.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', goal: 'Done.', allowed: 'code', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a5-au11-list-')), 'vendor-update.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const doneRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'vendor-update', occurrence: 0,
                    branch: 'chore/vendor-update', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneRes, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            const lease = requireRepositoryLease(root);
            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };
            let gateCalls = 0;

            try {
                const loaded = store.load();
                const outcome = await publish(lease, ctx, {
                    state: loaded, run: loaded.punchLists[0]!, occurrence: 0, punchList: list,
                    by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [],
                }, {
                    runGateCommand: async () => {
                        gateCalls += 1;

                        return { exitCode: 0, output: 'ok', cleanupConfirmed: true };
                    },
                });

                assert.equal(outcome.outcome, 'published', `tracked vendor update from develop must publish, got: ${outcome.message}`);
                assert.equal(gateCalls, 1);
                assert.notEqual(git(root, 'rev-parse', 'develop'), B);
            } finally {
                lease.release();
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('reclaims dead-PID LAD worktree index locks stranded by a pre-commit SIGKILL so retry succeeds cleanly (AU-19)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a5-au19-xdg-'));

        process.env['XDG_STATE_HOME'] = xdg;

        try {
            const root = initMinimalRepo('lad-a5-au19-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'chore/crash-locks', 'develop');
            writeFileSync(join(root, 'added.txt'), 'work\n');
            git(root, 'add', 'added.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add work');
            const H = git(root, 'rev-parse', 'chore/crash-locks');

            git(root, 'switch', '--quiet', 'develop');

            const foreignWt = join(mkdtempSync(join(tmpdir(), 'lad-a5-au19-fwt-')), 'fwt');

            git(root, 'worktree', 'add', '--quiet', '--detach', foreignWt, H);
            const foreignAdmin = git(foreignWt, 'rev-parse', '--absolute-git-dir');

            const list: PunchList = {
                schemaVersion: 1, id: 'crash-locks', kind: 'chore', after: 'hold', title: 'Crash locks', goal: 'Ship work.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', goal: 'Done.', allowed: 'code', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a5-au19-list-')), 'crash-locks.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const doneRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'crash-locks', occurrence: 0,
                    branch: 'chore/crash-locks', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneRes, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);

            // Spawn a real child process that SIGKILLs itself at beforeCommit while holding main + foreign index.lock!
            const childScript = join(mkdtempSync(join(tmpdir(), 'lad-a5-au19-child-')), 'kill-before-commit.mjs');
            const srcBase = new URL('../src/', import.meta.url).href;

            writeFileSync(childScript, [
                `import { readFileSync } from 'node:fs';`,
                `import { loadRepositoryConfig } from ${JSON.stringify(`${srcBase}config.ts`)};`,
                `import { Git } from ${JSON.stringify(`${srcBase}git.ts`)};`,
                `import { requireRepositoryLease } from ${JSON.stringify(`${srcBase}ownership.ts`)};`,
                `import { publish } from ${JSON.stringify(`${srcBase}publisher.ts`)};`,
                `import { RunStore } from ${JSON.stringify(`${srcBase}state.ts`)};`,
                `const root = ${JSON.stringify(root)};`,
                `const list = JSON.parse(readFileSync(${JSON.stringify(listFile)}, 'utf8'));`,
                `const store = RunStore.latest(root);`,
                `const state = store.load();`,
                `const lease = requireRepositoryLease(root);`,
                `const ctx = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };`,
                `await publish(lease, ctx, { state, run: state.punchLists[0], occurrence: 0, punchList: list, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] }, {`,
                `  runGateCommand: async () => ({ exitCode: 0, output: 'ok', cleanupConfirmed: true }),`,
                `  beforeCommit: () => { process.kill(process.pid, 'SIGKILL'); },`,
                `});`,
            ].join('\n'));

            const killed = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', childScript], {
                env: { ...process.env, XDG_STATE_HOME: xdg },
                encoding: 'utf8',
            });

            assert.equal(killed.signal, 'SIGKILL', `child must die on SIGKILL, stderr: ${killed.stderr}`);
            assert.equal(existsSync(join(root, '.git', 'index.lock')), true, 'SIGKILL at beforeCommit leaves main index.lock');
            assert.equal(existsSync(join(foreignAdmin, 'index.lock')), true, 'SIGKILL at beforeCommit leaves foreign index.lock');

            // Fresh reconcile + publish retry MUST reclaim dead-PID LAD index locks, reattach root, and publish cleanly!
            const lease = requireRepositoryLease(root);
            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };

            try {
                const rec = await reconcile(lease, ctx, store.load());

                assert.equal(rec.recoveryHold, null);
                assert.equal(existsSync(join(root, '.git', 'index.lock')), false, 'reconcile must reclaim dead-PID main index.lock');
                assert.equal(existsSync(join(foreignAdmin, 'index.lock')), false, 'reconcile must reclaim dead-PID foreign index.lock');
                assert.equal(git(root, 'branch', '--show-current'), 'develop', 'root must reattach cleanly to develop');

                const loadedRetry = store.load();
                const retry = await publish(lease, ctx, {
                    state: loadedRetry, run: loadedRetry.punchLists[0]!, occurrence: 0, punchList: list,
                    by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [],
                }, {
                    runGateCommand: async () => ({ exitCode: 0, output: 'ok', cleanupConfirmed: true }),
                });

                assert.equal(retry.outcome, 'published', `retry after SIGKILL must publish cleanly, got: ${retry.message}`);
                assert.notEqual(git(root, 'rev-parse', 'develop'), B);
                assert.equal(git(foreignWt, 'status', '--porcelain'), '');
            } finally {
                lease.release();
                git(root, 'worktree', 'remove', '--force', foreignWt);
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('exits 0 and finishes the queue on lad resume --merge across afterStateSave, beforeEvent, and beforeDeleteTopic crash barriers', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        try {
            const doneRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };

            for (const barrier of ['afterStateSave', 'beforeEvent', 'beforeDeleteTopic'] as const) {
                process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), `lad-a5-cli-${barrier}-xdg-`));
                const root = initMinimalRepo(`lad-a5-cli-${barrier}-repo-`);
                const B = git(root, 'rev-parse', 'develop');

                git(root, 'switch', '--quiet', '--create', 'chore/post-save-cli', 'develop');
                writeFileSync(join(root, 'done.txt'), `${barrier}\n`);
                git(root, 'add', 'done.txt');
                git(root, 'commit', '--quiet', '-m', ':sparkles: Add post-save work');
                const H = git(root, 'rev-parse', 'chore/post-save-cli');

                git(root, 'switch', '--quiet', 'develop');

                const list: PunchList = {
                    schemaVersion: 1, id: 'post-save-cli', kind: 'chore', after: 'hold', title: 'Post save', goal: 'Ship.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    tasks: [{ id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', goal: 'Done.', allowed: 'code', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
                };
                const listFile = join(mkdtempSync(join(tmpdir(), `lad-a5-cli-${barrier}-list-`)), 'post-save-cli.json');
                const listText = JSON.stringify(list);

                writeFileSync(listFile, listText);

                const store = RunStore.reserve(root);
                const state: RunState = {
                    runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                    punchLists: [{
                        file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'post-save-cli', occurrence: 0,
                        branch: 'chore/post-save-cli', base: 'develop', after: 'hold', status: 'held',
                        tasks: [{
                            id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                            rounds: 0, turns: 1, attempt: 1, result: doneRes, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        }],
                    }],
                };

                store.save(state);

                const lease = requireRepositoryLease(root);
                const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };

                try {
                    const loaded = store.load();

                    await assert.rejects(
                        () => publish(lease, ctx, {
                            state: loaded, run: loaded.punchLists[0]!, occurrence: 0, punchList: list,
                            by: 'operator', deleteTopic: true, skipRest: false, unresolvedCritical: [],
                        }, {
                            runGateCommand: async () => ({ exitCode: 0, output: 'ok', cleanupConfirmed: true }),
                            [barrier]: () => {
                                throw new Error(`SIMULATED_${barrier}`);
                            },
                        }),
                        new RegExp(`SIMULATED_${barrier}`),
                    );
                } finally {
                    lease.release();
                }

                const exit = await runCommand('resume', ['--repo', root, '--merge', '--delete-branch']);

                assert.equal(exit, 0, `${barrier}: lad resume --merge must exit 0 after completing post-save recovery`);
                const saved = store.load();

                assert.equal(saved.status, 'done', `${barrier}: queue must finish done instead of staying held`);
                assert.equal(saved.punchLists[0]?.status, 'merged');
                assert.equal(store.events().filter((e) => e['type'] === 'punchList.merged').length, 1);
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('rejects contradictory fixed/disputed aliases for the same Critical attempt regardless of review order (AU-8)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a5-au8-xdg-'));

        try {
            const root = initMinimalRepo('lad-a5-au8-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au8-alias', 'develop');
            writeFileSync(join(root, 'work.txt'), 'patched\n');
            git(root, 'add', 'work.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Patch work');
            const H = git(root, 'rev-parse', 'bugfix/au8-alias');

            git(root, 'switch', '--quiet', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'au8-alias', kind: 'bugfix', after: 'hold', title: 'AU-8 alias conflict', goal: 'Fix.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Build.', allowed: 'code', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Done.'] },
                    { id: 'fix', title: 'Fix', mode: 'REMEDIATION', goal: 'Fix.', allowed: 'code', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a5-au8-list-')), 'au8-alias.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const crit: ReviewFinding = {
                id: 'F-1', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'uncommon',
                title: 'Critical defect', location: 'work.txt:1', conditions: 'Uncommon path.', fixed: false,
            };
            const mkRes = (overrides: Partial<TaskResult> = {}): TaskResult => ({
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null, ...overrides,
            });
            const store = RunStore.reserve(root);
            const canonicalRef = `${store.runId}/0/audit#1:finding:F-1`;
            const fixedFirst = [
                { finding: 'audit#1:F-1', status: 'fixed' as const, evidence: 'Claimed fixed.' },
                { finding: canonicalRef, status: 'disputed' as const, evidence: 'Actually disputed.' },
            ];
            const disputedFirst = [...fixedFirst].reverse();

            // Review validator MUST reject duplicate aliases for the same attempt in BOTH orders!
            assert.ok(findingReviewProblems(['F-1'], fixedFirst, [{ ...crit, fixed: true }]).length > 0, 'fixed-first duplicate aliases must fail validation');
            assert.ok(findingReviewProblems(['F-1'], disputedFirst, [{ ...crit, fixed: true }]).length > 0, 'disputed-first duplicate aliases must fail validation');

            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: 'au8-alias', occurrence: 0,
                    branch: 'bugfix/au8-alias', base: 'develop', after: 'hold', status: 'held',
                    tasks: [
                        {
                            id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                            rounds: 0, turns: 1, attempt: 1, result: mkRes(), questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's2', startCommit: B, endCommit: B,
                            rounds: 0, turns: 1, attempt: 1, recordedFindings: [{ attempt: 1, turn: 1, finding: crit }],
                            result: mkRes({ findings: [crit] }), questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'fix', profile: 'google-gemini-4-neon', status: 'done', sessionId: 's3', startCommit: B, endCommit: H,
                            rounds: 0, turns: 1, attempt: 1,
                            proofs: [{ subject: 'finding', id: 'audit#1:F-1', onStartCommit: 'failed' }],
                            result: mkRes({ findings: [{ ...crit, fixed: true }], findingReview: fixedFirst }),
                            questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            };

            // Settlement MUST keep the Critical open when fixed appears before disputed!
            assert.deepEqual(
                unresolvedCriticalSubjects(state, 0, list, state.punchLists[0]!).map((c) => c.subjectKey),
                [canonicalRef],
                'fixed-first contradictory alias must NOT settle Critical',
            );

            store.save(state);

            const lease = requireRepositoryLease(root);
            const ctx: RunContext = {
                root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease,
                publicationHooks: { runGateCommand: async () => ({ exitCode: 0, output: 'ok', cleanupConfirmed: true }) },
            };

            try {
                const outcome = await mergeHeldBranchDetailed(store.load(), ctx, false);

                assert.equal(outcome.outcome, 'held-decision', 'real publisher must hold for Critical decision on conflicting aliases');
                assert.equal(git(root, 'rev-parse', 'develop'), B, 'develop must stay at B');
            } finally {
                lease.release();
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('enters a durable recovery hold instead of throwing EISDIR when a directory replaces the live punch list during receiptless recovery (AU-9)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-a5-au9-xdg-'));

        try {
            const root = initMinimalRepo('lad-a5-au9-repo-');
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au9-dir', 'develop');
            writeFileSync(join(root, 'work.txt'), 'change\n');
            git(root, 'add', 'work.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Change work');
            const H = git(root, 'rev-parse', 'bugfix/au9-dir');

            git(root, 'switch', '--quiet', 'develop');
            git(root, 'merge', '--no-ff', '--quiet', '-m', ':twisted_rightwards_arrows: External merge', 'bugfix/au9-dir');
            const C = git(root, 'rev-parse', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'au9-dir', kind: 'bugfix', after: 'hold', title: 'AU-9 dir', goal: 'Fix.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Fix.', allowed: 'code', steps: ['Do.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a5-au9-list-')), 'list.json');
            const listText = JSON.stringify(list);
            const digest = createHash('sha256').update(listText).digest('hex');

            writeFileSync(listFile, listText);

            const doneRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const store = RunStore.reserve(root);

            savePunchListCopy(store.directory, 'au9-dir', listText, 0);
            store.save({
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest, id: 'au9-dir', occurrence: 0, branch: 'bugfix/au9-dir', base: 'develop', after: 'hold', status: 'running',
                    publication: {
                        id: 'pub-au9-dir', revision: 1, run: store.runId, occurrence: 0,
                        baseRef: 'refs/heads/develop', topicRef: 'refs/heads/bugfix/au9-dir', B, H, C,
                        controls: { list: digest, authority: 'a', policy: 'p', deployment: 'd', inventory: 'i', registry: 'r', environment: 'e', generation: 1 },
                        gate: null, group: null, authorization: null, skip: [], deleteTopic: false, after: 'hold', checkout: null, phase: 'testing',
                    },
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: doneRes, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            });

            // Replace the live punch list path with a directory!
            rmSync(listFile, { force: true });
            mkdirSync(listFile, { recursive: true });

            const lease = requireRepositoryLease(root);
            const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease };

            try {
                let threw: unknown = null;
                let rec: Awaited<ReturnType<typeof reconcile>> | null = null;

                try {
                    rec = await reconcile(lease, ctx, store.load());
                } catch (error) {
                    threw = error;
                }

                assert.equal(threw, null, `reconcile must NOT throw EISDIR on replaced directory: ${String(threw)}`);
                assert.notEqual(rec?.recoveryHold, null, 'non-file live list must enter durable recovery hold');
                const saved = store.load();

                assert.equal(saved.status, 'held');
                assert.equal(saved.punchLists[0]?.status, 'held');
                assert.equal(saved.punchLists[0]?.publication?.phase, 'recovery');
            } finally {
                lease.release();
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('blocks WH-questions and conditional policy riders while parking leading-frame and descriptive-risk pure dispositions (AU-10)', () => {
        const rare: ReviewFinding = {
            id: 'F-1', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'rare',
            title: 'Rare notice issue', affects: 'notices', trigger: 'rare race', location: 'notice.ts:1', fixed: false,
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
                id: 'first', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1', startCommit: 'a', endCommit: null,
                rounds: 0, turns: 1, attempt: 1,
                recordedFindings: [{ attempt: 1, turn: 1, finding: rare }],
                result: currentResult, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            }],
        };
        const origin = 'run-au10/0/first#1:finding:F-1';
        const route = (question: string): 'parked' | 'blocking' => {
            const split = partitionRareCriticalQuestions(
                [{ question, options: ['Yes', 'No'], recommendation: null, findingRefs: [origin] }],
                run,
                currentResult,
                'first',
                { runId: 'run-au10', occurrence: 0, attempt: 1 },
            );

            return split.parked.length === 1 ? 'parked' : 'blocking';
        };

        assert.equal(route('When would an account expire if we accept F-1?'), 'blocking');
        assert.equal(route('Should we accept F-1 with a thirty-day retention policy?'), 'blocking');
        assert.equal(route('Should we accept F-1 only if we store records for thirty days?'), 'blocking');
        assert.equal(route('Should we accept F-1 provided we also shorten data retention to thirty days?'), 'blocking');
        assert.equal(route('For F-1, should we accept the risk?'), 'parked');
        // Unstructured free-form prose fails closed offline; canonical templates still park deterministically.
        assert.equal(route('Should we accept the risk of F-1 sending duplicate notices?'), 'blocking');
        assert.equal(route('Should we accept the risk of F-1 affecting customer email?'), 'blocking');
        assert.equal(route('Should we accept or fix F-1?'), 'parked');
    });

    it('snapshots the topic branch for read-only audits after isolated resume and preserves isolation across inter-task restarts (AU-61)', async () => {
        const root = initMinimalRepo('lad-au61-');
        const xdg = mkdtempSync(join(tmpdir(), 'lad-au61-xdg-'));
        const prevXdg = process.env['XDG_STATE_HOME'];
        process.env['XDG_STATE_HOME'] = xdg;

        try {
            writeFileSync(join(root, 'target.txt'), 'old\n');
            git(root, 'add', 'target.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add target fixture');
            const baseHead = git(root, 'rev-parse', 'HEAD');

            const mkSteps = (mode: 'BUG_FIX' | 'CLOSING_AUDIT') => Array.from(
                { length: playbookStepCount(mode) },
                (_, idx) => ({ step: idx + 1, status: 'done' as const, evidence: 'done' }),
            );
            const makeResult = (overrides: Partial<TaskResult> = {}): TaskResult => ({
                status: 'done',
                summary: 'Done.',
                questions: [],
                guidanceUsed: [],
                steps: mkSteps('BUG_FIX'),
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
                ...overrides,
            });

            // Case 1: Blocked writable build -> operator switches root to develop -> resume finishes build
            // and runs CLOSING_AUDIT read-only task: auditor MUST inspect topic commit H ("draft-of-new"), NOT base ("old")!
            git(root, 'switch', '--quiet', '--create', 'bugfix/au61-audit', 'develop');
            const list1: PunchList = {
                schemaVersion: 1,
                id: 'au61-audit',
                kind: 'bugfix',
                title: 'AU-61 read-only topic snapshot',
                goal: 'Update target.txt and audit it.',
                after: 'hold',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                requirements: [{ id: 'R-1', summary: 'Update target.txt to draft-of-new.', status: 'covered' }],
                tasks: [
                    {
                        id: 'build',
                        title: 'Build change',
                        mode: 'BUG_FIX',
                        goal: 'Update target.txt.',
                        profile: 'anthropic-opus-5.5',
                        allowed: 'code',
                        inScope: ['target.txt'],
                        proveFirst: false,
                        covers: ['R-1'],
                        steps: ['Update target.txt.'],
                        outcomes: ['target.txt updated.'],
                        checks: ['true'],
                    },
                    {
                        id: 'audit',
                        title: 'Closing audit',
                        mode: 'CLOSING_AUDIT',
                        goal: 'Inspect target.txt.',
                        profile: 'openai-gpt-6.2-astra',
                        allowed: 'read-only',
                        inScope: ['target.txt'],
                        steps: ['Inspect target.txt.'],
                        outcomes: ['Audit recorded.'],
                        checks: ['true'],
                    },
                ],
            };
            const list1Path = join(mkdtempSync(join(tmpdir(), 'lad-au61-l1-')), 'au61-audit.json');
            const list1Text = JSON.stringify(list1, null, 2);
            writeFileSync(list1Path, list1Text);
            const list1Digest = createHash('sha256').update(list1Text).digest('hex');

            const store1 = RunStore.reserve(root);
            savePunchListCopy(store1.directory, list1.id, list1Text, 0);
            store1.save({
                runId: store1.runId,
                repository: root,
                createdAt: new Date().toISOString(),
                status: 'running',
                reason: null,
                revision: 1,
                punchLists: [{
                    file: list1Path,
                    digest: list1Digest,
                    id: list1.id,
                    occurrence: 0,
                    branch: 'bugfix/au61-audit',
                    base: 'develop',
                    after: 'hold',
                    status: 'running',
                    tasks: [
                        {
                            id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null,
                            startCommit: baseHead, endCommit: null, rounds: 0, turns: 0, attempt: 1, result: null,
                            questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                            approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'pending', sessionId: null,
                            startCommit: null, endCommit: null, rounds: 0, turns: 0, attempt: 0, result: null,
                            questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                            approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            });

            let buildTurns = 0;
            let auditSeenHead = '';
            let auditSeenBytes = '';

            const lease1 = requireRepositoryLease(root);
            try {
                const ctx1: RunContext = {
                    root, config: loadRepositoryConfig(root), store: store1, git: new Git(root),
                    print: () => undefined, interrupted: false, lease: lease1,
                    drivers: {
                        claude: {
                            canEnforceReadOnly: true,
                            async turn({ cwd }) {
                                buildTurns += 1;

                                if (buildTurns === 1) {
                                    writeFileSync(join(cwd, 'target.txt'), 'draft-of-new\n');

                                    return { sessionId: 's-build', output: makeResult({ status: 'blocked', summary: 'Draft saved.', steps: [] }), error: null };
                                }

                                git(cwd, 'add', 'target.txt');
                                git(cwd, 'commit', '--quiet', '-m', ':sparkles: Commit draft-of-new');

                                return { sessionId: 's-build', output: makeResult({ steps: mkSteps('BUG_FIX') }), error: null };
                            },
                        },
                        codex: {
                            canEnforceReadOnly: true,
                            async turn({ cwd }) {
                                auditSeenHead = git(cwd, 'rev-parse', 'HEAD');
                                auditSeenBytes = readFileSync(join(cwd, 'target.txt'), 'utf8').trim();

                                return {
                                    sessionId: 's-audit',
                                    output: makeResult({
                                        steps: mkSteps('CLOSING_AUDIT'),
                                        coverage: [{ path: 'target.txt', units: ['target.txt'], checks: 'content', result: 'clean' }],
                                        requirementReview: [{ requirement: 'R-1', verdict: 'met', evidence: 'target.txt has draft-of-new', proves: 'file content', finding: null }],
                                    }),
                                    error: null,
                                };
                            },
                        },
                    },
                };
                const afterBlock = await drive(store1.load(), ctx1);
                assert.equal(afterBlock.status, 'blocked');

                // Operator switches canonical root back to develop while build's locked worktree holds bugfix/au61-audit.
                git(root, 'checkout', '--quiet', 'develop');
                assert.equal(git(root, 'branch', '--show-current'), 'develop');
                // The operator also commits on develop and leaves an untracked file in the canonical checkout.
                // Neither is the audit's work, so neither may fail the read-only audit's checks.
                writeFileSync(join(root, 'operator.txt'), 'operator commit\n');
                git(root, 'add', 'operator.txt');
                git(root, 'commit', '--quiet', '-m', ':memo: Add an operator note on develop');
                writeFileSync(join(root, 'operator-draft.txt'), 'operator draft\n');

                const resumed = store1.load();
                resumed.status = 'running';
                resumed.punchLists[0]!.tasks[0]!.status = 'running';
                store1.save(resumed);

                const afterResume = await drive(store1.load(), ctx1);
                assert.equal(afterResume.status, 'held', `expected held after build+audit, got ${afterResume.status}: ${afterResume.reason}`);
                const topicHead = git(root, 'rev-parse', 'bugfix/au61-audit');
                assert.notEqual(topicHead, baseHead);
                assert.equal(auditSeenHead, topicHead, 'read-only audit workspace must snapshot topic branch H, not base HEAD');
                assert.equal(auditSeenBytes, 'draft-of-new', 'read-only audit must inspect committed draft-of-new bytes, not base old bytes');
                assert.equal(afterResume.punchLists[0]!.tasks[1]!.startCommit, topicHead);
                assert.equal(afterResume.punchLists[0]!.tasks[1]!.endCommit, topicHead);
                assert.equal(git(root, 'branch', '--show-current'), 'develop');
                assert.equal(git(root, 'status', '--porcelain'), '?? operator-draft.txt');
                // Case 2 starts from develop at baseHead.
                rmSync(join(root, 'operator-draft.txt'));
                git(root, 'reset', '--quiet', '--hard', baseHead);
            } finally {
                lease1.release();
            }

            // Case 2: Inter-task restart after isolated-mode task 1 finishes -> task 2 MUST stay in isolated worktree mode
            // and NEVER hijack canonical root off develop!
            git(root, 'switch', '--quiet', '--create', 'bugfix/au61-inter', 'develop');
            const list2: PunchList = {
                schemaVersion: 1,
                id: 'au61-inter',
                kind: 'bugfix',
                title: 'AU-61 inter-task restart',
                goal: 'Two sequential tasks.',
                after: 'hold',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    {
                        id: 'first', title: 'First task', mode: 'BUG_FIX', goal: 'First.', profile: 'anthropic-opus-5.5',
                        allowed: 'code', inScope: ['target.txt'], steps: ['First edit.'], outcomes: ['First done.'], checks: ['true'],
                    },
                    {
                        id: 'second', title: 'Second task', mode: 'BUG_FIX', goal: 'Second.', profile: 'anthropic-opus-5.5',
                        allowed: 'code', inScope: ['target.txt'], steps: ['Second edit.'], outcomes: ['Second done.'], checks: ['true'],
                    },
                ],
            };
            const list2Path = join(mkdtempSync(join(tmpdir(), 'lad-au61-l2-')), 'au61-inter.json');
            const list2Text = JSON.stringify(list2, null, 2);
            writeFileSync(list2Path, list2Text);
            const list2Digest = createHash('sha256').update(list2Text).digest('hex');

            const store2 = RunStore.reserve(root);
            savePunchListCopy(store2.directory, list2.id, list2Text, 0);
            store2.save({
                runId: store2.runId,
                repository: root,
                createdAt: new Date().toISOString(),
                status: 'running',
                reason: null,
                revision: 1,
                punchLists: [{
                    file: list2Path, digest: list2Digest, id: list2.id, occurrence: 0,
                    branch: 'bugfix/au61-inter', base: 'develop', after: 'hold', status: 'running',
                    tasks: [
                        {
                            id: 'first', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null,
                            startCommit: baseHead, endCommit: null, rounds: 0, turns: 0, attempt: 1, result: null,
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
            });

            let turnIndex = 0;
            let secondCwd = '';
            let stopAfterFirst = false;
            const lease2 = requireRepositoryLease(root);
            try {
                const ctx2: RunContext = {
                    root, config: loadRepositoryConfig(root), store: store2, git: new Git(root),
                    print: () => undefined, interrupted: false, lease: lease2,
                    drivers: {
                        claude: {
                            canEnforceReadOnly: true,
                            async turn({ cwd }) {
                                turnIndex += 1;

                                if (turnIndex === 1) {
                                    writeFileSync(join(cwd, 'target.txt'), 'first-draft\n');

                                    return { sessionId: 's-1', output: makeResult({ status: 'blocked', summary: 'Pause.', steps: [] }), error: null };
                                }

                                if (turnIndex === 2) {
                                    git(cwd, 'add', 'target.txt');
                                    git(cwd, 'commit', '--quiet', '-m', ':sparkles: First task commit');
                                    stopAfterFirst = true;
                                    ctx2.stopRequested = true;

                                    return { sessionId: 's-1', output: makeResult({ steps: mkSteps('BUG_FIX') }), error: null };
                                }

                                secondCwd = cwd;
                                writeFileSync(join(cwd, 'target.txt'), 'second-commit\n');
                                git(cwd, 'add', 'target.txt');
                                git(cwd, 'commit', '--quiet', '-m', ':sparkles: Second task commit');

                                return { sessionId: 's-2', output: makeResult({ steps: mkSteps('BUG_FIX') }), error: null };
                            },
                        },
                    },
                };

                const step1 = await drive(store2.load(), ctx2);
                assert.equal(step1.status, 'blocked');

                git(root, 'checkout', '--quiet', 'develop');
                const toResume1 = store2.load();
                toResume1.status = 'running';
                toResume1.punchLists[0]!.tasks[0]!.status = 'running';
                store2.save(toResume1);

                const step2 = await drive(store2.load(), ctx2);
                assert.equal(stopAfterFirst, true);
                assert.equal(step2.status, 'stopped');
                assert.equal(step2.punchLists[0]!.tasks[0]!.status, 'done');
                assert.equal(step2.punchLists[0]!.tasks[0]!.turnWorktree ?? null, null);
                assert.equal(step2.punchLists[0]!.tasks[1]!.status, 'pending');
                assert.equal(git(root, 'branch', '--show-current'), 'develop');

                // Fresh drive() after inter-task boundary MUST keep root on develop and run `second` in its own turn worktree!
                ctx2.stopRequested = false;
                const toResume2 = store2.load();
                toResume2.status = 'running';
                store2.save(toResume2);

                const step3 = await drive(store2.load(), ctx2);
                assert.equal(step3.status, 'held', `expected held after second task, got ${step3.status}: ${step3.reason}`);
                assert.notEqual(secondCwd, root, 'second task after inter-task restart must execute in isolated controller turn worktree');
                assert.equal(git(root, 'branch', '--show-current'), 'develop', 'canonical root must remain on develop across inter-task restart');
                assert.equal(git(root, 'status', '--porcelain'), '');
            } finally {
                lease2.release();
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('rejects unverified forged running definitions, unparseable revisions, and pre-done added tasks in direct extendRun (AU-34)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-au34-'));

        try {
            const mkTask = (id: string, step: string) => ({
                id, title: id, mode: 'BUG_FIX' as const, goal: `${id}.`, allowed: 'code' as const,
                steps: [step], outcomes: ['Done.'], checks: ['true'],
            });
            const original: PunchList = {
                schemaVersion: 1, id: 'ext-boundary', kind: 'bugfix', title: 'Boundary', goal: 'Enforce boundaries.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [mkTask('first', 'Build.'), mkTask('required', 'Check.')],
            };
            const originalText = JSON.stringify(original, null, 2);
            const originalDigest = createHash('sha256').update(originalText).digest('hex');
            const listFile = join(dir, 'ext-boundary.json');
            writeFileSync(listFile, originalText);

            const mkTaskRun = (id: string, status: 'pending' | 'done' = 'pending'): RunState['punchLists'][number]['tasks'][number] => ({
                id, profile: 'anthropic-opus-5.5', status, sessionId: null, startCommit: null, endCommit: null,
                rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            });
            const mkRun = (): RunState['punchLists'][number] => ({
                file: listFile, digest: originalDigest, id: 'ext-boundary', occurrence: 0,
                branch: 'bugfix/ext-boundary', base: 'develop', after: 'hold', status: 'running',
                tasks: [mkTaskRun('first'), mkTaskRun('required')],
            });

            // 1. unverified-previous: replace run.file on disk so readDigestMatchedPunchList returns null,
            //    then supply forged options.running with mutated steps alongside matching changed doc -> MUST throw!
            const forgedRunning: PunchList = {
                ...original,
                tasks: [mkTask('first', 'Build.'), mkTask('required', 'Analyze the revised acceptance criteria')],
            };
            const forgedChanged: PunchList = {
                ...forgedRunning,
                tasks: [...forgedRunning.tasks, mkTask('later', 'Later.')],
            };
            writeFileSync(listFile, JSON.stringify(forgedChanged, null, 2));

            const run1 = mkRun();
            assert.throws(
                () => extendRun(run1, JSON.stringify(forgedChanged, null, 2), [mkTaskRun('later')], [null], { running: forgedRunning, changed: forgedChanged }),
                /cannot be verified against pinned digest/,
            );
            assert.equal(run1.digest, originalDigest);
            assert.deepEqual(run1.tasks.map((t) => t.id), ['first', 'required']);

            // 2. unparseable-revision: invalid JSON text against a real SHA-256 pinned digest -> MUST throw!
            writeFileSync(listFile, originalText);
            const run2 = mkRun();
            assert.throws(
                () => extendRun(run2, '{not valid json', [mkTaskRun('later')], [null]),
                /not valid JSON/,
            );
            assert.equal(run2.digest, originalDigest);
            assert.deepEqual(run2.tasks.map((t) => t.id), ['first', 'required']);

            // 3. invalid-added-state: pre-completed added task (`status: 'done'`) -> MUST throw!
            const validExtended: PunchList = {
                ...original,
                tasks: [...original.tasks, mkTask('later', 'Later.')],
            };
            const run3 = mkRun();
            assert.throws(
                () => extendRun(run3, JSON.stringify(validExtended, null, 2), [mkTaskRun('later', 'done')], [null], { running: original, changed: validExtended }),
                /must be pending and unrun/,
            );
            assert.equal(run3.digest, originalDigest);
            assert.deepEqual(run3.tasks.map((t) => t.id), ['first', 'required']);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('denies proof credit when parameterized JUnit titles append dataset suffixes and only the untagged neighbor fails on baseline (AU-12)', async () => {
        const root = initMinimalRepo('lad-au12-');

        try {
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                gate: ['true'],
                defaultProfile: 'anthropic-opus-5.5',
                requirementTests: {
                    paths: ['test'],
                    tag: '\\[{id}\\]',
                    run: 'node test/cases.mjs {ids}',
                    report: 'report.xml',
                },
            }));
            writeFileSync(join(root, '.gitignore'), 'report.xml\n');
            writeFileSync(join(root, 'tracked.txt'), 'broken\n');
            mkdirSync(join(root, 'test'), { recursive: true });
            writeFileSync(join(root, 'test', 'cases.mjs'), [
                "import assert from 'node:assert/strict';",
                "import { readFileSync, writeFileSync } from 'node:fs';",
                "const after = readFileSync('tracked.txt', 'utf8').trim() === 'fixed';",
                'const checks = [',
                '    // [R-7]',
                "    ['requires safe rounding', () => assert.equal(false, false)],",
                '',
                "    ['formats decimals', () => assert.equal(!after, false)],",
                '];',
                'let n = 0;',
                'const cases = checks.map(([title, fn]) => {',
                "    let inner = '';",
                '    try { fn(); } catch (e) { n++; inner = `<failure type="${e.name}">${e.message}</failure>`; }',
                '    return `<testcase classname="spec" name="${title} (USD)">${inner}</testcase>`;',
                "}).join('');",
                'writeFileSync(\'report.xml\', `<testsuite tests="2" failures="${n}">${cases}</testsuite>`);',
                'process.exitCode = n ? 1 : 0;',
            ].join('\n'));
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':test_tube: Add parameterized test cases');
            const startCommit = git(root, 'rev-parse', 'HEAD');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au12-param');
            writeFileSync(join(root, 'tracked.txt'), 'fixed\n');
            git(root, 'add', 'tracked.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix tracked behavior');

            const doc: PunchList = {
                schemaVersion: 1, id: 'au12-param', kind: 'bugfix', title: 'Parameterized proof', goal: 'Require target failure.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                requirements: [{ id: 'R-7', summary: 'Safe rounding.', status: 'covered' }],
                tasks: [{
                    id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Fix.', allowed: 'code',
                    covers: ['R-7'], proveFirst: true, steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'],
                }],
            };
            const res = await proofChecks({
                root,
                git: new Git(root),
                config: loadRepositoryConfig(root),
                punchList: doc,
                task: doc.tasks[0]!,
                run: {
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null,
                    startCommit, endCommit: null, rounds: 0, turns: 1, result: null, questions: [],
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
            }, startCommit);

            assert.ok(res.failures.length > 0, 'parameterized untagged neighbor failure must NOT award proof credit to passing target R-7');
            assert.equal(res.proofs[0]?.id, 'R-7');
            assert.equal(res.proofs[0]?.onStartCommit, 'passed');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('rejects malformed DOCTYPE declarations, duplicate DOCTYPEs, and non-XML-1.0 whitespace (NBSP) in tags, XMLDecl, and outside root (AU-13)', () => {
        const clean = '<testsuite><testcase classname="audit" name="R-1"/></testsuite>';
        const failed = '<testsuite><testcase classname="audit" name="R-1"><failure type="AssertionError">AssertionError: expected zero</failure></testcase></testsuite>';

        for (const [label, malformed] of [
            ['missing DOCTYPE name', `<!DOCTYPE>${failed}`],
            ['duplicate DOCTYPE', `<!DOCTYPE testsuite><!DOCTYPE testsuite>${failed}`],
            ['NBSP after attribute name', failed.replace('name="R-1"', 'name\u00a0="R-1"')],
            ['NBSP outside root', `\u00a0${failed}`],
            ['NBSP in XML declaration', `<?xml version\u00a0="1.0"?>${failed}`],
        ] as const) {
            assert.equal(parseJUnitReport(malformed).valid, false, `${label}: parseJUnitReport must reject malformed XML`);
            const ev = evaluateProofWitness(
                { specDigest: 'a', subject: 'requirement', id: 'R-1', oracleDigest: 'b', fixturesDigest: 'c', witnessedCaseIds: ['::audit::R-1'] },
                { exitCode: 1, reportXml: malformed, oracleDigest: 'b' },
                { exitCode: 0, reportXml: clean, oracleDigest: 'b' },
                { adapterConfigured: true },
            );
            assert.equal(ev.credited, false, `${label}: evaluateProofWitness must deny credit on malformed XML`);
            assert.equal(ev.outcome, 'unclear');
        }

        // Valid control with XML declaration (no DOCTYPE/DTD) must remain accepted; DOCTYPE/DTD declarations are strictly rejected.
        const valid = `<?xml version="1.0" encoding="UTF-8"?>\n${failed}`;
        assert.equal(parseJUnitReport(valid).valid, true);
        assert.equal(parseJUnitReport(`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE testsuite>\n${failed}`).valid, false);
        const validEv = evaluateProofWitness(
            { specDigest: 'a', subject: 'requirement', id: 'R-1', oracleDigest: 'b', fixturesDigest: 'c', witnessedCaseIds: ['::audit::R-1'] },
            { exitCode: 1, reportXml: valid, oracleDigest: 'b' },
            { exitCode: 0, reportXml: clean, oracleDigest: 'b' },
            { adapterConfigured: true },
        );
        assert.equal(validEv.credited, true);
    });

    it('recognizes question-mark glob wildcards in isPathPattern and rejects out-of-scope edits cheaply with zero command calls', async () => {
        const root = initMinimalRepo('lad-qglob-');

        try {
            writeFileSync(join(root, 'app1'), 'v1\n');
            writeFileSync(join(root, 'readme.md'), 'old\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Seed app1 and readme');
            const start = git(root, 'rev-parse', 'HEAD');

            git(root, 'switch', '--quiet', '--create', 'bugfix/qglob');
            writeFileSync(join(root, 'app1'), 'v2\n');
            writeFileSync(join(root, 'readme.md'), 'changed\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':bug: Edit app1 and readme');

            assert.equal(isPathPattern('app?', root, ['app1', 'readme.md']), true);

            const task: PunchList['tasks'][number] = {
                id: 'work', title: 'Work', mode: 'BUG_FIX', goal: 'Edit app?.', allowed: 'code',
                inScope: ['app?'], steps: ['Edit.'], outcomes: ['Edited.'], checks: ['focused-check'],
            };
            const list: PunchList = {
                schemaVersion: 1, id: 'qglob', kind: 'bugfix', title: 'Qglob', goal: 'Check scope.',
                authority: [{ path: 'ladstack.json', governs: 'config' }], tasks: [task],
            };
            const config = loadRepositoryConfig(root);
            config.gate = ['full-gate'];
            const calls: string[] = [];
            const verdict = await verifyTask({
                root,
                git: new Git(root),
                config,
                punchList: list,
                task,
                run: {
                    id: 'work', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null,
                    startCommit: start, endCommit: null, rounds: 0, turns: 1, result: null,
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                    approvedPackages: [], pendingApproval: [], reverify: false,
                },
                result: {
                    status: 'done', summary: 'Done.', questions: [], guidanceUsed: [],
                    steps: Array.from({ length: playbookStepCount('BUG_FIX') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'checked' })),
                    findings: [], dependenciesAdded: [], commitMessage: null, commits: [], decisions: [],
                    domainChecks: [], noChange: null, notes: [], noteReview: [], findingReview: [],
                    coverage: [], brief: [], story: [], requirementReview: [], walk: [], handoff: null,
                },
                log: () => undefined,
                runCommand: async (command) => {
                    calls.push(command);

                    return { exitCode: 0, signal: null, truncated: false, timedOut: false, cleanupConfirmed: true, output: '', stdout: '', stderr: '', invocationId: 'probe' };
                },
            });

            assert.equal(calls.length, 0, 'out-of-scope edit against app? wildcard must fail before running focused checks or full gate');
            assert.ok(verdict.failures.some((line) => line.includes('readme.md') && line.includes('outside inScope')));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('preserves pre-upgrade bare-key dismissal on a linked-worktree archive while keeping permanent qualified keys stable across archive availability (AU-37)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-au37-xdg-'));
        const root = initMinimalRepo('lad-au37-repo-');
        const wt1 = join(mkdtempSync(join(tmpdir(), 'lad-au37-wt1-')), 'wt1');
        const wt2 = join(mkdtempSync(join(tmpdir(), 'lad-au37-wt2-')), 'wt2');
        process.env['XDG_STATE_HOME'] = xdg;

        try {
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/wt1', wt1, 'develop');
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/wt2', wt2, 'develop');

            const runId = '20261118-120000';
            const dir1 = join(checkoutStateDirectory(wt1), runId);
            const dir2 = join(checkoutStateDirectory(wt2), runId);
            mkdirSync(dir1, { recursive: true });

            const emptyRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };

            writeFileSync(join(dir1, 'state.json'), JSON.stringify({
                runId, repository: wt1, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null,
                punchLists: [{
                    file: '/w1.json', digest: 'd1', id: 'list-a', branch: 'feature/wt1', base: 'develop', after: 'merge', status: 'merged',
                    tasks: [{
                        id: 'task-1', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                        rounds: 0, turns: 1, attempt: 1, result: { ...emptyRes, notes: ['Pre-upgrade note in wt1.'] }, questions: [],
                        runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            }));

            // Simulate pre-upgrade bare-key dismissal recorded by earlier LAD version before `@<dirHash8>` qualification.
            const preUpgradeBareKey = `${runId}/list-a/task-1/R-1`;
            recordDecision(root, { at: '2026-11-18T13:00:00.000Z', kind: 'dismissed', reason: 'before upgrade', keys: [preUpgradeBareKey] });

            const loneRead = readLedger(root);
            assert.equal(loneRead.length, 1);
            assert.match(loneRead[0]!.key, /^20261118-120000@[0-9a-f]{8}\/list-a\/task-1\/R-1$/);
            assert.equal(loneRead[0]!.status, 'dismissed', 'lone linked-worktree archive must honor its unique pre-upgrade bare-key dismissal');
            assert.deepEqual(loneRead[0]!.history.map((h) => h.kind), ['dismissed']);

            // Adding a second distinct linked-worktree archive with the same runId keeps BOTH key and pre-upgrade dismissal intact.
            mkdirSync(dir2, { recursive: true });
            writeFileSync(join(dir2, 'state.json'), JSON.stringify({
                runId, repository: wt2, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null,
                punchLists: [{
                    file: '/w2.json', digest: 'd2', id: 'list-b', branch: 'feature/wt2', base: 'develop', after: 'merge', status: 'merged',
                    tasks: [{
                        id: 'task-1', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2', startCommit: 'a', endCommit: 'c',
                        rounds: 0, turns: 1, attempt: 1, result: { ...emptyRes, notes: ['Archive 2 note in wt2.'] }, questions: [],
                        runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            }));

            const bothRead = readLedger(root);
            const row1 = bothRead.find((n) => n.text === 'Pre-upgrade note in wt1.');
            const row2 = bothRead.find((n) => n.text === 'Archive 2 note in wt2.');
            assert.equal(row1?.key, loneRead[0]!.key);
            assert.equal(row1?.status, 'dismissed');
            assert.equal(row2?.status, 'offered');
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(wt1, { recursive: true, force: true });
            rmSync(wt2, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('never leaks an attempt-1 flat dismissal onto attempt 2 when attempt 1 is disputed or filtered out (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-au38-xdg-'));
        const root = initMinimalRepo('lad-au38-repo-');
        process.env['XDG_STATE_HOME'] = xdg;

        try {
            const list: PunchList = {
                schemaVersion: 1, id: 'pay.v2', kind: 'bugfix', title: 'AU-38', goal: 'Audit and remediate.', after: 'hold',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Done.'] },
                    { id: 'fix', title: 'Fix', mode: 'REMEDIATION', goal: 'Fix.', allowed: 'code', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-au38-list-')), 'pay.v2.json');
            const listText = JSON.stringify(list);
            const listDigest = createHash('sha256').update(listText).digest('hex');
            writeFileSync(listFile, listText);

            const mkFinding = (attemptNum: number): ReviewFinding => ({
                id: 'F-1', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'rare',
                title: `Finding ${attemptNum}`, affects: 'checkout', trigger: `trigger ${attemptNum}`, location: `src/pay.ts:${attemptNum}`, fixed: false,
            });
            const emptyRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };

            const store = RunStore.reserve(root);
            savePunchListCopy(store.directory, list.id, listText, 0);
            store.save({
                runId: store.runId, repository: root, createdAt: '2026-10-01T00:00:00.000Z', status: 'done', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: listDigest, id: 'pay.v2', occurrence: 0,
                    branch: 'bugfix/pay', base: 'develop', after: 'hold', status: 'held',
                    tasks: [
                        {
                            id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'a',
                            rounds: 1, turns: 2, attempt: 2,
                            recordedFindings: [
                                { attempt: 1, turn: 1, finding: mkFinding(1) },
                                { attempt: 2, turn: 2, finding: mkFinding(2) },
                            ],
                            result: { ...emptyRes, findings: [mkFinding(2)] },
                            questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                            approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'fix', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2', startCommit: 'a', endCommit: 'a',
                            rounds: 0, turns: 1, attempt: 1,
                            result: {
                                ...emptyRes,
                                findingReview: [{ finding: 'audit#1:F-1', status: 'disputed', evidence: 'attempt 1 false positive' }],
                            },
                            questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                            approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            });

            // Historic flat dismissal recorded for attempt 1 BEFORE attempt 1 was disputed and attempt 2 appeared.
            recordDecision(root, {
                at: '2026-10-01T01:00:00.000Z',
                kind: 'dismissed',
                reason: 'attempt 1 only',
                keys: [`${store.runId}/pay.v2/audit/F-1`],
            });

            const rows = readLedger(root);
            assert.equal(rows.length, 1);
            assert.equal(rows[0]!.attempt, 2);
            assert.equal(rows[0]!.key, `${store.runId}/pay.v2/audit/F-1#a2`);
            assert.equal(rows[0]!.status, 'judge', 'attempt 2 must NEVER inherit attempt 1 flat dismissal after attempt 1 is disputed');
            assert.deepEqual(rows[0]!.history, []);
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('orders historical legacy per-XDG ledger decisions before equal-timestamp post-upgrade repository decisions across XDG switches (AU-63)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdgA = mkdtempSync(join(tmpdir(), 'lad-au63-xdga-'));
        const xdgB = mkdtempSync(join(tmpdir(), 'lad-au63-xdgb-'));
        const root = initMinimalRepo('lad-au63-repo-');

        try {
            process.env['XDG_STATE_HOME'] = xdgA;
            const store = RunStore.reserve(root);
            const emptyRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            store.save({
                runId: store.runId, repository: root, createdAt: '2026-10-01T00:00:00.000Z', status: 'done', reason: null, revision: 1,
                punchLists: [{
                    file: '/pay.json', digest: 'd', id: 'pay', occurrence: 0,
                    branch: 'bugfix/pay', base: 'develop', after: 'merge', status: 'merged',
                    tasks: [{
                        id: 'test', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                        rounds: 0, turns: 1, attempt: 1, result: { ...emptyRes, notes: ['Follow-up note.'] }, questions: [],
                        runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            });

            const key = `${store.runId}/pay/test/R-1`;
            const equalTime = '2026-10-01T12:00:00.000Z';
            // Write historical dismissal in legacy per-XDG stream (as pre-upgrade LAD wrote).
            const legacyLedger = join(repositoryStateDirectory(root), 'ledger.jsonl');
            mkdirSync(join(repositoryStateDirectory(root)), { recursive: true });
            writeFileSync(legacyLedger, `${JSON.stringify({ at: equalTime, kind: 'dismissed', reason: 'legacy dismiss', keys: [key] })}\n`);

            assert.equal(readLedger(root)[0]?.status, 'dismissed');

            // Switch to XDG B and write a post-upgrade restore at the exact same timestamp via recordDecision.
            process.env['XDG_STATE_HOME'] = xdgB;
            recordDecision(root, { at: equalTime, kind: 'restored', keys: [key] });

            const inB = readLedger(root);
            assert.equal(inB.length, 1);
            assert.deepEqual(inB[0]!.history.map((h) => h.kind), ['dismissed', 'restored']);
            assert.equal(inB[0]!.status, 'offered', 'equal-time post-upgrade restore in B must follow legacy dismissal');

            process.env['XDG_STATE_HOME'] = xdgA;
            const backInA = readLedger(root);
            assert.equal(backInA.length, 1);
            assert.deepEqual(backInA[0]!.history.map((h) => h.kind), ['dismissed', 'restored']);
            assert.equal(backInA[0]!.status, 'offered', 'equal-time order must stay identical when returning to XDG A');
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(xdgA, { recursive: true, force: true });
            rmSync(xdgB, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });
});
