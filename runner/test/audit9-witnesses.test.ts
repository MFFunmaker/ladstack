import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseJUnitReport, proofChecks } from '../src/checks.ts';
import { planRun } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { extendRun, savePunchListCopy } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import { readLedger, recordDecision } from '../src/ledger.ts';
import { findingOrigins, originChain } from '../src/origins.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import { tailSection } from '../src/prompt.ts';
import { publish } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard } from '../src/report.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { partitionRareCriticalQuestions } from '../src/run.ts';
import { checkoutStateDirectory, readRepositoryActivePointer, readRepositoryKnownRoots, RunStore } from '../src/state.ts';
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

describe('Closing Audit 9 independent witnesses', () => {
    it('prevents stale git-config active pointers from resurrecting completed offline legacy owners after switching to info fallback (AU-26)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a9-au26-'));

        try {
            const planFile = join(workDir, 'valid.json');
            writeFileSync(planFile, JSON.stringify({
                schemaVersion: 1, id: 'review', kind: 'chore', after: 'hold', title: 'Review',
                goal: 'Each note has a verdict.', authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{ id: 'read', title: 'Review notes', mode: 'NOTES_REVIEW', goal: 'Review.', allowed: 'read-only', steps: ['Review.'], outcomes: ['Done.'] }],
            }));

            for (const order of [[0, 1, 2], [2, 0, 1]]) {
                const root = initMinimalRepo('lad-a9-au26-repo-');
                const adminDir = join(root, '.git', 'lad');
                const configLock = join(root, '.git', 'config.lock');
                const ids = ['20250101-010101', '20250202-020202', '20250303-030303'];
                const items = ids.map((id, i) => {
                    const wt = join(workDir, `wt-${order.join('')}-${i}`);
                    const vol = join(workDir, `vol-${order.join('')}-${i}`);

                    mkdirSync(vol, { recursive: true });
                    git(root, 'worktree', 'add', '-q', '--detach', wt);
                    process.env['XDG_STATE_HOME'] = vol;

                    const base = checkoutStateDirectory(wt);
                    const data: RunState = {
                        runId: id, repository: wt, status: 'held', createdAt: `2025-0${i + 1}-12T00:00:00.000Z`,
                        reason: null, punchLists: [],
                    };

                    mkdirSync(join(base, id), { recursive: true });
                    writeFileSync(join(base, id, 'state.json'), JSON.stringify(data));
                    writeFileSync(join(base, 'current'), id);

                    return { id, vol, base, data };
                });

                try {
                    // Phase 1: `.git/lad` is read-only (`0555`), `.git/config` is writable — Tier 2 stores all 3 owners.
                    mkdirSync(adminDir, { recursive: true });
                    chmodSync(adminDir, 0o555);

                    const observe = () => ({
                        unfinished: RunStore.unfinished(root).map((entry) => entry.store.runId).sort(),
                        admitted: planRun(root, [planFile]).punchLists.length,
                        pointer: readRepositoryActivePointer(root)?.runId ?? null,
                    });

                    for (const index of order) {
                        process.env['XDG_STATE_HOME'] = items[index]!.vol;
                        observe();
                    }

                    // Phase 2: `.git/config.lock` becomes contended — subsequent updates fall through to Tier 3 (`info`).
                    writeFileSync(configLock, 'foreign lock');

                    for (const item of items.slice(1)) {
                        renameSync(item.vol, `${item.vol}-off`);
                    }

                    process.env['XDG_STATE_HOME'] = join(workDir, `cold-${order.join('')}`);
                    assert.deepEqual(observe().unfinished, ids);
                    assert.equal(observe().admitted, 0);

                    for (const [i, item] of items.entries()) {
                        if (i > 0) renameSync(`${item.vol}-off`, item.vol);

                        const store = new RunStore(root, item.id, item.base, { create: false, activateOnFirstSave: false });

                        store.save({ ...item.data, status: 'done' });
                        assert.deepEqual(observe().unfinished, ids.slice(i + 1), `order=${order.join(',')} after completing owner ${i}`);
                        assert.equal(observe().admitted, i === items.length - 1 ? 1 : 0);

                        renameSync(item.vol, `${item.vol}-off`);
                        assert.deepEqual(observe().unfinished, ids.slice(i + 1), `order=${order.join(',')} after owner ${i} went offline`);
                        assert.equal(observe().admitted, i === items.length - 1 ? 1 : 0);
                    }

                    // Phase 3: Contention clears; stale Tier 2 git-config must STILL not block admission.
                    assert.equal(readFileSync(configLock, 'utf8'), 'foreign lock');
                    rmSync(configLock, { force: true });
                    chmodSync(adminDir, 0o755);
                    process.env['XDG_STATE_HOME'] = join(workDir, `after-unlock-${order.join('')}`);

                    const afterUnlock = observe();

                    assert.deepEqual(afterUnlock.unfinished, []);
                    assert.equal(afterUnlock.admitted, 1);
                } finally {
                    try { chmodSync(adminDir, 0o755); } catch { /* ignore */ }
                    rmSync(configLock, { force: true });
                    rmSync(root, { recursive: true, force: true });
                }
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('invalidates cached gate receipts on mode-only drift of mixed tracked and ignored dependency ancestor directories under vendor and node_modules (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a9-au11-'));

        try {
            process.env['XDG_STATE_HOME'] = join(workDir, 'xdg');

            for (const depRoot of ['vendor', 'node_modules'] as const) {
                const pkg = `${depRoot}/package`;
                const sub = `${pkg}/ignored`;
                const exe = `${sub}/run`;
                const gateCmd = `test "$(stat -c %a ${pkg})" = 750 && test "$(stat -c %a ${sub})" = 500 && test "$(stat -c %a ${exe})" = 700 && ${exe}`;
                const root = mkdtempSync(join(tmpdir(), `lad-a9-au11-${depRoot}-`));

                try {
                    git(root, 'init', '--quiet', '--initial-branch=develop');
                    git(root, 'config', 'user.email', 'test@example.com');
                    git(root, 'config', 'user.name', 'Test');
                    writeFileSync(join(root, '.gitignore'), `${depRoot}/\n`);
                    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                        gate: [gateCmd],
                        defaultProfile: 'anthropic-opus-5.5',
                    }));
                    mkdirSync(join(root, pkg), { recursive: true });
                    writeFileSync(join(root, pkg, 'built-in.txt'), 'v1\n');
                    writeFileSync(join(root, 'tracked.txt'), 'base\n');
                    git(root, 'add', '.gitignore', 'ladstack.json', 'tracked.txt');
                    git(root, 'add', '-f', `${pkg}/built-in.txt`);
                    git(root, 'commit', '--quiet', '-m', ':tada: Base');

                    const baseOid = git(root, 'rev-parse', 'HEAD');
                    git(root, 'switch', '--quiet', '--create', 'bugfix/mixed-mode');
                    writeFileSync(join(root, 'tracked.txt'), 'candidate\n');
                    git(root, 'add', 'tracked.txt');
                    git(root, 'commit', '--quiet', '-m', ':bug: Update tracked');
                    const headOid = git(root, 'rev-parse', 'HEAD');
                    git(root, 'switch', '--quiet', 'develop');

                    mkdirSync(join(root, sub), { recursive: true });
                    writeFileSync(join(root, exe), '#!/bin/sh\nexit 0\n');
                    chmodSync(join(root, exe), 0o700);
                    chmodSync(join(root, sub), 0o500);
                    chmodSync(join(root, pkg), 0o750);

                    const doc: PunchList = {
                        schemaVersion: 1, id: `cached-${depRoot}`, kind: 'bugfix', after: 'hold', title: 'Mixed mode',
                        goal: 'Invalidate cached gate on mixed dir mode drift.',
                        authority: [{ path: 'ladstack.json', governs: 'config' }],
                        tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Build.', steps: ['Build.'], outcomes: ['Done.'] }],
                    };
                    const listFile = join(workDir, `list-${depRoot}.json`);
                    const text = JSON.stringify(doc);
                    writeFileSync(listFile, text);

                    const store = RunStore.reserve(root);
                    const digest = createHash('sha256').update(text).digest('hex');
                    savePunchListCopy(store.directory, doc.id, text, 0);
                    const state: RunState = {
                        runId: store.runId, repository: root, createdAt: '2026-11-27T00:00:00.000Z',
                        status: 'held', reason: null, revision: 1,
                        punchLists: [{
                            file: listFile, digest, id: doc.id, occurrence: 0,
                            branch: 'bugfix/mixed-mode', base: 'develop', after: 'hold', status: 'held',
                            tasks: [{
                                id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1',
                                startCommit: baseOid, endCommit: headOid, rounds: 0, turns: 1, attempt: 1,
                                result: {
                                    status: 'done', summary: 'Done.', steps: [], guidanceUsed: [], findings: [],
                                    questions: [], notes: [], dependenciesAdded: [], commitMessage: null, noChange: null,
                                },
                                questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                                approvedPackages: [], pendingApproval: [], reverify: false,
                            }],
                        }],
                    };
                    store.save(state);

                    const ctx = { root, store, git: new Git(root), config: loadRepositoryConfig(root), interrupted: false, print: () => {} };
                    const lease = requireRepositoryLease(root);

                    try {
                        // Step 1: Enter decision phase with a passing gate receipt at `0750`.
                        const subject = {
                            subject: [[store.runId, 0, 'build', 1], 'finding', 'F-1'] as const,
                            subjectKey: `${store.runId}/0/build#1:finding:F-1`,
                            task: 'build', findingId: 'F-1', severity: 'critical' as const, likelihood: 'rare' as const,
                            title: 'Rare issue', location: 'tracked.txt:1', affects: 'operator', trigger: 'rare',
                            consequence: 'operator', evidence: 'tracked.txt:1', disputed: false,
                            status: 'open' as const, choices: ['Accept', 'Fix'] as const,
                        };
                        const s1 = store.load();
                        const first = await publish(lease, ctx, {
                            state: s1, run: s1.punchLists[0]!, occurrence: 0, punchList: doc,
                            by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [subject],
                        });

                        assert.equal(first.outcome, 'held-decision', `${depRoot}: initial gate at 0750 must pass and enter decision phase`);
                        assert.equal(git(root, 'rev-parse', 'develop'), baseOid);

                        // Step 2: Mutate ONLY the mixed tracked+ignored ancestor directory mode (`0750` -> `0700`).
                        chmodSync(join(root, pkg), 0o700);

                        const loaded = store.load();
                        const decision = loaded.punchLists[0]!.pendingCritical!;
                        const second = await publish(lease, ctx, {
                            state: loaded, run: loaded.punchLists[0]!, occurrence: 0, punchList: doc,
                            by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [subject],
                            reply: {
                                requestId: `accept-${depRoot}`,
                                run: decision.run, occurrence: decision.occurrence,
                                revision: decision.revision, group: decision.group,
                                decisions: [{ subject: decision.subjects[0]!.subject, choice: 'Accept', reason: 'Accept risk' }],
                            },
                        });

                        assert.equal(second.outcome, 'gate-failed', `${depRoot}: mixed ancestor mode drift 0750->0700 MUST invalidate cached receipt and fail fresh gate`);
                        assert.equal(git(root, 'rev-parse', 'develop'), baseOid, `${depRoot}: develop must remain untouched at B`);
                        assert.equal(git(root, 'for-each-ref', '--format=%(objectname)', 'refs/lad/receipts'), '', `${depRoot}: no publication receipt may be issued`);
                    } finally {
                        lease.release();
                    }
                } finally {
                    try { chmodSync(join(root, sub), 0o700); } catch { /* ignore */ }
                    try { chmodSync(join(root, pkg), 0o700); } catch { /* ignore */ }
                    rmSync(root, { recursive: true, force: true });
                }
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('blocks release, approved-exception, change-board, and production-deployment riders while still parking pure runtime trigger clauses (AU-10)', () => {
        const run: PunchListRun = {
            occurrence: 0,
            file: '/tmp/list.json',
            digest: 'abc',
            id: 'runtime',
            branch: 'bugfix/runtime',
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
                title: 'Boundary correctness F-2',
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
        const route = (ask: string): 'parked' | 'blocking' => {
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

            return split.parked.length === 1 && split.blocking.length === 0 ? 'parked' : 'blocking';
        };

        // Unstructured free-form English prose fails closed offline; canonical template parks deterministically.
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications after a retry times out?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications before the cache expires?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications until the lease expires?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications while retrying a slow request?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications after a worker restarts?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications under concurrent load?'), 'blocking');
        assert.equal(route('For F-2, should we accept or fix it?'), 'parked');

        // Release, governance, exception, change-board, and deployment riders MUST block immediately.
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications after the team approves?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications before the release?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications under an approved exception?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications after the change board signs off?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications until production deployment?'), 'blocking');
        assert.equal(route('For F-2, should we accept the risk of duplicate notifications after a retry times out before the release?'), 'blocking');
    });

    it('never borrows another repository readFirst files when two repositories share an external punch list during implicit extendRun (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a9-au34-'));

        try {
            const sharedXdg = join(workDir, 'common-state');
            process.env['XDG_STATE_HOME'] = sharedXdg;

            const baseList: PunchList = {
                schemaVersion: 1,
                id: 'same',
                kind: 'bugfix',
                after: 'hold',
                title: 'Shared external list',
                goal: 'Validate against the owning repository only.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{
                    id: 'build', title: 'Review', mode: 'NOTES_REVIEW', allowed: 'read-only',
                    goal: 'Review.', steps: ['Review.'], outcomes: ['Done.'],
                }],
            };
            const sharedFile = join(workDir, 'shared-list.json');
            const baseText = JSON.stringify(baseList);
            const baseDigest = createHash('sha256').update(baseText).digest('hex');
            writeFileSync(sharedFile, baseText);

            const mkFixture = (label: string) => {
                const root = initMinimalRepo(`lad-a9-au34-${label}-`);
                writeFileSync(join(root, 'repo-id.txt'), `${label}\n`);
                git(root, 'add', 'repo-id.txt');
                git(root, 'commit', '--quiet', '-m', `:wrench: Identify ${label}`);
                const head = git(root, 'rev-parse', 'HEAD');
                const store = RunStore.reserve(root);
                const run: PunchListRun = {
                    file: sharedFile, digest: baseDigest, id: 'same', occurrence: 0,
                    branch: 'develop', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1',
                        startCommit: head, endCommit: head, rounds: 0, turns: 1, attempt: 1,
                        result: {
                            status: 'done', summary: 'Done.', steps: [], guidanceUsed: [], findings: [],
                            questions: [], notes: [], dependenciesAdded: [], commitMessage: null, noChange: null,
                        },
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                        approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                };
                store.save({
                    runId: store.runId, repository: root, createdAt: '2026-11-27T00:00:00.000Z',
                    status: 'held', reason: null, revision: 1, punchLists: [run],
                });

                return { root, store, run };
            };

            const fixtures = [mkFixture('a'), mkFixture('b')];
            const dirOrder = readdirSync(join(sharedXdg, 'ladstack'));
            const [first, second] = fixtures.sort((a, b) => (
                dirOrder.indexOf(a.store.baseDirectory.split('/').at(-1)!)
                - dirOrder.indexOf(b.store.baseDirectory.split('/').at(-1)!)
            )) as [ReturnType<typeof mkFixture>, ReturnType<typeof mkFixture>];

            // Only `first` has `only-in-one`; `second` does NOT.
            writeFileSync(join(first.root, 'only-in-one'), 'reference material\n');
            const extendedText = JSON.stringify({
                ...baseList,
                tasks: [
                    ...baseList.tasks,
                    {
                        id: 'next', title: 'Next', mode: 'NOTES_REVIEW', allowed: 'read-only',
                        goal: 'Read file.', steps: ['Read.'], outcomes: ['Done.'],
                        readFirst: [{ path: 'only-in-one', role: 'reference' }],
                    },
                ],
            });
            const mkPending = (): PunchListRun['tasks'][number] => ({
                id: 'next', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null,
                startCommit: null, endCommit: null, rounds: 0, turns: 0, attempt: 0, result: null,
                questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                approvedPackages: [], pendingApproval: [], reverify: false,
            });

            // 1. Implicit extendRun on `first` resolves `first.root` uniquely via runId + task commit identity and succeeds.
            const firstRun: PunchListRun = { ...structuredClone(first.run), runId: first.store.runId };
            extendRun(firstRun, extendedText, [mkPending()], [], {});
            assert.deepEqual(firstRun.tasks.map((t) => t.id), ['build', 'next']);

            // 2. Implicit extendRun on `second` MUST resolve `second.root` and REJECT missing `only-in-one`!
            const secondRun: PunchListRun = { ...structuredClone(second.run), runId: second.store.runId };
            assert.throws(
                () => extendRun(secondRun, extendedText, [mkPending()], [], {}),
                /only-in-one/,
                'implicit extendRun must not borrow first repository readFirst file for second repository',
            );
            assert.equal(secondRun.digest, second.run.digest);
            assert.deepEqual(secondRun.tasks.map((t) => t.id), ['build']);

            // 3. When two repos share an identical commit-less pending run, implicit extendRun MUST fail closed!
            for (const f of [first, second]) {
                const pendingStore = RunStore.reserve(f.root);
                const pendingRun: PunchListRun = {
                    ...structuredClone(f.run),
                    tasks: [{
                        ...mkPending(),
                        id: 'build',
                    }],
                };
                pendingStore.save({
                    runId: pendingStore.runId, repository: f.root, createdAt: '2026-11-27T00:00:01.000Z',
                    status: 'held', reason: null, revision: 1, punchLists: [pendingRun],
                });
            }
            const ambiguousPending: PunchListRun = {
                ...structuredClone(second.run),
                tasks: [{ ...mkPending(), id: 'build' }],
            };
            assert.throws(
                () => extendRun(ambiguousPending, extendedText, [mkPending()], [], {}),
                /multiple repositories/,
                'ambiguous commit-less shared list across multiple repositories must fail closed',
            );

            for (const f of fixtures) rmSync(f.root, { recursive: true, force: true });
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('fails closed on whole-title interpolated and opaque expression test declarations instead of crediting failing untagged neighbors (AU-12)', async () => {
        for (const form of ['template', 'bare-expr'] as const) {
            const root = mkdtempSync(join(tmpdir(), `lad-a9-au12-${form}-`));

            try {
                git(root, 'init', '--quiet', '--initial-branch=develop');
                git(root, 'config', 'user.email', 'test@example.com');
                git(root, 'config', 'user.name', 'Test');
                const cmd = `env -u NODE_TEST_CONTEXT REQUIREMENT={ids} ${JSON.stringify(process.execPath)} --test --test-reporter=junit --test-reporter-destination=observed.xml test/cost.mjs`;
                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                    gate: ['true'],
                    defaultProfile: 'anthropic-opus-5.5',
                    requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: cmd, report: 'observed.xml' },
                }));
                writeFileSync(join(root, '.gitignore'), 'observed.xml\n');
                mkdirSync(join(root, 'test'), { recursive: true });

                const decl = (expr: string, i: number) => (
                    form === 'template'
                        ? `  test(\`\${${expr}}\`, () => assert.equal(counts[${i}], 0));`
                        : `  test(${expr}, () => assert.equal(counts[${i}], 0));`
                );
                writeFileSync(join(root, 'test/cost.mjs'), [
                    "import test from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import fs from 'node:fs';",
                    "const counts = JSON.parse(fs.readFileSync('counts.json', 'utf8'));",
                    "const prefix = 'rate ';",
                    "const detail = 'rate group ';",
                    'const withMarker = (s) => prefix + s.trim().toLowerCase();',
                    'const withPrecision = (s) => detail + s.trim().toLowerCase();',
                    "for (const unit of [' JpY ', ' CaD ']) {",
                    '  // [R-17]',
                    decl('withMarker(unit)', 0),
                    '',
                    decl('withPrecision(unit)', 1),
                    '}',
                ].join('\n') + '\n');
                // Tagged cases (index 0) PASS on baseline; ONLY untagged neighbors (index 1) FAIL on baseline!
                writeFileSync(join(root, 'counts.json'), JSON.stringify([0, 1]));
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':test_tube: Add opaque currency tests');
                const startCommit = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', '--create', 'bugfix/cost');
                writeFileSync(join(root, 'counts.json'), JSON.stringify([0, 0]));
                git(root, 'add', 'counts.json');
                git(root, 'commit', '--quiet', '-m', ':bug: Fix rounding');

                const selector = {
                    id: 'calc', title: 'Calc', mode: 'BUG_FIX' as const, allowed: 'code' as const,
                    goal: 'Fix.', steps: ['Fix.'], outcomes: ['Done.'], covers: ['R-17'], proveFirst: true,
                };
                const doc: PunchList = {
                    schemaVersion: 1, id: 'cost', kind: 'bugfix', after: 'hold', title: 'Cost',
                    goal: 'Fix.', authority: [{ path: 'ladstack.json', governs: 'config' }], tasks: [selector],
                };
                const runTask = {
                    id: 'calc', profile: 'anthropic-opus-5.5', status: 'running' as const, sessionId: null,
                    startCommit, endCommit: null, rounds: 0, turns: 1, attempt: 1, result: null,
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                    approvedPackages: [], pendingApproval: [], reverify: false,
                };
                const res = await proofChecks({
                    root, git: new Git(root), config: loadRepositoryConfig(root),
                    punchList: doc, task: selector, run: runTask,
                    result: {
                        status: 'done', summary: 'Done.', steps: [], guidanceUsed: [], findings: [],
                        questions: [], notes: [], dependenciesAdded: [], commitMessage: null, noChange: null,
                    },
                    log: () => {},
                }, startCommit);

                assert.equal(res.proofs.some((p) => p.onStartCommit === 'failed'), false, `${form}: opaque whole-title tie must NEVER credit failing untagged neighbors: ${JSON.stringify(res)}`);
                assert.equal(res.proofs[0]?.onStartCommit, 'unclear', `${form}: opaque tie must produce unclear proof outcome: ${JSON.stringify(res)}`);
                assert.ok(res.failures.length > 0, `${form}: opaque tie must report a proof failure`);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        }
    });

    it('rejects all DTD ATTLIST declarations so defaulted counts or fabricated names can never be injected (AU-13)', () => {
        for (const decl of ['#IMPLIED', '#REQUIRED'] as const) {
            for (const elem of ['testsuites', 'testsuite'] as const) {
                for (const attr of ['tests', 'failures', 'errors'] as const) {
                    const badDefault = attr === 'errors' ? '2' : '3';
                    const xml = `<!DOCTYPE ${elem} [<!ATTLIST ${elem} ${attr} CDATA ${decl}><!ATTLIST ${elem} ${attr} CDATA "${badDefault}">]>`
                        + (elem === 'testsuites'
                            ? '<testsuites><testsuite><testcase name="case1"><failure type="AssertionError">fail</failure></testcase></testsuite></testsuites>'
                            : '<testsuite><testcase name="case1"><failure type="AssertionError">fail</failure></testcase></testsuite>');

                    assert.equal(parseJUnitReport(xml).valid, false, `${elem}@${attr}: DOCTYPE/DTD must be rejected`);
                }
            }

            const phantomNameXml = `<!DOCTYPE testsuite [<!ATTLIST testcase name CDATA ${decl}><!ATTLIST testcase name CDATA "recognized amount">]>`
                + '<testsuite><testcase classname="money"><failure type="AssertionError">expected zero</failure></testcase></testsuite>';

            assert.equal(parseJUnitReport(phantomNameXml).valid, false, 'DOCTYPE/DTD must be rejected');
        }

        const badCountXml = '<!DOCTYPE testsuite [<!ATTLIST testsuite tests CDATA "3">]>'
            + '<testsuite><testcase name="case1"><failure type="AssertionError">fail</failure></testcase></testsuite>';

        assert.equal(parseJUnitReport(badCountXml).valid, false);
    });

    it('detects case-insensitive git-config lad.knownStateRoot registrations on cold offline ledger reads (AU-37)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a9-au37-'));

        try {
            process.env['XDG_STATE_HOME'] = join(workDir, 'xdg');

            for (const keyName of ['lad.knownStateRoot', 'lad.knownstateroot', 'LAD.KNOWNSTATEROOT'] as const) {
                const root = initMinimalRepo(`lad-a9-au37-${keyName.replace(/\./g, '-')}-`);
                const wtA = join(workDir, `wtA-${keyName}`);
                const wtB = join(workDir, `wtB-${keyName}`);
                const offlineDest = join(workDir, `offline-${keyName}`);

                try {
                    git(root, 'worktree', 'add', '-q', '--detach', wtA);
                    git(root, 'worktree', 'add', '-q', '--detach', wtB);

                    const stamp = '20261119-001022';
                    const at = '2026-11-19T00:10:22.000Z';
                    const writeNoteArchive = (wtPath: string, noteText: string): string => {
                        const base = checkoutStateDirectory(wtPath);
                        const runDir = join(base, stamp);
                        const listFile = join(wtPath, 'list.json');
                        const doc: PunchList = {
                            schemaVersion: 1, id: 'expense.v2', kind: 'chore', after: 'hold', title: 'Expense',
                            goal: 'Audit.', authority: [{ path: 'ladstack.json', governs: 'config' }],
                            tasks: [{ id: 'reconcile', title: 'Reconcile', mode: 'CLOSING_AUDIT', allowed: 'read-only', goal: 'Audit.', steps: ['Audit.'], outcomes: ['Done.'] }],
                        };
                        const raw = JSON.stringify(doc);
                        writeFileSync(listFile, raw);
                        mkdirSync(runDir, { recursive: true });
                        writeFileSync(join(runDir, 'state.json'), JSON.stringify({
                            runId: stamp, createdAt: at, revision: 1, repository: wtPath, status: 'done', reason: null,
                            punchLists: [{
                                file: listFile, digest: createHash('sha256').update(raw).digest('hex'),
                                id: 'expense.v2', occurrence: 0, branch: 'develop', base: 'develop', after: 'hold', status: 'merged',
                                tasks: [{
                                    id: 'reconcile', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1',
                                    startCommit: 'a', endCommit: 'b', rounds: 0, turns: 1, attempt: 1,
                                    result: {
                                        status: 'done', summary: 'Done.', steps: [], guidanceUsed: [], findings: [],
                                        questions: [], notes: [noteText], dependenciesAdded: [], commitMessage: null, noChange: null,
                                    },
                                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                                    approvedPackages: [], pendingApproval: [], reverify: false,
                                }],
                            }],
                        }));

                        return base;
                    };

                    const volumeA = writeNoteArchive(wtA, 'Legacy expense');
                    // Record legacy bare dismissal before taking volumeA offline and adding colliding sibling B.
                    recordDecision(root, {
                        at,
                        kind: 'dismissed',
                        reason: 'Legacy expense',
                        keys: [`${stamp}/expense.v2/reconcile/R-1`],
                    });
                    writeNoteArchive(wtB, 'Separate receipt');

                    // Register volumeA using the non-canonical Git config key casing, then take volumeA offline.
                    git(root, 'config', '--local', '--add', keyName, volumeA);
                    renameSync(volumeA, offlineDest);

                    assert.ok(readRepositoryKnownRoots(root).includes(volumeA), `${keyName}: readRepositoryKnownRoots must see Git-registered root`);

                    for (let read = 1; read <= 3; read += 1) {
                        const rows = readLedger(root);
                        assert.equal(rows.length, 1, `${keyName} read ${read}`);
                        assert.equal(rows[0]?.text, 'Separate receipt', `${keyName} read ${read}`);
                        assert.equal(rows[0]?.status, 'offered', `${keyName} read ${read}: bare dismissal must NOT transfer to sibling`);
                        assert.deepEqual(rows[0]?.history, [], `${keyName} read ${read}`);
                        assert.equal(rows[0]?.ambiguousLegacy, true, `${keyName} read ${read}`);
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

    it('masks unknown tasks, implicit foreign occurrences, and non-BMP prefixed invalid attempts in findingOrigins and honors explicit reporting attempts in originChain', () => {
        const root = initMinimalRepo('lad-a9-origins-');

        try {
            const g = new Git(root);
            const mkFinding = (id: string, title: string, fixed = true): ReviewFinding => ({
                id, title, fixed, severity: 'high', likelihood: 'routine', confidence: 'confirmed',
                lens: 'SECURITY', location: 'tracked.txt:1', proofTest: fixed ? 'balance' : null,
            });
            const mkRes = (findings: ReviewFinding[]): TaskResult => ({
                status: 'done', summary: 'Done.', steps: [], guidanceUsed: [], findings,
                questions: [], notes: [], dependenciesAdded: [], commitMessage: null, noChange: null,
            });

            const specs = [
                ['source-left', 'FEATURE_HARDENING', 'LEFT-1', 'Left'],
                ['source-right', 'FEATURE_HARDENING', 'RIGHT-1', 'Right'],
                ['reconcile-first', 'REVIEW_AND_FIX', 'F-1', 'See source-left#1:finding:LEFT-1'],
                ['reconcile-second', 'POST_REVIEW', 'F-1', 'See source-right#1:RIGHT-1'],
                ['inspect', 'CLOSING_AUDIT', 'A-1', 'See reconcile-first#1:F-1'],
                ['repair', 'REMEDIATION', null, null],
            ] as const;

            const doc: PunchList = {
                schemaVersion: 1, id: 'batch.v2', kind: 'bugfix', after: 'hold', title: 'Batch',
                goal: 'Check origin boundary.', authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: specs.map(([id, mode]) => ({
                    id, title: id, mode, allowed: mode === 'CLOSING_AUDIT' ? 'read-only' as const : 'code' as const,
                    goal: 'Done.', steps: ['Done.'], outcomes: ['Done.'],
                })),
            };
            const listFile = join(root, 'batch.json');
            writeFileSync(listFile, JSON.stringify(doc));
            const digest = createHash('sha256').update(readFileSync(listFile, 'utf8')).digest('hex');

            const tasks: PunchListRun['tasks'] = specs.map(([id, mode, fid, title]) => {
                const startCommit = g.head();
                if (fid !== null && mode !== 'CLOSING_AUDIT') {
                    writeFileSync(join(root, `${id}.txt`), `${id}\n`);
                    git(root, 'add', '--all');
                    git(root, 'commit', '--quiet', '-m', `:bug: Correct ${id}`);
                }

                return {
                    id, profile: 'anthropic-opus-5.5', status: fid ? 'done' as const : 'pending' as const,
                    sessionId: null, startCommit, endCommit: g.head(), rounds: 0, turns: fid ? 1 : 0, attempt: 1,
                    result: fid ? mkRes([mkFinding(fid, title!, mode !== 'CLOSING_AUDIT')]) : null,
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                    approvedPackages: [], pendingApproval: [], reverify: false,
                };
            });

            // Occurrence 2 run!
            const run: PunchListRun = {
                occurrence: 2, file: listFile, digest, id: 'batch.v2',
                branch: 'bugfix/batch', base: 'develop', after: 'hold', status: 'held', tasks,
            };
            const audit = tasks[4]!;
            for (const t of tasks) {
                if (t.result) t.origins = findingOrigins(g, doc, run, t.id, t.result.findings, t.startCommit!);
            }

            const originate = (title: string) => findingOrigins(g, doc, run, 'inspect', [mkFinding('A-1', title, false)], audit.startCommit!).map((o) => o.introducedBy);

            // Valid positive controls on occurrence 2:
            assert.deepEqual(originate('reconcile-first:F-1'), ['reconcile-first']);
            assert.deepEqual(originate('20261119-001022/2/reconcile-first#1:finding:F-1'), ['reconcile-first']);
            assert.deepEqual(originate('20261119-001022/2/batch.v2/reconcile-first/F-1#a1'), ['reconcile-first']);
            assert.deepEqual(originate('Follow F-1'), ['reconcile-second']);

            // 1. Implicit occurrence-0 ledger key on occurrence-2 run MUST be rejected (0 !== 2).
            assert.deepEqual(originate('20261119-001022/batch.v2/reconcile-first/F-1#a1'), []);

            // 2. Unknown task references (no attempt, :finding:, and implicit-occ-0 slash) MUST NOT leak to bare F-1.
            assert.deepEqual(originate('missing-review:F-1'), []);
            assert.deepEqual(originate('missing-review:finding:F-1'), []);
            assert.deepEqual(originate('20261119-001022/batch.v2/missing-review/F-1'), []);

            // 3. Invalid attempt after non-BMP Unicode surrogate-pair emojis MUST stay masked (no UTF-16 offset drift!).
            assert.deepEqual(originate(`${'📊'.repeat(30)} reconcile-first#99:F-1`), []);

            // 4. Unknown task produces zero scorecard origins and zero remediation prompt chain lines.
            const state: RunState = {
                runId: '20261119-001022', createdAt: '2026-11-19T00:10:22.000Z',
                status: 'held', repository: root, punchLists: [run], revision: 1, reason: null,
            };
            const savedAuditFindings = audit.result!.findings;
            const savedAuditOrigins = audit.origins;
            audit.result!.findings = [mkFinding('A-1', 'Regression in missing-review:finding:F-1', false)];
            audit.origins = findingOrigins(g, doc, run, 'inspect', audit.result!.findings, audit.startCommit!);
            assert.deepEqual(buildScorecard(state, [], [], false).origins.filter((o) => o.reportedBy === 'inspect'), []);
            assert.deepEqual(
                tailSection(doc, run, { id: 'repair' }).filter((line) => line.includes('It is a defect of the fix') || line.includes('Each fix in this chain')),
                [],
            );

            // 5. Restore valid audit origin; nonexistent requested reporting attempt 99 MUST return ['A-1'], NOT fall back to attempt 1.
            audit.result!.findings = savedAuditFindings;
            audit.origins = savedAuditOrigins;
            assert.deepEqual(originChain(run, 'A-1', 'inspect', 1), ['LEFT-1', 'F-1', 'A-1']);
            assert.deepEqual(originChain(run, 'A-1', 'inspect', 99), ['A-1']);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
