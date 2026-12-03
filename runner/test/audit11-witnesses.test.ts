import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateProofWitness, parseJUnitReport, proofChecks } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { extendRun, savePunchListCopy } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import type { CriticalSubjectCard } from '../src/kernel.ts';
import { findingOrigins, originChain } from '../src/origins.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import { taskPrompt } from '../src/prompt.ts';
import { publish } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard } from '../src/report.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { partitionRareCriticalQuestions } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState } from '../src/state.ts';

function git(cwd: string, ...args: string[]): string {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });

    if (res.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
    }

    return res.stdout.trim();
}

describe('Closing Audit 11 boundary witnesses', () => {
    it('does not carry root directory modes into the isolated gate when replacing the sole tracked file in a dependency dir causes Git to recreate it (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a11-au11-'));

        try {
            process.env['XDG_STATE_HOME'] = join(workDir, 'xdg');

            for (const depRoot of ['vendor', 'node_modules'] as const) {
                for (const keep of ['empty', 'sibling'] as const) {
                    const root = mkdtempSync(join(tmpdir(), `lad-a11-au11-${depRoot}-${keep}-`));
                    const pkg = `${depRoot}/package`;
                    const oldFile = `${pkg}/old.txt`;
                    const newFile = `${pkg}/new.txt`;

                    try {
                        const gateCmd = `test -f ${newFile} && test ! -e ${oldFile} && test "$(stat -c %a ${pkg})" = 750`;

                        git(root, 'init', '--quiet', '--initial-branch=develop');
                        git(root, 'config', 'user.email', 'test@example.com');
                        git(root, 'config', 'user.name', 'Test');
                        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                            gate: [gateCmd],
                            defaultProfile: 'anthropic-opus-5.5',
                        }));
                        writeFileSync(join(root, '.gitignore'), `${depRoot}/\n`);
                        mkdirSync(join(root, pkg), { recursive: true });
                        writeFileSync(join(root, oldFile), 'aaa\n');
                        git(root, 'add', '-f', 'ladstack.json', '.gitignore', oldFile);
                        git(root, 'commit', '--quiet', '-m', ':tada: Base with sole tracked dependency file');
                        const baseOid = git(root, 'rev-parse', 'HEAD');

                        git(root, 'switch', '--quiet', '-c', 'bugfix/replace-last');
                        git(root, 'rm', '--quiet', oldFile);
                        mkdirSync(join(root, pkg), { recursive: true });
                        writeFileSync(join(root, newFile), 'zzz\n');
                        git(root, 'add', '-f', newFile);
                        git(root, 'commit', '--quiet', '-m', ':bug: Replace sole tracked dependency file');
                        const headOid = git(root, 'rev-parse', 'HEAD');

                        git(root, 'switch', '--quiet', 'develop');
                        chmodSync(join(root, pkg), 0o750);

                        if (keep === 'sibling') {
                            writeFileSync(join(root, pkg, 'cache'), 'cached\n');
                        }

                        const doc: PunchList = {
                            schemaVersion: 1,
                            id: 'replace-last',
                            kind: 'bugfix',
                            after: 'merge',
                            title: 'Replace sole tracked dependency file',
                            goal: 'Match installed Git checkout directory modes exactly.',
                            authority: [{ path: 'ladstack.json', governs: 'config' }],
                            tasks: [{
                                id: 'fix',
                                title: 'Fix',
                                mode: 'BUG_FIX',
                                allowed: 'code',
                                goal: 'Fix.',
                                steps: ['Fix.'],
                                outcomes: ['Fixed.'],
                                checks: ['true'],
                            }],
                        };
                        const docText = JSON.stringify(doc);
                        const docFile = join(workDir, `replace-${depRoot}-${keep}.json`);
                        writeFileSync(docFile, docText);

                        const store = RunStore.reserve(root);
                        savePunchListCopy(store.directory, doc.id, docText, 0);
                        const runState: RunState = {
                            runId: store.runId,
                            repository: root,
                            createdAt: new Date().toISOString(),
                            status: 'held',
                            reason: null,
                            revision: 1,
                            punchLists: [{
                                file: docFile,
                                digest: createHash('sha256').update(docText).digest('hex'),
                                id: doc.id,
                                occurrence: 0,
                                branch: 'bugfix/replace-last',
                                base: 'develop',
                                after: 'merge',
                                status: 'held',
                                tasks: [{
                                    id: 'fix',
                                    profile: 'anthropic-opus-5.5',
                                    status: 'done',
                                    sessionId: 's1',
                                    startCommit: baseOid,
                                    endCommit: headOid,
                                    rounds: 0,
                                    turns: 1,
                                    attempt: 1,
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
                        store.save(runState);

                        const subject: CriticalSubjectCard = {
                            subject: [[store.runId, 0, 'fix', 1], 'finding', 'F-1'],
                            subjectKey: `${store.runId}/0/fix#1:finding:F-1`,
                            task: 'fix',
                            findingId: 'F-1',
                            severity: 'critical',
                            likelihood: 'rare',
                            title: 'Rare critical finding',
                            location: 'tracked.txt:1',
                            affects: 'operator',
                            trigger: 'rare',
                            consequence: 'operator',
                            evidence: 'tracked.txt:1',
                            disputed: false,
                            status: 'open',
                            choices: ['Accept', 'Fix'],
                        };
                        const lease = requireRepositoryLease(root);

                        try {
                            const ctx = {
                                root,
                                git: new Git(root),
                                store,
                                config: loadRepositoryConfig(root),
                                interrupted: false,
                                print: () => {},
                            };
                            const s0 = store.load();
                            const first = await publish(lease, ctx, {
                                state: s0,
                                run: s0.punchLists[0]!,
                                occurrence: 0,
                                punchList: doc,
                                by: 'operator',
                                deleteTopic: false,
                                skipRest: false,
                                unresolvedCritical: [subject],
                            });

                            if (keep === 'empty') {
                                // Without a surviving ignored sibling, Git will rmdir+recreate `pkg` at umask mode (0755),
                                // so the isolated gate MUST fail BEFORE publication instead of issuing a false receipt!
                                assert.equal(
                                    first.outcome,
                                    'gate-failed',
                                    `${depRoot}/empty: replacing sole tracked file recreates dir at umask mode; gate must fail before publish (got ${first.outcome})`,
                                );
                                assert.equal(git(root, 'rev-parse', 'develop'), baseOid);
                                assert.equal(git(root, 'for-each-ref', '--format=%(objectname)', 'refs/lad/receipts'), '');
                            } else {
                                // With a surviving ignored sibling, Git keeps the existing 0750 inode alive -> publish succeeds AND installed gate passes!
                                assert.equal(first.outcome, 'held-decision', `${depRoot}/sibling: gate must pass at 0750`);

                                const s1 = store.load();
                                const decision = s1.punchLists[0]!.pendingCritical!;
                                const second = await publish(lease, ctx, {
                                    state: s1,
                                    run: s1.punchLists[0]!,
                                    occurrence: 0,
                                    punchList: doc,
                                    by: 'operator',
                                    deleteTopic: false,
                                    skipRest: false,
                                    unresolvedCritical: [subject],
                                    reply: {
                                        requestId: `accept-${depRoot}-${keep}`,
                                        run: decision.run,
                                        occurrence: decision.occurrence,
                                        revision: decision.revision,
                                        group: decision.group,
                                        decisions: [{ subject: decision.subjects[0]!.subject, choice: 'Accept', reason: 'Accept risk' }],
                                    },
                                });

                                assert.equal(second.outcome, 'published', `${depRoot}/sibling: must publish cleanly`);
                                const installed = git(root, 'rev-parse', 'develop');
                                const receipt = git(root, 'for-each-ref', '--format=%(objectname)', 'refs/lad/receipts');
                                const liveGate = spawnSync('sh', ['-c', gateCmd], { cwd: root });

                                assert.notEqual(installed, baseOid);
                                assert.equal(receipt, installed);
                                assert.equal(liveGate.status, 0, `${depRoot}/sibling: gate must pass on installed checkout`);
                            }
                        } finally {
                            lease.release();
                        }
                    } finally {
                        try { chmodSync(join(root, pkg), 0o700); } catch { /* ignore */ }
                        rmSync(root, { recursive: true, force: true });
                    }
                }
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('blocks legal consent and committee vote governance riders while parking runtime resource lock-release clauses (AU-10)', () => {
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
        const route = (ask: string): 'park' | 'block' => {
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

            assert.equal(split.parked.length + split.blocking.length, 1);

            return split.parked.length === 1 ? 'park' : 'block';
        };

        const cases: [string, 'park' | 'block'][] = [
            ['with written consent from legal', 'block'],
            ['contingent on finance approval', 'block'],
            ['once the steering committee votes', 'block'],
            ['before the release', 'block'],
            // Unstructured free-form prose fails closed offline without a Layer-2 classifier.
            ['after a worker releases a lock', 'block'],
            ['after a worker releases its lease', 'block'],
            ['once a worker restarts', 'block'],
            ['when the client resubmits a request', 'block'],
            ['under sustained memory pressure', 'block'],
        ];

        for (const [clause, expected] of cases) {
            const ask = `For F-2, should we accept the risk of duplicate notifications ${clause}?`;
            assert.equal(route(ask), expected, `unexpected routing for clause "${clause}"`);
        }

        assert.equal(route('For F-2, should we accept the risk of a retention policy mismatch?'), 'block');
        assert.equal(route('For F-2, should we accept the risk?'), 'park');
    });

    it('resolves the owning checkout instead of borrowing a sibling clone sharing identical Git commits across alternate state homes (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const prevAuthor = process.env['GIT_AUTHOR_DATE'];
        const prevCommitter = process.env['GIT_COMMITTER_DATE'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a11-au34-'));

        try {
            process.env['GIT_AUTHOR_DATE'] = '2026-10-01T00:00:00Z';
            process.env['GIT_COMMITTER_DATE'] = '2026-10-01T00:00:00Z';

            const mkClone = (label: string) => {
                const dir = mkdtempSync(join(workDir, `${label}-`));
                const root = join(dir, 'repo');
                mkdirSync(root, { recursive: true });
                git(root, 'init', '--quiet', '--initial-branch=develop');
                git(root, 'config', 'user.name', 'Closing Auditor');
                git(root, 'config', 'user.email', 'probe@example.invalid');
                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
                writeFileSync(join(root, 'sample'), 'old');
                git(root, 'add', '.');
                git(root, 'commit', '--quiet', '-m', ':wrench: Configure disposable fixture');
                const B = git(root, 'rev-parse', 'HEAD');
                git(root, 'switch', '--quiet', '-c', 'bugfix/same');
                writeFileSync(join(root, 'sample'), 'new');
                git(root, 'add', '.');
                git(root, 'commit', '--quiet', '-m', ':bug: Correct sample');
                const H = git(root, 'rev-parse', 'HEAD');
                git(root, 'switch', '--quiet', 'develop');

                return { dir, root, B, H };
            };

            const a = mkClone('repoA');
            const b = mkClone('repoB');
            assert.equal(a.B, b.B);
            assert.equal(a.H, b.H);

            const baseList: PunchList = {
                schemaVersion: 1,
                id: 'same',
                kind: 'bugfix',
                after: 'hold',
                title: 'Shared commits',
                goal: 'Validate against the owning checkout.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{
                    id: 'build',
                    title: 'Review',
                    mode: 'NOTES_REVIEW',
                    allowed: 'read-only',
                    goal: 'Review.',
                    steps: ['Review.'],
                    outcomes: ['Done.'],
                }],
            };
            const baseText = JSON.stringify(baseList);
            const baseDigest = createHash('sha256').update(baseText).digest('hex');
            const sharedFile = join(workDir, 'shared-list.json');
            writeFileSync(sharedFile, baseText);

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

            const stores: RunStore[] = [];

            for (const f of [a, b]) {
                process.env['XDG_STATE_HOME'] = join(f.dir, 'own-home');
                const store = RunStore.reserve(f.root);
                stores.push(store);
                store.save({
                    runId: store.runId,
                    repository: f.root,
                    createdAt: new Date().toISOString(),
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [{
                        file: sharedFile,
                        digest: baseDigest,
                        id: 'same',
                        occurrence: 0,
                        branch: 'develop',
                        base: 'develop',
                        after: 'hold',
                        status: 'held',
                        tasks: [mkTaskRun('build', f.B, f.H)],
                    }],
                });
            }

            // Only repo B has `local-guide.md`.
            writeFileSync(join(b.root, 'local-guide.md'), 'Guide for repo B.\n');
            const extendedText = JSON.stringify({
                ...baseList,
                tasks: [
                    ...baseList.tasks,
                    {
                        id: 'next',
                        title: 'Next',
                        mode: 'NOTES_REVIEW',
                        allowed: 'read-only',
                        goal: 'Read local guide.',
                        steps: ['Read.'],
                        outcomes: ['Done.'],
                        readFirst: [{ path: 'local-guide.md', role: 'reference' }],
                    },
                ],
            });

            // Switch XDG_STATE_HOME to A's state home while recovering B's archive via RunStore.latest(b.root).
            process.env['XDG_STATE_HOME'] = join(a.dir, 'own-home');
            const storeB = RunStore.latest(b.root)!;
            assert.equal(storeB.directory, stores[1]!.directory);

            // 1. Implicit extendRun on B's loaded run MUST use B's repository and accept `local-guide.md`
            //    (NEVER rejecting by looking inside A's checkout!).
            const implicitRunB = storeB.load().punchLists[0]!;
            assert.doesNotThrow(
                () => extendRun(implicitRunB, extendedText, [mkTaskRun('next', null, null, true)], [], {}),
                'implicit extendRun on B must use repo B instead of repo A',
            );
            assert.deepEqual(implicitRunB.tasks.map((t) => t.id), ['build', 'next']);
            assert.notEqual(implicitRunB.digest, baseDigest);

            // 2. Explicit repositoryRoot and storeDirectory also accept identically.
            const repoRootRunB = storeB.load().punchLists[0]!;
            assert.doesNotThrow(
                () => extendRun(repoRootRunB, extendedText, [mkTaskRun('next', null, null, true)], [], { repositoryRoot: b.root }),
                'explicit repositoryRoot extendRun on B must succeed',
            );
            assert.deepEqual(repoRootRunB.tasks.map((t) => t.id), ['build', 'next']);

            const storeDirRunB = storeB.load().punchLists[0]!;
            assert.doesNotThrow(
                () => extendRun(storeDirRunB, extendedText, [mkTaskRun('next', null, null, true)], [], { storeDirectory: storeB.directory }),
                'explicit storeDirectory extendRun on B must succeed',
            );
            assert.deepEqual(storeDirRunB.tasks.map((t) => t.id), ['build', 'next']);

            // 3. Even if B's run is cloned (losing WeakMap provenance) with its own `runId`, implicit
            //    extendRun MUST NOT match repo A's state.json (different runId) or validate against repo A!
            const clonedRunB: PunchListRun = { ...structuredClone(storeB.load().punchLists[0]!), runId: storeB.runId };
            assert.throws(
                () => extendRun(clonedRunB, extendedText, [mkTaskRun('next', null, null, true)], [], {}),
                (err: unknown) => {
                    const msg = String(err);

                    return !msg.includes(a.root) && /repositoryRoot|storeDirectory/i.test(msg);
                },
                'cloned runB carrying its own runId must fail closed rather than validating against repo A',
            );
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

    it('fails closed when a non-exact concatenated tagged title competes with an untagged opaque or ternary neighbor while preserving exact folded discrimination (AU-12)', async () => {
        const scenarios = [
            { kind: 'concatWithOpaqueNeighbor', target: "'rate ' + withMarker(unit)", other: 'withPrecision(unit)', expectCreditWhenRed0: null as boolean | null },
            { kind: 'concatWithTernaryNeighbor', target: "'rate ' + withMarker(unit)", other: 'unit.length ? withPrecision(unit) : withMarker(unit)', expectCreditWhenRed0: null as boolean | null },
            { kind: 'staticTitleWithOpaqueNeighbor', target: "'primary ' + unit.trim()", other: 'withPrecision(unit)', expectCreditWhenRed0: true as boolean | null },
        ] as const;

        for (const scenario of scenarios) {
            for (const redIndex of [0, 1] as const) {
                const root = mkdtempSync(join(tmpdir(), `lad-a11-au12-${scenario.kind}-${redIndex}-`));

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
                        `  test(${scenario.target}, () => assert.equal(counts[0], 0));`,
                        '',
                        `  test(${scenario.other}, () => assert.equal(counts[1], 0));`,
                        '}',
                        '',
                    ].join('\n'));
                    const counts = [0, 0];
                    counts[redIndex] = 1;
                    writeFileSync(join(root, 'counts.json'), JSON.stringify(counts));
                    git(root, 'add', '--all');
                    git(root, 'commit', '--quiet', '-m', ':test_tube: Exercise mixed title rounding');
                    const startOid = git(root, 'rev-parse', 'HEAD');

                    git(root, 'switch', '--quiet', '-c', 'bugfix/cost');
                    writeFileSync(join(root, 'counts.json'), JSON.stringify([0, 0]));
                    git(root, 'add', 'counts.json');
                    git(root, 'commit', '--quiet', '-m', ':bug: Fix rounding');

                    const selectorTask: PunchList['tasks'][number] = {
                        id: 'calc',
                        title: 'Calc',
                        mode: 'BUG_FIX',
                        allowed: 'code',
                        goal: 'Round local currency.',
                        steps: ['Fix.'],
                        outcomes: ['Fixed.'],
                        checks: ['true'],
                        covers: ['R-17'],
                        proveFirst: true,
                    };
                    const doc: PunchList = {
                        schemaVersion: 1,
                        id: 'cost',
                        kind: 'bugfix',
                        after: 'hold',
                        title: 'Cost',
                        goal: 'Round local currency.',
                        authority: [{ path: 'ladstack.json', governs: 'config' }],
                        tasks: [selectorTask],
                    };
                    const taskRun: PunchListRun['tasks'][number] = {
                        id: 'calc',
                        profile: 'anthropic-opus-5.5',
                        status: 'done',
                        sessionId: 's1',
                        startCommit: startOid,
                        endCommit: git(root, 'rev-parse', 'HEAD'),
                        rounds: 0,
                        turns: 1,
                        attempt: 1,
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
                        questions: [],
                        runnerQuestion: false,
                        nextMessage: null,
                        failures: [],
                        approvedPackages: [],
                        pendingApproval: [],
                        reverify: false,
                    };

                    const proofRes = await proofChecks({
                        root,
                        git: new Git(root),
                        config: loadRepositoryConfig(root),
                        punchList: doc,
                        task: selectorTask,
                        run: taskRun,
                        result: taskRun.result!,
                        log: () => {},
                    }, startOid);
                    const credited = proofRes.proofs.some((p) => p.onStartCommit === 'failed') && proofRes.failures.length === 0;

                    assert.equal(proofRes.unavailableHold, undefined);

                    if (redIndex === 1) {
                        assert.equal(
                            credited,
                            false,
                            `${scenario.kind} (redIndex=1): untagged neighbor failure MUST NOT earn credit`,
                        );
                    } else if (scenario.expectCreditWhenRed0 !== null) {
                        assert.equal(
                            credited,
                            scenario.expectCreditWhenRed0,
                            `${scenario.kind} (redIndex=0): exact folded target MUST earn credit`,
                        );
                    }
                } finally {
                    rmSync(root, { recursive: true, force: true });
                }
            }
        }
    });

    it('rejects DTD general-entity declarations to prevent XXE and entity expansion attacks (AU-13)', () => {
        const green = '<testsuite><testcase classname="batch" name="check"/></testsuite>';
        const reports = [
            '<?xml version="1.0" standalone="yes"?><!DOCTYPE testsuite [<!ENTITY detail "expected zero">]><testsuite><testcase classname="batch" name="check"><failure type="AssertionError">&detail;</failure></testcase></testsuite>',
            '<?xml version="1.0" standalone="yes"?><!DOCTYPE testsuite [<!ENTITY a "&b;"><!ENTITY b "&a;">]><testsuite><testcase classname="batch" name="check"><failure>&a;</failure></testcase></testsuite>',
            '<?xml version="1.0" standalone="no"?><!DOCTYPE testsuite [<!ENTITY img SYSTEM "x.png" NDATA png>]><testsuite><testcase classname="batch" name="check"><failure>&img;</failure></testcase></testsuite>',
        ];

        for (const report of reports) {
            assert.equal(parseJUnitReport(report).valid, false, 'DOCTYPE/DTD must be rejected');
            const proof = evaluateProofWitness(
                { specDigest: 'content', subject: 'requirement', id: 'R-1', witnessedCaseIds: ['::batch::check'] },
                { reportXml: report, exitCode: 1 },
                { reportXml: green, exitCode: 0 },
                { adapterConfigured: true },
            );

            assert.equal(proof.credited, false);
        }
    });

    it('suppresses foreign-run origins in resumed remediation prompts and never borrows prior-attempt origins for an unrelated resubmitted audit finding', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a11-prompt-origins-'));

        try {
            process.env['XDG_STATE_HOME'] = join(workDir, 'xdg');
            const root = mkdtempSync(join(workDir, 'repo-'));

            git(root, 'init', '--quiet', '--initial-branch=develop');
            git(root, 'config', 'user.email', 'test@example.com');
            git(root, 'config', 'user.name', 'Test');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
            writeFileSync(join(root, 'tracked.txt'), 'seed\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Start');

            const g = new Git(root);
            const mkFinding = (id: string, title: string, fixed = true): ReviewFinding => ({
                id,
                title,
                fixed,
                severity: 'high',
                likelihood: 'routine',
                confidence: 'confirmed',
                lens: 'SECURITY',
                location: 'tracked.txt:1',
                proofTest: fixed ? 'balance' : null,
            });
            const mkRes = (findings: ReviewFinding[]): TaskResult => ({
                status: 'done',
                summary: 'Done.',
                steps: [],
                guidanceUsed: [],
                findings,
                questions: [],
                notes: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: null,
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
                schemaVersion: 1,
                id: 'batch.v2',
                kind: 'bugfix',
                after: 'hold',
                title: 'Batch',
                goal: 'Keep resumed prompt origins run-scoped and attempt-scoped.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: specs.map(([id, mode]) => ({
                    id,
                    title: id,
                    mode,
                    allowed: mode === 'CLOSING_AUDIT' ? 'read-only' as const : 'code' as const,
                    goal: 'Done.',
                    steps: ['Done.'],
                    outcomes: ['Done.'],
                })),
            };
            const listFile = join(workDir, 'batch.json');
            const listText = JSON.stringify(doc);
            writeFileSync(listFile, listText);
            const digest = createHash('sha256').update(listText).digest('hex');

            const tasks: PunchListRun['tasks'] = specs.map(([id, mode, fid, title]) => {
                const startCommit = g.head();

                if (fid !== null && mode !== 'CLOSING_AUDIT') {
                    writeFileSync(join(root, `${id}.txt`), `${id}\n`);
                    git(root, 'add', '--all');
                    git(root, 'commit', '--quiet', '-m', `:bug: Correct ${id}`);
                }

                return {
                    id,
                    profile: 'anthropic-opus-5.5',
                    status: fid ? 'done' as const : 'pending' as const,
                    sessionId: null,
                    startCommit,
                    endCommit: g.head(),
                    rounds: 0,
                    turns: fid ? 1 : 0,
                    attempt: 1,
                    result: fid ? mkRes([mkFinding(fid, title!, mode !== 'CLOSING_AUDIT')]) : null,
                    questions: [],
                    runnerQuestion: false,
                    nextMessage: null,
                    failures: [],
                    approvedPackages: [],
                    pendingApproval: [],
                    reverify: false,
                };
            });

            const run: PunchListRun = {
                occurrence: 2,
                file: listFile,
                digest,
                id: 'batch.v2',
                branch: 'bugfix/batch',
                base: 'develop',
                after: 'hold',
                status: 'held',
                tasks,
            };
            const state: RunState = {
                runId: '20261119-001022',
                createdAt: '2026-11-19T00:10:22.000Z',
                status: 'held',
                repository: root,
                punchLists: [run],
                revision: 1,
                reason: null,
            };

            for (const t of tasks) {
                if (t.result) t.origins = findingOrigins(g, doc, run, t.id, t.result.findings, t.startCommit!);
            }

            const audit = tasks[4]!;
            const remediation = doc.tasks.find((t) => t.id === 'repair')!;
            const config = loadRepositoryConfig(root);
            const store = new RunStore(root, state.runId);

            // 1. Legacy archive saved WITHOUT per-list `runId` carrying a pre-filtered origin for a foreign run:
            //    after RunStore.load(), BOTH buildScorecard AND taskPrompt MUST suppress the foreign run's chain!
            for (const local of [true, false] as const) {
                const refRunId = local ? state.runId : '20251119-001022';
                const ref = `${refRunId}/2/batch.v2/reconcile-first/F-1#a1`;

                audit.attempt = 1;
                audit.result!.findings = [mkFinding('A-1', ref, false)];
                // Simulate a legacy pre-filtering archive where runId was not on PunchListRun on disk.
                audit.origins = [{
                    occurrence: 2,
                    attempt: 1,
                    finding: 'A-1',
                    location: 'tracked.txt:1',
                    commit: null,
                    introducedBy: 'reconcile-first',
                    inFixOf: ['F-1'],
                    missedBy: [],
                }];
                delete run.runId;
                store.save(state);

                const loaded = RunStore.latest(root)!.load();
                const loadedRun = loaded.punchLists[0]!;
                const cardOrigins = buildScorecard(loaded, [], [], false).origins.filter((o) => o.reportedBy === 'inspect');
                const promptLines = taskPrompt(doc, remediation, loadedRun, config, root)
                    .split('\n')
                    .filter((l) => l.includes('It is a defect of the fix') || l.includes('Each fix in this chain'));

                assert.equal(cardOrigins.length > 0, local, `scorecard parity for ${ref}`);
                assert.equal(promptLines.length > 0, local, `resumed taskPrompt must ${local ? 'show' : 'suppress'} origin/chain for ${ref}`);
            }

            // 2. Current scoped run where attempt 1 had a traced origin for A-1, and attempt 2 reports an
            //    unrelated A-1 with no origin (preserving attempt 1's origin in audit.origins):
            //    taskPrompt MUST NOT fall back to attempt 1's origin for attempt 2!
            const attempt1Finding = mkFinding('A-1', 'reconcile-first#1:F-1', false);
            const attempt2Finding = mkFinding('A-1', 'This count is incorrect.', false);

            audit.attempt = 1;
            audit.result!.findings = [attempt1Finding];
            const attempt1Origins = findingOrigins(g, doc, { ...run, runId: state.runId }, 'inspect', [attempt1Finding], audit.startCommit!);
            assert.equal(attempt1Origins.length, 1);

            audit.attempt = 2;
            audit.result!.findings = [attempt2Finding];
            audit.recordedFindings = [
                { attempt: 1, turn: 1, finding: attempt1Finding },
                { attempt: 2, turn: 2, finding: attempt2Finding },
            ];
            audit.origins = [...attempt1Origins];
            store.save(state);

            const reloadedRun = RunStore.latest(root)!.load().punchLists[0]!;
            assert.deepEqual(originChain(reloadedRun, 'A-1', 'inspect', 2), ['A-1']);

            const attempt2PromptLines = taskPrompt(doc, remediation, reloadedRun, config, root)
                .split('\n')
                .filter((l) => l.includes('It is a defect of the fix') || l.includes('Each fix in this chain'));
            assert.deepEqual(
                attempt2PromptLines,
                [],
                `attempt 2 with no origin must not inherit attempt 1's origin in remediation taskPrompt: ${JSON.stringify(attempt2PromptLines)}`,
            );
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });
});
