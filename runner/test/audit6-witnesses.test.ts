import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateProofWitness, findingReviewProblems, matchesPathPattern, parseJUnitReport, proofChecks, verifyTask } from '../src/checks.ts';
import { planRun, runCommand } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { extendRun, savePunchListCopy } from '../src/extend.ts';
import { unresolvedCriticalSubjects } from '../src/findings.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { readLedger, recordDecision } from '../src/ledger.ts';
import { findingOrigins } from '../src/origins.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import { publish, reconcile } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { drive, partitionRareCriticalQuestions } from '../src/run.ts';
import { checkoutStateDirectory, readRepositoryActivePointer, repositoryStateDirectory, RunStore } from '../src/state.ts';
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
        title: 'Read-only review',
        goal: 'Inspect notes.',
        authority: [{ path: 'ladstack.json', governs: 'config' }],
        tasks: [{
            id: 'read',
            title: 'Review notes',
            mode: 'NOTES_REVIEW',
            goal: 'Each note has a verdict.',
            allowed: 'read-only',
            steps: ['Review.'],
            outcomes: ['Each has a verdict.'],
        }],
    };
}

describe('Closing Audit 6 independent witnesses', () => {
    it('preserves an offline running active pointer across leased recovery and records it before partial first-save EACCES (AU-54)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const work = mkdtempSync(join(tmpdir(), 'lad-a6-au54-'));

        try {
            const listFile = join(work, 'valid.json');
            writeFileSync(listFile, JSON.stringify(validReadOnlyList('review')));

            // Case 1: Older completed run in XDG B + running active owner in XDG A goes offline ->
            // leased RunStore.recoverPendingActivations() MUST NOT replace active pointer with older done run!
            const root1 = initMinimalRepo('lad-a6-au54-r1-');
            const xdgA1 = join(work, 'a1');
            const xdgB1 = join(work, 'b1');
            mkdirSync(xdgA1, { recursive: true });
            mkdirSync(xdgB1, { recursive: true });

            process.env['XDG_STATE_HOME'] = xdgB1;
            const oldDone = RunStore.reserve(root1);
            oldDone.save({ runId: oldDone.runId, repository: root1, status: 'done', createdAt: '2024-01-01T00:00:00.000Z', reason: null, punchLists: [] });

            process.env['XDG_STATE_HOME'] = xdgA1;
            const live = RunStore.reserve(root1);
            live.save({ runId: live.runId, repository: root1, status: 'running', createdAt: '2025-01-01T00:00:00.000Z', reason: null, punchLists: [] });

            renameSync(xdgA1, `${xdgA1}-offline`);
            process.env['XDG_STATE_HOME'] = xdgB1;

            const lease1 = requireRepositoryLease(root1);
            try {
                RunStore.recoverPendingActivations(root1);
            } finally {
                lease1.release();
            }

            const ptrAfter = readRepositoryActivePointer(root1);
            assert.equal(ptrAfter?.runId, live.runId, 'recoverPendingActivations must NEVER overwrite offline running owner with older done run');
            assert.equal(ptrAfter?.status, 'running');
            assert.equal(RunStore.unfinished(root1).length, 1);
            const planAfterRecovery = planRun(root1, [listFile]);
            assert.equal(planAfterRecovery.punchLists.length, 0);
            assert.ok(planAfterRecovery.problems.some((line) => line.includes(live.runId)));

            // Case 2: Partial first-save activation EACCES on baseDirectory, then volume goes offline before recovery ->
            // competing plan in XDG B MUST STILL be blocked!
            const root2 = initMinimalRepo('lad-a6-au54-r2-');
            const xdgA2 = join(work, 'a2');
            const xdgB2 = join(work, 'b2');
            mkdirSync(xdgA2, { recursive: true });
            mkdirSync(xdgB2, { recursive: true });

            process.env['XDG_STATE_HOME'] = xdgA2;
            const partial = RunStore.reserve(root2);
            chmodSync(partial.baseDirectory, 0o555);
            try {
                assert.throws(() => partial.save({ runId: partial.runId, repository: root2, status: 'running', createdAt: '2025-01-01T00:00:00.000Z', reason: null, punchLists: [] }));
            } finally {
                chmodSync(partial.baseDirectory, 0o755);
            }

            assert.equal(existsSync(join(partial.directory, '.activation-pending')), true);
            renameSync(xdgA2, `${xdgA2}-offline`);
            process.env['XDG_STATE_HOME'] = xdgB2;

            assert.equal(RunStore.unfinished(root2).length, 1, 'partial first-save owner must remain blocking even after its volume goes offline');
            const planPartialOffline = planRun(root2, [listFile]);
            assert.equal(planPartialOffline.punchLists.length, 0);
            assert.ok(planPartialOffline.problems.some((line) => line.includes(partial.runId)));

            rmSync(root1, { recursive: true, force: true });
            rmSync(root2, { recursive: true, force: true });
        } finally {
            rmSync(work, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('preserves cross-XDG discovery of a legacy held worktree run when .git/lad is unwritable AND .git/config.lock is held (AU-26)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const work = mkdtempSync(join(tmpdir(), 'lad-a6-au26-'));
        const root = initMinimalRepo('lad-a6-au26-repo-');
        const wt = join(work, 'wt');
        const xdgA = join(work, 'xdg-a');
        const xdgB = join(work, 'xdg-b');
        const listFile = join(work, 'valid.json');
        mkdirSync(xdgA, { recursive: true });
        mkdirSync(xdgB, { recursive: true });
        writeFileSync(listFile, JSON.stringify(validReadOnlyList('review')));

        try {
            git(root, 'worktree', 'add', '--detach', '--quiet', wt);
            process.env['XDG_STATE_HOME'] = xdgA;

            const legacyBase = checkoutStateDirectory(wt);
            const legacyId = '20251001-020304';
            mkdirSync(join(legacyBase, legacyId), { recursive: true });
            writeFileSync(join(legacyBase, legacyId, 'state.json'), JSON.stringify({
                runId: legacyId, repository: wt, status: 'held', createdAt: '2025-10-01T02:03:04.000Z', reason: null, punchLists: [],
            }));
            writeFileSync(join(legacyBase, 'current'), `${legacyId}\n`);

            const ladAdmin = join(root, '.git', 'lad');
            const configLock = join(root, '.git', 'config.lock');
            mkdirSync(ladAdmin, { recursive: true });
            chmodSync(ladAdmin, 0o555);
            writeFileSync(configLock, 'locked\n');

            try {
                const seenA = planRun(root, [listFile]);
                assert.equal(seenA.punchLists.length, 0);
                assert.equal(RunStore.unfinished(root).length, 1);
            } finally {
                rmSync(configLock, { force: true });
                chmodSync(ladAdmin, 0o755);
            }

            process.env['XDG_STATE_HOME'] = xdgB;
            assert.equal(RunStore.unfinished(root).length, 1, 'legacy held run must remain visible in XDG B despite .git/lad EACCES + .git/config.lock contention');
            const seenB = planRun(root, [listFile]);
            assert.equal(seenB.punchLists.length, 0);
            assert.ok(seenB.problems.some((line) => line.includes(legacyId)));
        } finally {
            chmodSync(join(root, '.git', 'lad'), 0o755);
            rmSync(join(root, '.git', 'config.lock'), { force: true });
            rmSync(root, { recursive: true, force: true });
            rmSync(work, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('materializes ignored files inside partly tracked vendor roots and publishes newly-vendored transitions cleanly from develop (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a6-au11-xdg-'));
        process.env['XDG_STATE_HOME'] = xdg;

        try {
            // Case 1: Partly tracked vendor/ (tracked vendor/manifest.json + ignored broken vendor/lib.js)
            // MUST materialize vendor/lib.js into isolated gate checkout so the broken gate FAILS and develop stays put!
            const root1 = initMinimalRepo('lad-a6-au11-mixed-');
            writeFileSync(join(root1, 'ladstack.json'), JSON.stringify({
                gate: ['node -e "const fs = require(\'node:fs\'); if (fs.existsSync(\'vendor/lib.js\') && fs.readFileSync(\'vendor/lib.js\', \'utf8\').includes(\'BROKEN\')) process.exit(1);"'],
                defaultProfile: 'anthropic-opus-5.5',
            }));
            writeFileSync(join(root1, '.gitignore'), 'vendor/lib.js\n');
            mkdirSync(join(root1, 'vendor'), { recursive: true });
            writeFileSync(join(root1, 'vendor', 'manifest.json'), '{"name":"demo"}\n');
            git(root1, 'add', '--all');
            git(root1, 'commit', '--quiet', '-m', ':wrench: Track vendor manifest');
            const B1 = git(root1, 'rev-parse', 'HEAD');

            // Ignored broken installed dependency sitting alongside tracked vendor/manifest.json.
            writeFileSync(join(root1, 'vendor', 'lib.js'), 'BROKEN\n');

            git(root1, 'switch', '--quiet', '--create', 'bugfix/au11-mixed');
            writeFileSync(join(root1, 'app.txt'), 'updated\n');
            git(root1, 'add', 'app.txt');
            git(root1, 'commit', '--quiet', '-m', ':bug: Update app');
            const H1 = git(root1, 'rev-parse', 'HEAD');
            git(root1, 'switch', '--quiet', 'develop');

            const list1: PunchList = {
                schemaVersion: 1, id: 'au11-mixed', kind: 'bugfix', after: 'hold', title: 'Mixed vendor', goal: 'Gate must see ignored vendor file.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Update.', allowed: 'code', steps: ['Edit.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const list1Text = JSON.stringify(list1);
            const list1File = join(mkdtempSync(join(tmpdir(), 'lad-a6-au11-l1-')), 'list.json');
            writeFileSync(list1File, list1Text);
            const store1 = RunStore.reserve(root1);
            savePunchListCopy(store1.directory, list1.id, list1Text, 0);
            store1.save({
                runId: store1.runId, repository: root1, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: list1File, digest: createHash('sha256').update(list1Text).digest('hex'), id: list1.id, occurrence: 0,
                    branch: 'bugfix/au11-mixed', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B1, endCommit: H1,
                        rounds: 0, turns: 1, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            });

            const lease1 = requireRepositoryLease(root1);
            try {
                const loaded1 = store1.load();
                const res1 = await publish(
                    lease1,
                    { root: root1, config: loadRepositoryConfig(root1), store: store1, git: new Git(root1), print: () => undefined, interrupted: false, lease: lease1 },
                    { state: loaded1, run: loaded1.punchLists[0]!, occurrence: 0, punchList: list1, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] },
                );
                assert.equal(res1.outcome, 'gate-failed', `broken ignored vendor/lib.js inside tracked vendor/ must fail isolated gate, got ${res1.outcome}`);
                assert.equal(git(root1, 'rev-parse', 'develop'), B1);
            } finally {
                lease1.release();
            }

            // Case 2: Newly-vendored transition (vendor/lib.js untracked on develop with identical bytes, tracked on topic/C)
            // MUST publish cleanly from clean develop!
            const root2 = initMinimalRepo('lad-a6-au11-newvendor-');
            writeFileSync(join(root2, 'ladstack.json'), JSON.stringify({
                gate: ['node -e "const fs = require(\'node:fs\'); if (fs.readFileSync(\'vendor/lib.js\', \'utf8\').trim() !== \'qualified-v1\') process.exit(1);"'],
                defaultProfile: 'anthropic-opus-5.5',
            }));
            writeFileSync(join(root2, '.gitignore'), 'vendor/\n');
            git(root2, 'add', '--all');
            git(root2, 'commit', '--quiet', '-m', ':wrench: Ignore vendor on base');
            const B2 = git(root2, 'rev-parse', 'HEAD');

            git(root2, 'switch', '--quiet', '--create', 'bugfix/au11-trackvendor');
            mkdirSync(join(root2, 'vendor'), { recursive: true });
            writeFileSync(join(root2, 'vendor', 'lib.js'), 'qualified-v1\n');
            git(root2, 'add', '-f', 'vendor/lib.js');
            git(root2, 'commit', '--quiet', '-m', ':sparkles: Begin tracking vendor library');
            const H2 = git(root2, 'rev-parse', 'HEAD');

            git(root2, 'switch', '--quiet', 'develop');
            mkdirSync(join(root2, 'vendor'), { recursive: true });
            writeFileSync(join(root2, 'vendor', 'lib.js'), 'qualified-v1\n');
            assert.equal(git(root2, 'status', '--porcelain'), '');

            const list2: PunchList = {
                schemaVersion: 1, id: 'au11-trackvendor', kind: 'bugfix', after: 'hold', title: 'Track vendor', goal: 'Track vendor/lib.js.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Track.', allowed: 'code', steps: ['Track.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const list2Text = JSON.stringify(list2);
            const list2File = join(mkdtempSync(join(tmpdir(), 'lad-a6-au11-l2-')), 'list.json');
            writeFileSync(list2File, list2Text);
            const store2 = RunStore.reserve(root2);
            savePunchListCopy(store2.directory, list2.id, list2Text, 0);
            store2.save({
                runId: store2.runId, repository: root2, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: list2File, digest: createHash('sha256').update(list2Text).digest('hex'), id: list2.id, occurrence: 0,
                    branch: 'bugfix/au11-trackvendor', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B2, endCommit: H2,
                        rounds: 0, turns: 1, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            });

            const lease2 = requireRepositoryLease(root2);
            try {
                const loaded2 = store2.load();
                const res2 = await publish(
                    lease2,
                    { root: root2, config: loadRepositoryConfig(root2), store: store2, git: new Git(root2), print: () => undefined, interrupted: false, lease: lease2 },
                    { state: loaded2, run: loaded2.punchLists[0]!, occurrence: 0, punchList: list2, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] },
                );
                assert.equal(res2.outcome, 'published', `newly-vendored transition from develop must publish cleanly, got ${res2.outcome}: ${res2.message}`);
                assert.notEqual(git(root2, 'rev-parse', 'develop'), B2);
            } finally {
                lease2.release();
            }

            rmSync(root1, { recursive: true, force: true });
            rmSync(root2, { recursive: true, force: true });
        } finally {
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('never leaves an unrecoverable zero-byte index.lock when SIGKILL hits immediately after exclusive open during worktree lock creation (AU-19)', async () => {
        const root = initMinimalRepo('lad-a6-au19-');
        const work = mkdtempSync(join(tmpdir(), 'lad-a6-au19-work-'));

        try {
            const preload = join(work, 'kill-after-open.mjs');
            const child = join(work, 'acquire.mjs');
            const gitModulePath = new URL('../src/git.ts', import.meta.url).href;

            // Preload hooks fs.openSync and SIGKILLs immediately after creating any index.lock* file
            // (before writeSync can run!). With atomic link(2) publication, index.lock is never opened
            // directly at 0 bytes; only a dead-PID private tmp file exists and retry recovers cleanly!
            writeFileSync(preload, [
                "import fs from 'node:fs';",
                "import { syncBuiltinESMExports } from 'node:module';",
                'const origOpen = fs.openSync;',
                'fs.openSync = function wrappedOpen(p, ...rest) {',
                '    const fd = origOpen.call(fs, p, ...rest);',
                "    if (typeof p === 'string' && p.includes('index.lock')) {",
                "        process.kill(process.pid, 'SIGKILL');",
                '    }',
                '    return fd;',
                '};',
                'syncBuiltinESMExports();',
            ].join('\n'));
            writeFileSync(child, [
                `import { Git } from ${JSON.stringify(gitModulePath)};`,
                `const g = new Git(${JSON.stringify(root)});`,
                `const res = await g.holdOtherWorktreeHeads(${JSON.stringify(join(work, 'excluded'))});`,
                'if (res.ok) { for (const h of res.holds) await h.release(); }',
            ].join('\n'));

            const killed = spawnSync(
                process.execPath,
                ['--disable-warning=ExperimentalWarning', '--import', preload, child],
                { cwd: root, encoding: 'utf8' },
            );
            assert.equal(killed.signal, 'SIGKILL', `child must be killed by SIGKILL right after openSync, got status=${killed.status} stderr=${killed.stderr}`);

            const g = new Git(root);
            g.reclaimStaleLadWorktreeLocks();
            const retry = await g.holdOtherWorktreeHeads(join(work, 'excluded'));
            assert.equal(retry.ok, true, `fresh retry after pre-write SIGKILL must recover cleanly instead of stranding zero-byte index.lock: ${retry.ok ? '' : retry.stderr}`);
            if (retry.ok) {
                for (const h of retry.holds) await h.release();
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(work, { recursive: true, force: true });
        }
    });

    it('exits 0 and finishes the queue on lad resume --merge when killed after cleanupDone save before queue advance', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a6-cli-xdg-'));
        const root = initMinimalRepo('lad-a6-cli-repo-');
        process.env['XDG_STATE_HOME'] = xdg;

        try {
            const B = git(root, 'rev-parse', 'develop');
            git(root, 'switch', '--quiet', '--create', 'bugfix/post-cleanup');
            writeFileSync(join(root, 'feature.txt'), 'done\n');
            git(root, 'add', 'feature.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add feature');
            const H = git(root, 'rev-parse', 'HEAD');
            git(root, 'switch', '--quiet', 'develop');

            const list: PunchList = {
                schemaVersion: 1, id: 'post-cleanup', kind: 'bugfix', after: 'hold', title: 'Post-cleanup CLI exit', goal: 'Complete cleanly.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Add feature.', allowed: 'code', steps: ['Edit.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const listText = JSON.stringify(list);
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-a6-cli-l-')), 'list.json');
            writeFileSync(listFile, listText);

            const store = RunStore.reserve(root);
            savePunchListCopy(store.directory, list.id, listText, 0);
            store.save({
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: 'held for merge', revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: list.id, occurrence: 0,
                    branch: 'bugfix/post-cleanup', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            });

            // Run real publish() to completion (which saves status='merged', phase='published', cleanupDone=true,
            // while top-level state.status remains 'held' — simulating SIGKILL right after cleanup save, before drive()!).
            const lease = requireRepositoryLease(root);
            try {
                const loaded = store.load();
                const pubRes = await publish(
                    lease,
                    { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease },
                    { state: loaded, run: loaded.punchLists[0]!, occurrence: 0, punchList: list, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] },
                );
                assert.equal(pubRes.outcome, 'published');
            } finally {
                lease.release();
            }

            const interruptedState = store.load();
            assert.equal(interruptedState.status, 'held');
            assert.equal(interruptedState.punchLists[0]!.status, 'merged');
            assert.equal(interruptedState.punchLists[0]!.publication?.cleanupDone, true);

            const exitCode = await runCommand('resume', ['--merge', '--repo', root]);
            assert.equal(exitCode, 0, 'fresh lad resume --merge after post-cleanup SIGKILL must advance held queue to done and exit 0');
            assert.equal(store.load().status, 'done');
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('fails closed order-independently on duplicate fixed aliases with empty evidence or zero-commit fixes while accepting distinct-origin same-local-ID reviews (AU-8)', () => {
        const crit: ReviewFinding = {
            id: 'F-1', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'uncommon',
            title: 'Boundary correctness F-1', affects: 'operator', trigger: 'rare job', location: 'sample:1', fixed: false,
        };
        const mkRes = (overrides: Partial<TaskResult> = {}): TaskResult => ({
            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null, ...overrides,
        });
        const list: PunchList = {
            schemaVersion: 1, id: 'au8', kind: 'bugfix', after: 'hold', title: 'AU-8', goal: 'Audit and fix.',
            authority: [{ path: 'ladstack.json', governs: 'config' }],
            tasks: [
                { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Done.'] },
                { id: 'fix', title: 'Fix', mode: 'REMEDIATION', goal: 'Fix.', allowed: 'code', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
            ],
        };
        const runId = 'run-a6-au8';
        const canonKey = `${runId}/0/audit#1:finding:F-1`;

        // 1. Duplicate fixed aliases where one has good evidence and the other has empty evidence ->
        //    BOTH orders must fail closed and leave F-1 unresolved!
        for (const reviews of [
            [
                { finding: 'audit#1:F-1', status: 'fixed' as const, evidence: 'Fixed in commit b.' },
                { finding: canonKey, status: 'fixed' as const, evidence: '' },
            ],
            [
                { finding: canonKey, status: 'fixed' as const, evidence: '' },
                { finding: 'audit#1:F-1', status: 'fixed' as const, evidence: 'Fixed in commit b.' },
            ],
        ]) {
            const run: RunState['punchLists'][number] = {
                file: '/x.json', digest: 'd', id: 'au8', occurrence: 0, branch: 'bugfix/au8', base: 'develop', after: 'hold', status: 'held',
                tasks: [
                    {
                        id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'a',
                        rounds: 0, turns: 1, attempt: 1, recordedFindings: [{ attempt: 1, turn: 1, finding: crit }],
                        result: mkRes({ findings: [crit] }), questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    },
                    {
                        id: 'fix', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2', startCommit: 'a', endCommit: 'b',
                        rounds: 0, turns: 1, attempt: 1, proofs: [{ subject: 'finding', id: 'audit#1:F-1', onStartCommit: 'failed' }],
                        result: mkRes({ findings: [{ ...crit, fixed: true }], findingReview: reviews }),
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    },
                ],
            };
            const open = unresolvedCriticalSubjects({ runId }, 0, list, run);
            assert.equal(open.length, 1, 'duplicate fixed aliases with empty evidence must keep Critical open in BOTH orders');
        }

        // 2. Saved zero-commit remediation (`startCommit === endCommit`) even with a recorded red proof MUST keep Critical open!
        const zeroCommitRun: RunState['punchLists'][number] = {
            file: '/x.json', digest: 'd', id: 'au8', occurrence: 0, branch: 'bugfix/au8', base: 'develop', after: 'hold', status: 'held',
            tasks: [
                {
                    id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'a',
                    rounds: 0, turns: 1, attempt: 1, recordedFindings: [{ attempt: 1, turn: 1, finding: crit }],
                    result: mkRes({ findings: [crit] }), questions: [], runnerQuestion: false, nextMessage: null,
                    failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
                {
                    id: 'fix', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2', startCommit: 'same-sha', endCommit: 'same-sha',
                    rounds: 0, turns: 1, attempt: 1, proofs: [{ subject: 'finding', id: 'audit#1:F-1', onStartCommit: 'failed' }],
                    result: mkRes({
                        findings: [{ ...crit, fixed: true }],
                        findingReview: [{ finding: 'audit#1:F-1', status: 'fixed', evidence: 'Claimed fixed.' }],
                    }),
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
            ],
        };
        assert.equal(unresolvedCriticalSubjects({ runId }, 0, list, zeroCommitRun).length, 1, 'zero-commit remediation must NEVER settle a Critical finding as fixed');

        // 3. Two distinct origin-qualified subjects sharing local ID `F-1` across tasks `build` and `other`
        //    must BOTH be accepted by findingReviewProblems without false duplicate rejection!
        const distinctOriginReviews = [
            { finding: `${runId}/0/build#1:finding:F-1`, status: 'disputed' as const, evidence: 'Origin build observation.' },
            { finding: `${runId}/0/other#1:finding:F-1`, status: 'disputed' as const, evidence: 'Origin other observation.' },
        ];
        assert.deepEqual(
            findingReviewProblems(['F-1', 'F-1'], distinctOriginReviews, []),
            [],
            'distinct originating tasks sharing local ID F-1 must not be rejected as duplicate reviews',
        );
        assert.deepEqual(
            findingReviewProblems([`${runId}/0/build#1:finding:F-1`, `${runId}/0/other#1:finding:F-1`], distinctOriginReviews, []),
            [],
            'canonical listed subjects sharing local ID F-1 must match their distinct origin-qualified reviews',
        );
    });

    it('enters durable recovery hold instead of finalizing external merge when live punch list parent dir returns EACCES (AU-9)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a6-au9-xdg-'));
        const root = initMinimalRepo('lad-a6-au9-repo-');
        const liveDir = mkdtempSync(join(tmpdir(), 'lad-a6-au9-live-'));
        process.env['XDG_STATE_HOME'] = xdg;

        try {
            const B = git(root, 'rev-parse', 'develop');
            git(root, 'switch', '--quiet', '--create', 'bugfix/au9-eacces');
            writeFileSync(join(root, 'f.txt'), 'work\n');
            git(root, 'add', 'f.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Add f');
            const H = git(root, 'rev-parse', 'HEAD');
            git(root, 'switch', '--quiet', 'develop');
            git(root, 'merge', '--no-ff', '--quiet', 'bugfix/au9-eacces', '-m', ':twisted_rightwards_arrows: External merge');
            const C = git(root, 'rev-parse', 'HEAD');

            const list: PunchList = {
                schemaVersion: 1, id: 'au9-eacces', kind: 'bugfix', after: 'hold', title: 'AU-9 EACCES', goal: 'Guard live file.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Work.', allowed: 'code', steps: ['Edit.'], outcomes: ['Done.'], checks: ['true'] }],
            };
            const originalText = JSON.stringify(list);
            const originalDigest = createHash('sha256').update(originalText).digest('hex');
            const liveFile = join(liveDir, 'list.json');
            writeFileSync(liveFile, JSON.stringify({ ...list, goal: 'DRIFTED GOAL' }));

            const store = RunStore.reserve(root);
            savePunchListCopy(store.directory, list.id, originalText, 0);
            store.save({
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: liveFile, digest: originalDigest, id: list.id, occurrence: 0,
                    branch: 'bugfix/au9-eacces', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                        failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                    publication: {
                        id: `${store.runId}-0-au9`, revision: 1, run: store.runId, occurrence: 0,
                        baseRef: 'refs/heads/develop', topicRef: 'refs/heads/bugfix/au9-eacces', B, H, C,
                        controls: { list: originalDigest, authority: 'a', policy: 'p', deployment: 'd', inventory: 'i', registry: 'r', environment: 'e', generation: 1 },
                        gate: null, group: null, authorization: null, skip: [], deleteTopic: false, after: 'hold',
                        checkout: null, phase: 'installing', by: 'operator', reason: null, replies: {}, admittedRepairs: [], cleanupDone: false,
                    },
                }],
            });

            // Make parent directory inaccessible (chmod 000 -> EACCES on lstatSync(liveFile)!)
            chmodSync(liveDir, 0o000);
            const lease = requireRepositoryLease(root);
            try {
                const loaded = store.load();
                const rec = await reconcile(
                    lease,
                    { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease },
                    loaded,
                );
                assert.ok(rec.recoveryHold !== null, 'EACCES on live punch-list parent directory must enter durable recoveryHold, not finalize external merge');
                assert.equal(store.load().punchLists[0]!.status, 'held');
            } finally {
                lease.release();
                chmodSync(liveDir, 0o755);
            }
        } finally {
            chmodSync(liveDir, 0o755);
            rmSync(liveDir, { recursive: true, force: true });
            rmSync(root, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('blocks compound actions and purpose infinitives while parking pure risk descriptions mentioning policy mismatch (AU-10)', () => {
        const rare: ReviewFinding = {
            id: 'F-2', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'rare',
            title: 'Retention mismatch F-2', affects: 'operator', trigger: 'rare job', location: 'sample:1', fixed: false,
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
                rounds: 0, turns: 1, attempt: 1, recordedFindings: [{ attempt: 1, turn: 1, finding: rare }],
                result: currentResult, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            }],
        };
        const origin = 'run-a6-au10/0/first#1:finding:F-2';
        const route = (question: string): 'parked' | 'blocking' => {
            const split = partitionRareCriticalQuestions(
                [{ question, options: ['Yes', 'No'], recommendation: null, findingRefs: [origin] }],
                run, currentResult, 'first', { runId: 'run-a6-au10', occurrence: 0, attempt: 1 },
            );

            return split.parked.length === 1 ? 'parked' : 'blocking';
        };

        assert.equal(route('Should we accept F-2 and fix customer billing?'), 'blocking');
        assert.equal(route('Should we accept F-2 to enable automatic customer refunds?'), 'blocking');
        // Unstructured free-form prose fails closed offline; canonical template parks deterministically.
        assert.equal(route('For F-2, should we accept the risk of a retention policy mismatch?'), 'blocking');
        assert.equal(route('Should we accept F-2?'), 'parked');
    });

    it('fails closed when a topic branch is deleted before read-only audit and keeps develop untouched on pre-upgrade inter-task resume (AU-61)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a6-au61-xdg-'));
        const root = initMinimalRepo('lad-a6-au61-repo-');
        process.env['XDG_STATE_HOME'] = xdg;

        try {
            writeFileSync(join(root, 'target.txt'), 'old\n');
            git(root, 'add', 'target.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Add target');
            const B = git(root, 'rev-parse', 'HEAD');

            // Case 1: Topic branch deleted between build and CLOSING_AUDIT -> MUST fail closed with ZERO auditor launches!
            git(root, 'switch', '--quiet', '--create', 'bugfix/au61-missing');
            writeFileSync(join(root, 'target.txt'), 'new\n');
            git(root, 'add', 'target.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: Update target');
            const H1 = git(root, 'rev-parse', 'HEAD');
            git(root, 'switch', '--quiet', 'develop');
            git(root, 'branch', '-D', 'bugfix/au61-missing');

            const list1: PunchList = {
                schemaVersion: 1, id: 'au61-missing', kind: 'bugfix', after: 'hold', title: 'Missing topic', goal: 'Fail closed.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Edit.', allowed: 'code', steps: ['Edit.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Done.'] },
                ],
            };
            const list1Text = JSON.stringify(list1);
            const list1File = join(mkdtempSync(join(tmpdir(), 'lad-a6-au61-l1-')), 'list.json');
            writeFileSync(list1File, list1Text);
            const store1 = RunStore.reserve(root);
            savePunchListCopy(store1.directory, list1.id, list1Text, 0);
            store1.save({
                runId: store1.runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1,
                punchLists: [{
                    file: list1File, digest: createHash('sha256').update(list1Text).digest('hex'), id: list1.id, occurrence: 0,
                    branch: 'bugfix/au61-missing', base: 'develop', after: 'hold', status: 'running', isolatedWorktreeMode: true,
                    tasks: [
                        {
                            id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H1,
                            rounds: 0, turns: 1, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'pending', sessionId: null, startCommit: null, endCommit: null,
                            rounds: 0, turns: 0, attempt: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            });

            let auditLaunches = 0;
            const lease1 = requireRepositoryLease(root);
            try {
                const afterMissing = await drive(store1.load(), {
                    root, config: loadRepositoryConfig(root), store: store1, git: new Git(root),
                    print: () => undefined, interrupted: false, lease: lease1,
                    drivers: {
                        codex: {
                            canEnforceReadOnly: true,
                            async turn() {
                                auditLaunches += 1;

                                return { sessionId: 's-audit', output: null, error: 'must not launch' };
                            },
                        },
                    },
                });
                assert.equal(auditLaunches, 0, 'read-only audit must NEVER launch on old base bytes when topic branch is deleted');
                assert.equal(afterMissing.status, 'failed');
            } finally {
                lease1.release();
            }

            // Case 2: Pre-upgrade A4-style inter-task state (NO `isolatedWorktreeMode` field in state.json,
            // `first` done, `second` pending, `root` cleanly on `develop`) -> `drive()` MUST keep `root`
            // on `develop` throughout AND after `second` completes!
            git(root, 'switch', '--quiet', '--create', 'bugfix/au61-upgrade');
            writeFileSync(join(root, 'target.txt'), 'first-done\n');
            git(root, 'add', 'target.txt');
            git(root, 'commit', '--quiet', '-m', ':sparkles: First task commit');
            const H2 = git(root, 'rev-parse', 'HEAD');
            git(root, 'switch', '--quiet', 'develop');

            const list2: PunchList = {
                schemaVersion: 1, id: 'au61-upgrade', kind: 'bugfix', after: 'hold', title: 'Upgrade inter-task', goal: 'Preserve develop.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'first', title: 'First', mode: 'BUG_FIX', goal: 'First.', allowed: 'code', steps: ['First.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'second', title: 'Second', mode: 'BUG_FIX', goal: 'Second.', allowed: 'code', steps: ['Second.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const list2Text = JSON.stringify(list2);
            const list2File = join(mkdtempSync(join(tmpdir(), 'lad-a6-au61-l2-')), 'list.json');
            writeFileSync(list2File, list2Text);
            const store2 = RunStore.reserve(root);
            savePunchListCopy(store2.directory, list2.id, list2Text, 0);
            store2.save({
                runId: store2.runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1,
                punchLists: [{
                    file: list2File, digest: createHash('sha256').update(list2Text).digest('hex'), id: list2.id, occurrence: 0,
                    branch: 'bugfix/au61-upgrade', base: 'develop', after: 'hold', status: 'running',
                    // Deliberately omit `isolatedWorktreeMode` to match a pre-upgrade A4 saved state!
                    tasks: [
                        {
                            id: 'first', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H2,
                            rounds: 0, turns: 1, attempt: 1, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'second', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null,
                            rounds: 0, turns: 0, attempt: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                            failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            });

            let rootBranchDuringSecond = '';
            let secondCwd = '';
            const steps = Array.from({ length: playbookStepCount('BUG_FIX') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'done' }));
            const lease2 = requireRepositoryLease(root);
            try {
                const afterUpgrade = await drive(store2.load(), {
                    root, config: loadRepositoryConfig(root), store: store2, git: new Git(root),
                    print: () => undefined, interrupted: false, lease: lease2,
                    drivers: {
                        claude: {
                            canEnforceReadOnly: true,
                            async turn({ cwd }) {
                                secondCwd = cwd;
                                rootBranchDuringSecond = git(root, 'branch', '--show-current');
                                writeFileSync(join(cwd, 'target.txt'), 'second-done\n');
                                git(cwd, 'add', 'target.txt');
                                git(cwd, 'commit', '--quiet', '-m', ':sparkles: Second task commit');

                                return {
                                    sessionId: 's2',
                                    output: {
                                        status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps, findings: [],
                                        dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                                        noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                                        story: [], requirementReview: [], walk: [], handoff: null,
                                    },
                                    error: null,
                                };
                            },
                        },
                    },
                });
                assert.equal(afterUpgrade.status, 'held', `expected held after second task, got ${afterUpgrade.status}: ${afterUpgrade.reason}`);
                assert.notEqual(secondCwd, root);
                assert.equal(rootBranchDuringSecond, 'develop', 'root must remain on develop during pre-upgrade inter-task second turn');
                assert.equal(git(root, 'branch', '--show-current'), 'develop', 'root must remain on develop after pre-upgrade inter-task completion');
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

    it('rejects schema-invalid modes/missing outcomes, unknown profiles, pre-skipped tasks, and pre-approved packages in direct extendRun (AU-34)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-a6-au34-'));

        try {
            const roDef = (id: string) => ({
                id, title: id, mode: 'NOTES_REVIEW' as const, goal: 'Review.', allowed: 'read-only' as const,
                steps: ['Review.'], outcomes: ['Reviewed.'],
            });
            const original: PunchList = {
                schemaVersion: 1, id: 'direct-ext', kind: 'chore', after: 'hold', title: 'Direct ext', goal: 'Review.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [roDef('build')],
            };
            const originalText = JSON.stringify(original);
            const originalDigest = createHash('sha256').update(originalText).digest('hex');
            const listFile = join(dir, 'list.json');
            writeFileSync(listFile, originalText);

            const mkTaskRun = (id: string, overrides: Partial<RunState['punchLists'][number]['tasks'][number]> = {}): RunState['punchLists'][number]['tasks'][number] => ({
                id, profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null,
                rounds: 0, turns: 0, attempt: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false, ...overrides,
            });
            const mkRun = (): RunState['punchLists'][number] => ({
                file: listFile, digest: originalDigest, id: 'direct-ext', occurrence: 0,
                branch: 'develop', base: 'develop', after: 'hold', status: 'running',
                tasks: [mkTaskRun('build', { status: 'done', turns: 1, attempt: 1, sessionId: 's1', startCommit: 'a', endCommit: 'a' })],
            });

            // 1. Unknown mode
            const unknownMode = { ...original, tasks: [roDef('build'), { ...roDef('later'), mode: 'NOT_A_MODE' }] };
            const r1 = mkRun();
            assert.throws(() => extendRun(r1, JSON.stringify(unknownMode), [mkTaskRun('later')]), /schema validation/i);
            assert.equal(r1.digest, originalDigest);

            // 2. Missing required outcomes
            const { outcomes: _omitted, ...noOutcomes } = roDef('later');
            const missingOutcomes = { ...original, tasks: [roDef('build'), noOutcomes] };
            const r2 = mkRun();
            assert.throws(() => extendRun(r2, JSON.stringify(missingOutcomes), [mkTaskRun('later')]), /schema validation/i);
            assert.equal(r2.digest, originalDigest);

            // 3. Empty/missing mode
            const { mode: _omittedMode, ...noMode } = roDef('later');
            const emptyMode = { ...original, tasks: [roDef('build'), noMode] };
            const r3 = mkRun();
            assert.throws(() => extendRun(r3, JSON.stringify(emptyMode), [mkTaskRun('later')]), /schema validation/i);
            assert.equal(r3.digest, originalDigest);

            // 4. Unqualified/unknown profile on added TaskRun
            const validChanged = { ...original, tasks: [roDef('build'), roDef('later')] };
            const r4 = mkRun();
            assert.throws(() => extendRun(r4, JSON.stringify(validChanged), [mkTaskRun('later', { profile: 'not-a-qualified-profile' })]), /unknown profile/i);
            assert.equal(r4.digest, originalDigest);

            // 5. Pre-skipped added TaskRun
            const r5 = mkRun();
            assert.throws(() => extendRun(r5, JSON.stringify(validChanged), [mkTaskRun('later', { skipped: 'already checked' })]), /pending and unrun/i);
            assert.equal(r5.digest, originalDigest);

            // 6. Pre-approved packages on added TaskRun
            const r6 = mkRun();
            assert.throws(() => extendRun(r6, JSON.stringify(validChanged), [mkTaskRun('later', { approvedPackages: ['fictional'] })]), /pending and unrun/i);
            assert.equal(r6.digest, originalDigest);

            // Control: valid read-only addition still succeeds!
            const rOk = mkRun();
            extendRun(rOk, JSON.stringify(validChanged), [mkTaskRun('later')]);
            assert.deepEqual(rOk.tasks.map((t) => t.id), ['build', 'later']);
            assert.notEqual(rOk.digest, originalDigest);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('denies proof credit when an untagged parameterized neighbor shares a title prefix with the tagged passing target (AU-12)', async () => {
        const root = initMinimalRepo('lad-a6-au12-');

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
            writeFileSync(join(root, 'tracked.txt'), '[0,1,0]\n');
            mkdirSync(join(root, 'test'), { recursive: true });
            writeFileSync(join(root, 'test', 'money.mjs'), [
                "import test from 'node:test';",
                "import assert from 'node:assert/strict';",
                "import { readFileSync } from 'node:fs';",
                "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                "for (const currency of ['USD', 'EUR']) {",
                '    // [R-7]',
                "    test('rounds amounts' + ' (' + currency + ')', () => assert.equal(v[0], 0));",
                '',
                "    test('rounds amounts with carry' + ' (' + currency + ')', () => assert.equal(v[1], 0));",
                '',
                "    test('counts cents' + ' (' + currency + ')', () => assert.equal(v[2], 0));",
                '}',
            ].join('\n'));
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':test_tube: Add overlapping parameterized currency cases');
            const startCommit = git(root, 'rev-parse', 'HEAD');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au12-overlap');
            writeFileSync(join(root, 'tracked.txt'), '[0,0,0]\n');
            git(root, 'add', 'tracked.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix carry behavior');

            const doc: PunchList = {
                schemaVersion: 1, id: 'au12-overlap', kind: 'bugfix', after: 'hold', title: 'Overlapping prefix proof', goal: 'Require target failure.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                requirements: [{ id: 'R-7', summary: 'Rounds amounts safely.', status: 'covered' }],
                tasks: [{
                    id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Fix.', allowed: 'code',
                    covers: ['R-7'], proveFirst: true, steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'],
                }],
            };
            const res = await proofChecks({
                root, git: new Git(root), config: loadRepositoryConfig(root), punchList: doc, task: doc.tasks[0]!,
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

            assert.ok(res.failures.length > 0, `failing untagged neighbor sharing title prefix must NOT award red proof credit to passing target; got ${JSON.stringify(res)}`);
            assert.equal(res.proofs[0]?.id, 'R-7', `expected R-7 proof record; got ${JSON.stringify(res)}`);
            assert.equal(res.proofs[0]?.onStartCommit, 'passed');

            // Control 1: Genuine target-red on overlapping prefix titles MUST still earn red proof credit!
            git(root, 'switch', '--quiet', 'develop');
            writeFileSync(join(root, 'tracked.txt'), '[1,0,0]\n');
            git(root, 'add', 'tracked.txt');
            git(root, 'commit', '--quiet', '-m', ':test_tube: Make tagged target fail on baseline');
            const targetRedStart = git(root, 'rev-parse', 'HEAD');
            git(root, 'switch', '--quiet', '--create', 'bugfix/au12-target-red');
            writeFileSync(join(root, 'tracked.txt'), '[0,0,0]\n');
            git(root, 'add', 'tracked.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix tagged target');
            const targetRedRes = await proofChecks({
                root, git: new Git(root), config: loadRepositoryConfig(root), punchList: doc, task: doc.tasks[0]!,
                run: {
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null,
                    startCommit: targetRedStart, endCommit: null, rounds: 0, turns: 1, result: null, questions: [],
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
            }, targetRedStart);
            assert.deepEqual(targetRedRes.failures, []);
            assert.equal(targetRedRes.proofs[0]?.onStartCommit, 'failed');

            // Control 2: Template-literal and paren-in-quote parameterized declarations with overlapping prefixes.
            git(root, 'switch', '--quiet', 'develop');
            writeFileSync(join(root, 'tracked.txt'), '[0,1,0]\n');
            writeFileSync(join(root, 'test', 'money.mjs'), [
                "import test from 'node:test';",
                "import assert from 'node:assert/strict';",
                "import { readFileSync } from 'node:fs';",
                "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                "for (const currency of ['USD', 'EUR']) {",
                '    // [R-7]',
                '    test(`rounds amounts (${currency})`, () => assert.equal(v[0], 0));',
                '',
                "    test('rounds amounts with carry (' + currency + ')', () => assert.equal(v[1], 0));",
                '',
                '    test(`counts cents (${currency})`, () => assert.equal(v[2], 0));',
                '}',
            ].join('\n'));
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':test_tube: Use template and paren-in-quote parameterized titles');
            const templateStart = git(root, 'rev-parse', 'HEAD');
            git(root, 'switch', '--quiet', '--create', 'bugfix/au12-template');
            writeFileSync(join(root, 'tracked.txt'), '[0,0,0]\n');
            git(root, 'add', 'tracked.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix carry behavior on template suite');
            const templateRes = await proofChecks({
                root, git: new Git(root), config: loadRepositoryConfig(root), punchList: doc, task: doc.tasks[0]!,
                run: {
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null,
                    startCommit: templateStart, endCommit: null, rounds: 0, turns: 1, result: null, questions: [],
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
            }, templateStart);
            assert.ok(templateRes.failures.length > 0, `template/paren-in-quote neighbor-red must NOT award credit; got ${JSON.stringify(templateRes)}`);
            assert.equal(templateRes.proofs[0]?.onStartCommit, 'passed');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('strictly validates DTD ELEMENT/ATTLIST/ENTITY/NOTATION declarations and accepts XML 1.0 Unicode names (AU-13)', () => {
        const clean = '<testsuite><testcase classname="audit" name="R-1"/></testsuite>';
        const body = '<testsuite><testcase classname="audit" name="R-1"><failure type="AssertionError">expected zero</failure></testcase></testsuite>';

        // 1. All three Expat-invalid DTD declarations from Audit 6 (plus invalid ATTLIST/NOTATION/mixed-content) MUST fail!
        const invalidReports = [
            `<!DOCTYPE testsuite [<!ELEMENT testsuite >]>${body}`,
            `<!DOCTYPE testsuite [<!ELEMENT testsuite (cell|)>]>${body}`,
            `<!DOCTYPE testsuite [<!ELEMENT testsuite (|cell)>]>${body}`,
            `<!DOCTYPE testsuite [<!ELEMENT testsuite (a,b|c)>]>${body}`,
            `<!DOCTYPE testsuite [<!ELEMENT testsuite (#PCDATA|a)>]>${body}`,
            `<!DOCTYPE testsuite [<!ENTITY >]>${body}`,
            `<!DOCTYPE testsuite [<!ENTITY x>]>${body}`,
            `<!DOCTYPE testsuite [<!ATTLIST testsuite id BADTYPE #IMPLIED>]>${body}`,
            `<!DOCTYPE testsuite [<!NOTATION png>]>${body}`,
        ];

        for (const xml of invalidReports) {
            const parsed = parseJUnitReport(xml);

            assert.equal(parsed.valid, false, `malformed DTD declaration must be rejected: ${xml}`);
            const ev = evaluateProofWitness(
                { specDigest: 's', subject: 'requirement', id: 'R-1' },
                { exitCode: 1, reportXml: xml },
                { exitCode: 0, reportXml: clean },
            );

            assert.equal(ev.credited, false, `malformed DTD declaration must earn zero proof credit: ${xml}`);
        }

        // 2. Valid XML 1.0 Unicode names (e.g. `unité="€"`, Unicode PI target) and valid DTD declarations MUST pass!
        const unicodeFailed = '<testsuite unité="€"><testcase classname="audit" name="R-1"><failure type="AssertionError">expected zero</failure></testcase></testsuite>';
        const unicodeClean = '<testsuite unité="€"><testcase classname="audit" name="R-1"/></testsuite>';
        const validDtd = [
            `<!DOCTYPE testsuite [<!ELEMENT testsuite ANY>]>${body}`,
            `<!DOCTYPE testsuite [<!ELEMENT testsuite (testcase+)><!ATTLIST testsuite id ID #IMPLIED mode (a|b) "a"><!ENTITY ver "1.0"><!NOTATION svg PUBLIC "svg-pub">]>${body}`,
            `<!DOCTYPE testsuite [<!ELEMENT testsuite (#PCDATA | testcase)*>]>${body}`,
            `<!DOCTYPE testsuite [<?résumé accepted?>]>${body}`,
        ];

        assert.equal(parseJUnitReport(unicodeFailed).valid, true, 'valid XML 1.0 Unicode attribute name must be accepted');
        const unicodeEval = evaluateProofWitness(
            { specDigest: 's', subject: 'requirement', id: 'R-1' },
            { exitCode: 1, reportXml: unicodeFailed },
            { exitCode: 0, reportXml: unicodeClean },
        );
        assert.equal(unicodeEval.credited, true);

        for (const xml of validDtd) {
            assert.equal(parseJUnitReport(xml).valid, false, `DOCTYPE/DTD declarations are strictly rejected in hardened JUnit parser: ${xml}`);
        }
    });

    it('enforces directory segment boundaries for double-star globs and rejects out-of-scope paths before running gates', async () => {
        // Direct segment-boundary checks for `**/`, `/**/`, and `/**`.
        assert.equal(matchesPathPattern('src/**/app?', 'src/app1'), true);
        assert.equal(matchesPathPattern('src/**/app?', 'src/x/app1'), true);
        assert.equal(matchesPathPattern('src/**/app?', 'src/a/b/app1'), true);
        assert.equal(matchesPathPattern('src/**/app?', 'src/myapp1'), false, 'src/**/app? must NOT match src/myapp1 without a segment boundary');
        assert.equal(matchesPathPattern('src/**/app?', 'src/x/myapp1'), false);
        assert.equal(matchesPathPattern('**/app?', 'app1'), true);
        assert.equal(matchesPathPattern('**/app?', 'src/app1'), true);
        assert.equal(matchesPathPattern('**/app?', 'myapp1'), false);
        assert.equal(matchesPathPattern('app?.md', 'app1.md'), true);
        assert.equal(matchesPathPattern('app?.md', 'app/a.md'), false);

        // Production verifyTask check: out-of-scope `src/myapp1` against `src/**/app?` MUST fail cheap with zero gate calls!
        const root = initMinimalRepo('lad-a6-globstar-');

        try {
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                gate: ['full-gate'],
                defaultProfile: 'anthropic-opus-5.5',
            }));
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Base');
            const startCommit = git(root, 'rev-parse', 'HEAD');

            git(root, 'switch', '--quiet', '--create', 'bugfix/globstar-scope');
            mkdirSync(join(root, 'src'), { recursive: true });
            writeFileSync(join(root, 'src', 'myapp1'), 'outside scope\n');
            git(root, 'add', 'src/myapp1');
            git(root, 'commit', '--quiet', '-m', ':bug: Edit out-of-scope src/myapp1');

            const calls: string[] = [];
            const doc: PunchList = {
                schemaVersion: 1, id: 'globstar-scope', kind: 'bugfix', after: 'hold', title: 'Globstar scope', goal: 'Enforce scope.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{
                    id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Fix.', allowed: 'code',
                    inScope: ['src/**/app?'], proveFirst: false, steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['focused-check'],
                }],
            };
            const verdict = await verifyTask({
                root, git: new Git(root), config: loadRepositoryConfig(root), punchList: doc, task: doc.tasks[0]!,
                run: {
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null,
                    startCommit, endCommit: null, rounds: 0, turns: 1, result: null, questions: [],
                    runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [],
                    pendingApproval: [], reverify: false,
                },
                result: {
                    status: 'done', summary: 'Done.', questions: [], guidanceUsed: [],
                    steps: Array.from({ length: playbookStepCount('BUG_FIX') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'ok' })),
                    findings: [], dependenciesAdded: [], commitMessage: null, commits: [], decisions: [],
                    domainChecks: [], noChange: null, notes: [], noteReview: [], findingReview: [],
                    coverage: [], brief: [], story: [], requirementReview: [], walk: [], handoff: null,
                },
                log: () => undefined,
                runCommand: async (command) => {
                    calls.push(command);

                    return { exitCode: 0, stdout: '', stderr: '', output: '', truncated: false, timedOut: false, signal: null, cleanupConfirmed: true, invocationId: 'globstar' };
                },
            });

            assert.equal(calls.length, 0, `out-of-scope src/myapp1 must be rejected before any gate command runs; ran ${JSON.stringify(calls)}`);
            assert.ok(verdict.failures.some((f) => f.includes('outside inScope') && f.includes('src/myapp1')));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('prevents bare-key dismissal transfer when an original colliding archive goes offline and preserves historic qualified canonical keys (AU-37)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a6-au37-xdg-'));
        const swapRepo = initMinimalRepo('lad-a6-au37-swap-');
        const mixedRepo = initMinimalRepo('lad-a6-au37-mixed-');
        const wtA = join(mkdtempSync(join(tmpdir(), 'lad-a6-au37-wta-')), 'wt-a');
        const wtB = join(mkdtempSync(join(tmpdir(), 'lad-a6-au37-wtb-')), 'wt-b');
        const wtMixed = join(mkdtempSync(join(tmpdir(), 'lad-a6-au37-wtm-')), 'wt-m');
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
                branch: 'feature/same', base: 'develop', after: 'merge', status: 'merged',
                tasks: [{
                    id: 'review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                    rounds: 0, turns: 1, attempt: 1, result: { ...emptyRes, notes: [noteText] }, questions: [],
                    runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                }],
            }],
        });

        try {
            const runId = '20261118-120000';

            // Part 1 (Swap): Original linked archive A dismissed under bare key -> colliding archive B added ->
            // Archive A moved offline -> Archive B MUST remain offered with empty history and ambiguousLegacy=true!
            git(swapRepo, 'worktree', 'add', '--quiet', '-b', 'feature/wt-a', wtA, 'develop');
            git(swapRepo, 'worktree', 'add', '--quiet', '-b', 'feature/wt-b', wtB, 'develop');

            const dirA = join(checkoutStateDirectory(wtA), runId);
            const dirB = join(checkoutStateDirectory(wtB), runId);
            const offlineRoot = mkdtempSync(join(tmpdir(), 'lad-a6-au37-offline-'));
            const offlineA = join(offlineRoot, runId);
            mkdirSync(dirA, { recursive: true });
            writeFileSync(join(dirA, 'state.json'), JSON.stringify(mkState(runId, wtA, 'Original A')));
            recordDecision(swapRepo, { at: '2026-11-18T12:00:00.000Z', kind: 'dismissed', reason: 'only Original A', keys: [`${runId}/same/review/R-1`] });

            const step1 = readLedger(swapRepo);
            assert.equal(step1.length, 1);
            assert.equal(step1[0]!.status, 'dismissed');

            mkdirSync(dirB, { recursive: true });
            writeFileSync(join(dirB, 'state.json'), JSON.stringify(mkState(runId, wtB, 'Different B')));

            const step2 = readLedger(swapRepo);
            assert.equal(step2.length, 2);
            assert.ok(step2.every((row) => row.status === 'offered' && row.history.length === 0 && row.ambiguousLegacy === true));

            // Move original Archive A offline (outside discovered state directories).
            renameSync(dirA, offlineA);
            const step3 = readLedger(swapRepo);
            assert.equal(step3.length, 1);
            assert.equal(step3[0]!.text, 'Different B');
            assert.equal(step3[0]!.status, 'offered', 'taking Original A offline must NEVER transfer its bare dismissal to Different B');
            assert.deepEqual(step3[0]!.history, []);
            assert.equal(step3[0]!.ambiguousLegacy, true);

            // Restore Original A: collision remains visibly ambiguous for both archives.
            renameSync(offlineA, dirA);
            rmSync(offlineRoot, { recursive: true, force: true });
            const step4 = readLedger(swapRepo);
            assert.equal(step4.length, 2);
            assert.ok(step4.every((row) => row.status === 'offered' && row.history.length === 0 && row.ambiguousLegacy === true));

            // Part 2 (Mixed): Canonical archive + same-ID linked archive where earlier version dismissed
            // Canonical under its physical `@<dirHash8>` key -> Canonical MUST preserve its dismissal!
            git(mixedRepo, 'worktree', 'add', '--quiet', '-b', 'feature/wt-m', wtMixed, 'develop');
            const canonicalDir = join(repositoryStateDirectory(mixedRepo), runId);
            const linkedDir = join(checkoutStateDirectory(wtMixed), runId);
            mkdirSync(canonicalDir, { recursive: true });
            mkdirSync(linkedDir, { recursive: true });
            writeFileSync(join(canonicalDir, 'state.json'), JSON.stringify(mkState(runId, mixedRepo, 'Canonical')));
            writeFileSync(join(linkedDir, 'state.json'), JSON.stringify(mkState(runId, wtMixed, 'Linked')));

            const canonicalHash = createHash('sha256').update(realpathSync(canonicalDir)).digest('hex').slice(0, 8);
            recordDecision(mixedRepo, {
                at: '2026-11-18T12:00:00.000Z',
                kind: 'dismissed',
                reason: 'historic qualified canonical only',
                keys: [`${runId}@${canonicalHash}/same/review/R-1`],
            });

            const mixedRows = readLedger(mixedRepo);
            const canonicalRow = mixedRows.find((r) => r.text === 'Canonical');
            const linkedRow = mixedRows.find((r) => r.text === 'Linked');
            assert.equal(canonicalRow?.status, 'dismissed', 'canonical archive must preserve its historic @<dirHash8>-qualified dismissal');
            assert.equal(canonicalRow?.history.length, 1);
            assert.equal(linkedRow?.status, 'offered', 'linked sibling archive must NOT inherit canonical archive qualified dismissal');
            assert.deepEqual(linkedRow?.history, []);
        } finally {
            rmSync(swapRepo, { recursive: true, force: true });
            rmSync(mixedRepo, { recursive: true, force: true });
            rmSync(wtA, { recursive: true, force: true });
            rmSync(wtB, { recursive: true, force: true });
            rmSync(wtMixed, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('preserves historic archive-qualified first-attempt finding dismissals across #a1 upgrade without leaking to attempt 2 (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a6-au38-xdg-'));
        const root = initMinimalRepo('lad-a6-au38-repo-');
        const wtLeft = join(mkdtempSync(join(tmpdir(), 'lad-a6-au38-left-')), 'wt-left');
        const wtRight = join(mkdtempSync(join(tmpdir(), 'lad-a6-au38-right-')), 'wt-right');
        process.env['XDG_STATE_HOME'] = xdg;

        const emptyRes: TaskResult = {
            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };

        try {
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/wt-left', wtLeft, 'develop');
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/wt-right', wtRight, 'develop');

            const runId = '20261118-120000';
            const leftDir = join(checkoutStateDirectory(wtLeft), runId);
            const rightDir = join(checkoutStateDirectory(wtRight), runId);
            mkdirSync(leftDir, { recursive: true });
            mkdirSync(rightDir, { recursive: true });

            const leftList: PunchList = {
                schemaVersion: 1, id: 'audit-left', kind: 'bugfix', title: 'Left', goal: 'Audit.', after: 'hold',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'review', title: 'Review', mode: 'CLOSING_AUDIT', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Done.'] }],
            };
            const rightList: PunchList = {
                schemaVersion: 1, id: 'audit-right', kind: 'bugfix', title: 'Right', goal: 'Audit.', after: 'hold',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'review', title: 'Review', mode: 'CLOSING_AUDIT', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Done.'] },
                    { id: 'fix', title: 'Fix', mode: 'REMEDIATION', goal: 'Fix.', allowed: 'code', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const leftListText = JSON.stringify(leftList);
            const rightListText = JSON.stringify(rightList);
            const leftDigest = createHash('sha256').update(leftListText).digest('hex');
            const rightDigest = createHash('sha256').update(rightListText).digest('hex');
            savePunchListCopy(leftDir, 'audit-left', leftListText, 0);
            savePunchListCopy(rightDir, 'audit-right', rightListText, 0);

            const mkFinding = (title: string): ReviewFinding => ({
                id: 'F-1', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'rare',
                title, affects: 'billing', trigger: 'edge case', location: 'src/a.ts:1', fixed: false,
            });

            writeFileSync(join(leftDir, 'state.json'), JSON.stringify({
                runId, repository: wtLeft, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null, revision: 1,
                punchLists: [{
                    file: '/left.json', digest: leftDigest, id: 'audit-left', occurrence: 0,
                    branch: 'bugfix/left', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'review', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'a',
                        rounds: 0, turns: 1, attempt: 1,
                        recordedFindings: [{ attempt: 1, turn: 1, finding: mkFinding('Critical Left A1') }],
                        result: { ...emptyRes, findings: [mkFinding('Critical Left A1')] },
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                        approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            }));

            writeFileSync(join(rightDir, 'state.json'), JSON.stringify({
                runId, repository: wtRight, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null, revision: 1,
                punchLists: [{
                    file: '/right.json', digest: rightDigest, id: 'audit-right', occurrence: 0,
                    branch: 'bugfix/right', base: 'develop', after: 'hold', status: 'held',
                    tasks: [
                        {
                            id: 'review', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's2', startCommit: 'a', endCommit: 'a',
                            rounds: 1, turns: 2, attempt: 2,
                            recordedFindings: [
                                { attempt: 1, turn: 1, finding: mkFinding('Critical Right A1') },
                                { attempt: 2, turn: 2, finding: mkFinding('Critical Right A2') },
                            ],
                            result: { ...emptyRes, findings: [mkFinding('Critical Right A2')] },
                            questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                            approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                        {
                            id: 'fix', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's3', startCommit: 'a', endCommit: 'a',
                            rounds: 0, turns: 1, attempt: 1,
                            result: { ...emptyRes, findingReview: [{ finding: 'review#1:F-1', status: 'disputed', evidence: 'attempt 1 false positive' }] },
                            questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                            approvedPackages: [], pendingApproval: [], reverify: false,
                        },
                    ],
                }],
            }));

            const leftHash = createHash('sha256').update(realpathSync(leftDir)).digest('hex').slice(0, 8);
            const rightHash = createHash('sha256').update(realpathSync(rightDir)).digest('hex').slice(0, 8);

            // Historic ed64e8c qualified first-attempt dismissal (no `#a1` suffix) on Left, PLUS a qualified
            // pre-`#a1` flat dismissal on Right (which MUST NOT leak onto Right's attempt 2!).
            recordDecision(root, {
                at: '2026-11-18T12:00:00.000Z',
                kind: 'dismissed',
                reason: 'historic qualified Left A1',
                keys: [`${runId}@${leftHash}/audit-left/review/F-1`],
            });
            recordDecision(root, {
                at: '2026-11-18T12:00:01.000Z',
                kind: 'dismissed',
                reason: 'historic qualified Right A1 only',
                keys: [`${runId}@${rightHash}/audit-right/review/F-1`],
            });

            const rows = readLedger(root);
            const leftRow = rows.find((r) => r.text === 'Critical Left A1');
            const rightRow = rows.find((r) => r.text === 'Critical Right A2');

            assert.equal(leftRow?.key, `${runId}@${leftHash}/audit-left/review/F-1#a1`);
            assert.equal(leftRow?.status, 'dismissed', 'qualified pre-#a1 first-attempt dismissal must survive upgrade on sole-attempt archive');
            assert.equal(leftRow?.history.length, 1);

            assert.equal(rightRow?.key, `${runId}@${rightHash}/audit-right/review/F-1#a2`);
            assert.equal(rightRow?.status, 'judge', 'qualified pre-#a1 flat dismissal must NEVER leak onto attempt 2');
            assert.deepEqual(rightRow?.history, []);
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(wtLeft, { recursive: true, force: true });
            rmSync(wtRight, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('orders legacy per-XDG decisions before equal-instant repository decisions across UTC-equivalent ISO timestamp formats (AU-63)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdgA = mkdtempSync(join(tmpdir(), 'lad-a6-au63-xdga-'));
        const xdgB = mkdtempSync(join(tmpdir(), 'lad-a6-au63-xdgb-'));
        const root = initMinimalRepo('lad-a6-au63-repo-');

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
                runId: store.runId, repository: root, createdAt: '2026-11-18T12:00:00Z', status: 'done', reason: null, revision: 1,
                punchLists: [{
                    file: '/review.json', digest: 'd', id: 'review', occurrence: 0,
                    branch: 'bugfix/review', base: 'develop', after: 'merge', status: 'merged',
                    tasks: [{
                        id: 'review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                        rounds: 0, turns: 1, attempt: 1, result: { ...emptyRes, notes: ['Legacy event order'] }, questions: [],
                        runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            });

            const key = `${store.runId}/review/review/R-1`;
            // Historical legacy per-XDG stream writes `Z` (without `.000`), while newer repo stream writes `.000Z`!
            const legacyLedger = join(repositoryStateDirectory(root), 'ledger.jsonl');
            mkdirSync(repositoryStateDirectory(root), { recursive: true });
            writeFileSync(legacyLedger, `${JSON.stringify({ at: '2026-11-18T12:00:00Z', kind: 'dismissed', reason: 'historical XDG dismissal', keys: [key] })}\n`);

            process.env['XDG_STATE_HOME'] = xdgB;
            recordDecision(root, { at: '2026-11-18T12:00:00.000Z', kind: 'restored', keys: [key] });

            const inB = readLedger(root);
            assert.equal(inB.length, 1);
            assert.deepEqual(inB[0]!.history.map((h) => h.kind), ['dismissed', 'restored'], 'equal-instant legacy Z dismissal must precede repo .000Z restore in XDG B');
            assert.equal(inB[0]!.status, 'offered');

            process.env['XDG_STATE_HOME'] = xdgA;
            const inA = readLedger(root);
            assert.equal(inA.length, 1);
            assert.deepEqual(inA[0]!.history.map((h) => h.kind), ['dismissed', 'restored'], 'equal-instant order must stay invariant in XDG A');
            assert.equal(inA[0]!.status, 'offered');
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(xdgA, { recursive: true, force: true });
            rmSync(xdgB, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('attributes inFixOf per blamed task commit when two review tasks reuse the same local finding ID', () => {
        const root = initMinimalRepo('lad-a6-origins-');

        try {
            writeFileSync(join(root, 'left.txt'), 'base-left\n');
            writeFileSync(join(root, 'right.txt'), 'base-right\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Base files');
            const base = git(root, 'rev-parse', 'HEAD');

            writeFileSync(join(root, 'left.txt'), 'fixed-left\n');
            git(root, 'add', 'left.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix left behavior (F-1)');
            const firstFixSha = git(root, 'rev-parse', 'HEAD');

            writeFileSync(join(root, 'right.txt'), 'fixed-right\n');
            git(root, 'add', 'right.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix right behavior (F-1)');
            const secondFixSha = git(root, 'rev-parse', 'HEAD');

            const emptyRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const punchList: PunchList = {
                schemaVersion: 1, id: 'origins-collide', kind: 'bugfix', after: 'hold',
                title: 'Colliding local IDs', goal: 'Preserve per-task fix attribution.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'first-review', title: 'First review', mode: 'REVIEW_AND_FIX', goal: 'Review left.', allowed: 'code', steps: ['Review.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'later-review', title: 'Later review', mode: 'REVIEW_AND_FIX', goal: 'Review right.', allowed: 'code', steps: ['Review.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Done.'] },
                ],
            };
            const mkFixedFinding = (loc: string): ReviewFinding => ({
                id: 'F-1', lens: 'EXECUTION_PATH', confidence: 'confirmed', severity: 'high', likelihood: 'routine',
                title: 'Local finding', location: loc, fixed: true, proofTest: 'test',
            });
            const run = {
                file: '/list.json', digest: 'd', id: 'origins-collide', occurrence: 0,
                branch: 'bugfix/origins-collide', base: 'develop', after: 'hold', status: 'running',
                tasks: [
                    {
                        id: 'first-review', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's1',
                        startCommit: base, endCommit: firstFixSha, rounds: 0, turns: 1, attempt: 1,
                        result: { ...emptyRes, findings: [mkFixedFinding('left.txt:1')] },
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                        approvedPackages: [], pendingApproval: [], reverify: false,
                    },
                    {
                        id: 'later-review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2',
                        startCommit: firstFixSha, endCommit: secondFixSha, rounds: 0, turns: 1, attempt: 1,
                        result: { ...emptyRes, findings: [mkFixedFinding('right.txt:1')] },
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                        approvedPackages: [], pendingApproval: [], reverify: false,
                    },
                    {
                        id: 'audit', profile: 'google-gemini-4-neon', status: 'running', sessionId: null,
                        startCommit: secondFixSha, endCommit: null, rounds: 0, turns: 1, attempt: 1,
                        result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                        approvedPackages: [], pendingApproval: [], reverify: false,
                    },
                ],
            } as RunState['punchLists'][number];

            const observed = findingOrigins(new Git(root), punchList, run, 'audit', [{
                id: 'A-1', lens: 'EXECUTION_PATH', confidence: 'confirmed', severity: 'high', likelihood: 'routine',
                title: 'Regression on left line', location: 'left.txt:1', fixed: false,
            }], secondFixSha);

            assert.equal(observed.length, 1);
            assert.equal(observed[0]!.commit, firstFixSha);
            assert.equal(observed[0]!.introducedBy, 'first-review');
            assert.deepEqual(observed[0]!.inFixOf, ['F-1'], 'later-review reusing local ID F-1 must NOT erase first-review fix attribution');
            assert.deepEqual(observed[0]!.missedBy, [], 'defect inside first-review fix commit must NOT be misattributed as missedBy later-review');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
