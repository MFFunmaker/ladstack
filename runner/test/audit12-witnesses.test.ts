import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateProofWitness, parseJUnitReport, proofChecks } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { extendRun } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import type { CriticalSubjectCard } from '../src/kernel.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import { originChain } from '../src/origins.ts';
import { tailSection, taskPrompt } from '../src/prompt.ts';
import { publish } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard } from '../src/report.ts';
import type { TaskResult } from '../src/result.ts';
import { partitionRareCriticalQuestions } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState } from '../src/state.ts';

function git(cwd: string, ...args: string[]): string {
    const res = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8' });

    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);

    return res.stdout.trim();
}

describe('Closing Audit 12 boundary witnesses', () => {
    it('inherits POSIX setgid mode bits from surviving parent directories when Git recreates replaced dependency dirs (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a12-au11-'));

        try {
            const xdgHome = join(workDir, 'xdg-state');

            mkdirSync(xdgHome, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            // Compute exact host umask-governed default dir mode so assertions work under any umask (0022 -> 755, 0000 -> 777).
            const probeDir = join(workDir, 'umask-probe');

            mkdirSync(probeDir);
            const baseOctal = (lstatSync(probeDir).mode & 0o777).toString(8);
            const sgidOctal = ((lstatSync(probeDir).mode & 0o777) | 0o2000).toString(8);

            for (const depRoot of ['vendor', 'node_modules'] as const) {
                for (const expectMode of ['plain', 'setgid'] as const) {
                    const root = mkdtempSync(join(tmpdir(), `lad-a12-au11-${depRoot}-${expectMode}-`));
                    const pkg = join(depRoot, 'package');
                    const nested = join(depRoot, 'package', 'nested');

                    try {
                        git(root, 'init', '--quiet', '--initial-branch=develop');
                        git(root, 'config', 'user.email', 'test@example.com');
                        git(root, 'config', 'user.name', 'Test');

                        const expectedPkgOctal = expectMode === 'plain' ? baseOctal : sgidOctal;
                        const gateCmd = `test -f ${pkg}/nested/new.txt && test ! -e ${pkg}/nested/old.txt && test "$(stat -c %a ${pkg})" = ${expectedPkgOctal} && test "$(stat -c %a ${nested})" = ${expectedPkgOctal} && test "$(stat -c %a ${depRoot})" = 2751`;

                        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                            gate: [gateCmd],
                            defaultProfile: 'anthropic-opus-5.5',
                        }));
                        mkdirSync(join(root, nested), { recursive: true });
                        writeFileSync(join(root, depRoot, 'keep.txt'), 'parent-anchor\n');
                        writeFileSync(join(root, nested, 'old.txt'), 'old\n');
                        git(root, 'add', '--all');
                        git(root, 'commit', '--quiet', '-m', ':tada: Seed setgid parent and package');
                        const baseOid = git(root, 'rev-parse', 'HEAD');

                        git(root, 'switch', '--quiet', '-c', 'bugfix/install');
                        rmSync(join(root, nested, 'old.txt'));
                        writeFileSync(join(root, nested, 'new.txt'), 'new\n');
                        git(root, 'add', '--all');
                        git(root, 'commit', '--quiet', '-m', ':bug: Replace sole tracked nested package file');
                        const topicOid = git(root, 'rev-parse', 'HEAD');

                        git(root, 'switch', '--quiet', 'develop');
                        // Surviving parent has S_ISGID (02751); child dirs have 0750 before Git rmdir+recreates them.
                        chmodSync(join(root, depRoot), 0o2751);
                        chmodSync(join(root, pkg), 0o750);
                        chmodSync(join(root, nested), 0o750);

                        const actualParentMode = lstatSync(join(root, depRoot)).mode & 0o7777;

                        assert.equal(actualParentMode, 0o2751, 'test fixture parent must carry setgid bit 02751');

                        const doc: PunchList = {
                            schemaVersion: 1,
                            id: 'install',
                            kind: 'bugfix',
                            after: 'merge',
                            title: 'Setgid inheritance',
                            goal: 'Mirror Git setgid directory inheritance.',
                            authority: [{ path: 'ladstack.json', governs: 'config' }],
                            tasks: [{
                                id: 'fix',
                                title: 'Fix',
                                mode: 'BUG_FIX',
                                allowed: 'code',
                                goal: 'Replace package file.',
                                steps: ['Replace.'],
                                outcomes: ['Replaced.'],
                                checks: ['true'],
                            }],
                        };
                        const docText = JSON.stringify(doc);
                        const docFile = join(workDir, `list-${depRoot}-${expectMode}.json`);

                        writeFileSync(docFile, docText);
                        const store = RunStore.reserve(root);
                        const runState: RunState = {
                            runId: store.runId,
                            repository: root,
                            createdAt: '2026-11-27T00:00:00.000Z',
                            status: 'held',
                            reason: null,
                            revision: 1,
                            punchLists: [{
                                file: docFile,
                                digest: createHash('sha256').update(docText).digest('hex'),
                                id: 'install',
                                occurrence: 0,
                                branch: 'bugfix/install',
                                base: 'develop',
                                after: 'merge',
                                status: 'held',
                                tasks: [{
                                    id: 'fix',
                                    profile: 'anthropic-opus-5.5',
                                    status: 'done',
                                    sessionId: 's1',
                                    startCommit: baseOid,
                                    endCommit: topicOid,
                                    rounds: 0,
                                    turns: 1,
                                    attempt: 1,
                                    result: {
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
                            location: 'keep.txt:1',
                            affects: 'operator',
                            trigger: 'rare',
                            consequence: 'operator',
                            evidence: 'keep.txt:1',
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

                            if (expectMode === 'plain') {
                                // Surviving 02751 parent causes Git to recreate pkg & nested with 02000 setgid bit;
                                // a gate requiring plain 0755 MUST fail BEFORE publication with zero receipt!
                                assert.equal(
                                    first.outcome,
                                    'gate-failed',
                                    `${depRoot}/plain: isolated gate must observe inherited ${sgidOctal} and reject ${baseOctal} gate before publish (got ${first.outcome})`,
                                );
                                assert.equal(git(root, 'rev-parse', 'develop'), baseOid);
                                assert.equal(git(root, 'for-each-ref', '--format=%(objectname)', 'refs/lad/receipts'), '');
                            } else {
                                // A gate requiring the true inherited setgid mode MUST pass isolated gating, publish,
                                // emit the exact receipt, AND pass identically on the live installed checkout!
                                assert.equal(
                                    first.outcome,
                                    'held-decision',
                                    `${depRoot}/setgid: isolated gate must observe inherited ${sgidOctal} and hold for decision (got ${first.outcome}: ${first.message})`,
                                );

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
                                        requestId: `accept-${depRoot}-${expectMode}`,
                                        run: decision.run,
                                        occurrence: decision.occurrence,
                                        revision: decision.revision,
                                        group: decision.group,
                                        decisions: [{ subject: decision.subjects[0]!.subject, choice: 'Accept', reason: 'Accept risk' }],
                                    },
                                });

                                assert.equal(second.outcome, 'published', `${depRoot}/setgid: must publish cleanly`);
                                const installed = git(root, 'rev-parse', 'develop');
                                const receipt = git(root, 'for-each-ref', '--format=%(objectname)', 'refs/lad/receipts');
                                const liveGate = spawnSync('sh', ['-c', gateCmd], { cwd: root });

                                assert.notEqual(installed, baseOid);
                                assert.equal(receipt, installed);
                                assert.equal(liveGate.status, 0, `${depRoot}/setgid: identical gate must pass on installed checkout`);
                            }
                        } finally {
                            lease.release();
                        }
                    } finally {
                        try { chmodSync(join(root, depRoot), 0o755); } catch { /* ignore */ }
                        try { chmodSync(join(root, pkg), 0o755); } catch { /* ignore */ }
                        try { chmodSync(join(root, nested), 0o755); } catch { /* ignore */ }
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

    it('blocks CFO budget, company policy, and board agreement riders while parking database lock-release and scheduler restart triggers (AU-10)', () => {
        const run: PunchListRun = {
            occurrence: 0,
            file: '/tmp/list.json',
            digest: 'abc',
            id: 'routing-a12',
            branch: 'bugfix/routing-a12',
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
                title: 'Rare critical F-2',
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

            assert.equal(split.parked.length + split.blocking.length, 1, `exactly one bucket for: ${ask}`);

            return split.parked.length === 1 ? 'park' : 'block';
        };

        const cases: [string, 'park' | 'block'][] = [
            // Governance, financial, policy, and board riders MUST block immediately:
            ['duplicate notifications within the budget set by the CFO', 'block'],
            ['duplicate notifications as permitted by company policy', 'block'],
            ['duplicate notifications on the condition that the board agrees', 'block'],
            ['duplicate notifications with written consent from legal', 'block'],
            ['duplicate notifications contingent on finance approval', 'block'],
            ['duplicate notifications once the steering committee votes', 'block'],
            ['duplicate notifications pending counsel sign-off', 'block'],
            ['duplicate notifications in accordance with corporate policy', 'block'],
            ['duplicate notifications per the quarterly budget', 'block'],
            // Unstructured free-form prose fails closed offline without a Layer-2 classifier:
            ['duplicate notifications after a worker releases a database lock', 'block'],
            ['duplicate notifications after a worker releases a lock', 'block'],
            ['duplicate notifications after a worker releases an exclusive row lock', 'block'],
            ['duplicate notifications after a semaphore is released', 'block'],
            ['duplicate notifications during a scheduler restart', 'block'],
            ['duplicate notifications during a leader election', 'block'],
            ['duplicate notifications once a worker exhausts its retry budget', 'block'],
            ['duplicate notifications when the client retries', 'block'],
            ['a retention policy mismatch', 'block'],
        ];

        for (const [desc, expected] of cases) {
            const ask = `For F-2, should we accept the risk of ${desc}?`;

            assert.equal(route(ask), expected, `unexpected routing for "${desc}"`);
        }
        assert.equal(route('For F-2, should we accept or fix it?'), 'park');
    });

    it('fails closed on unprovenanced clones without runId and on existing-task relative paths when repository ownership cannot be verified (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const prevAuthor = process.env['GIT_AUTHOR_DATE'];
        const prevCommitter = process.env['GIT_COMMITTER_DATE'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a12-au34-'));

        try {
            process.env['GIT_AUTHOR_DATE'] = '2026-11-27T00:00:00Z';
            process.env['GIT_COMMITTER_DATE'] = '2026-11-27T00:00:00Z';

            const makeSiblingPair = (label: string): { rootA: string; rootB: string; baseOid: string; topicOid: string; stateA: string; stateB: string } => {
                const pairDir = join(workDir, label);
                const rootA = join(pairDir, 'A');
                const rootB = join(pairDir, 'B');
                const stateA = join(pairDir, 'stateA');
                const stateB = join(pairDir, 'stateB');

                mkdirSync(rootA, { recursive: true });
                mkdirSync(stateA, { recursive: true });
                mkdirSync(stateB, { recursive: true });

                git(rootA, 'init', '--quiet', '--initial-branch=develop');
                git(rootA, 'config', 'user.email', 'test@example.com');
                git(rootA, 'config', 'user.name', 'Test');
                writeFileSync(join(rootA, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
                writeFileSync(join(rootA, 'tracked.txt'), 'v1\n');
                git(rootA, 'add', '--all');
                git(rootA, 'commit', '--quiet', '-m', ':tada: Base');
                const baseOid = git(rootA, 'rev-parse', 'HEAD');

                git(rootA, 'switch', '--quiet', '-c', 'bugfix/sibling');
                writeFileSync(join(rootA, 'tracked.txt'), 'v2\n');
                git(rootA, 'add', 'tracked.txt');
                git(rootA, 'commit', '--quiet', '-m', ':bug: Shared commit');
                const topicOid = git(rootA, 'rev-parse', 'HEAD');
                git(rootA, 'switch', '--quiet', 'develop');

                // Clone B from A so both repositories share identical Git commit SHAs, but ONLY A has local-guide.md!
                git(pairDir, 'clone', '--quiet', rootA, rootB);
                git(rootB, 'fetch', '--quiet', 'origin', 'bugfix/sibling:bugfix/sibling');
                writeFileSync(join(rootA, 'local-guide.md'), 'Only present in A.\n');

                return { rootA, rootB, baseOid, topicOid, stateA, stateB };
            };

            const mkTaskRun = (id: string, startCommit: string | null, endCommit: string | null, pending = false): PunchListRun['tasks'][number] => ({
                id,
                profile: 'anthropic-opus-5.5',
                status: pending ? 'pending' : 'done',
                sessionId: null,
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

            // Scenario 1: Missing guide on ADDED task -> structuredClone of B without runId MUST fail closed even when A is in XDG_STATE_HOME!
            {
                const { rootA, rootB, baseOid, topicOid, stateA, stateB } = makeSiblingPair('added-guide');
                const baseList: PunchList = {
                    schemaVersion: 1,
                    id: 'sibling',
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'Sibling',
                    goal: 'Never borrow sibling checkout.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    tasks: [{
                        id: 'build',
                        title: 'Build',
                        mode: 'NOTES_REVIEW',
                        allowed: 'read-only',
                        goal: 'Build.',
                        steps: ['Build.'],
                        outcomes: ['Done.'],
                    }],
                };
                const baseText = JSON.stringify(baseList);
                const baseDigest = createHash('sha256').update(baseText).digest('hex');
                const sharedFile = join(workDir, 'added-guide-list.json');

                writeFileSync(sharedFile, baseText);
                const extendedText = JSON.stringify({
                    ...baseList,
                    tasks: [
                        ...baseList.tasks,
                        {
                            id: 'next',
                            title: 'Next',
                            mode: 'NOTES_REVIEW',
                            allowed: 'read-only',
                            goal: 'Read guide.',
                            steps: ['Read.'],
                            outcomes: ['Done.'],
                            readFirst: [{ path: 'local-guide.md', role: 'reference' }],
                        },
                    ],
                });

                process.env['XDG_STATE_HOME'] = stateA;
                const storeA = RunStore.reserve(rootA);

                storeA.save({
                    runId: storeA.runId,
                    repository: rootA,
                    createdAt: '2026-11-27T00:00:00.000Z',
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [{
                        file: sharedFile,
                        digest: baseDigest,
                        id: 'sibling',
                        occurrence: 0,
                        branch: 'bugfix/sibling',
                        base: 'develop',
                        after: 'hold',
                        status: 'held',
                        tasks: [mkTaskRun('build', baseOid, topicOid)],
                    }],
                });

                process.env['XDG_STATE_HOME'] = stateB;
                const storeB = RunStore.reserve(rootB);

                storeB.save({
                    runId: storeB.runId,
                    repository: rootB,
                    createdAt: '2026-11-27T00:00:01.000Z',
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [{
                        file: sharedFile,
                        digest: baseDigest,
                        id: 'sibling',
                        occurrence: 0,
                        branch: 'bugfix/sibling',
                        base: 'develop',
                        after: 'hold',
                        status: 'held',
                        tasks: [mkTaskRun('build', baseOid, topicOid)],
                    }],
                });

                // Point XDG_STATE_HOME at A's state home and structuredClone B's loaded run (stripping WeakMap provenance and non-enumerable runId).
                process.env['XDG_STATE_HOME'] = stateA;
                const clonedNoIdB = structuredClone(storeB.load().punchLists[0]!);

                delete clonedNoIdB.runId;
                assert.throws(
                    () => extendRun(clonedNoIdB, extendedText, [mkTaskRun('next', null, null, true)], [], {}),
                    /repositoryRoot|storeDirectory/i,
                    'unprovenanced structuredClone of B without runId must fail closed rather than borrowing A from XDG_STATE_HOME',
                );
                assert.deepEqual(clonedNoIdB.tasks.map((t) => t.id), ['build']);
                assert.equal(clonedNoIdB.digest, baseDigest);
            }

            // Scenario 2: Missing guide moved to EXISTING task (`build.readFirst`) -> MUST fail closed for
            // copy-id, copy-no-id, AND commit-less RunStore.load() entries whenever repository root is unresolved!
            for (const withCommits of [true, false] as const) {
                const { rootA, rootB, baseOid, topicOid, stateA, stateB } = makeSiblingPair(`existing-guide-${withCommits}`);
                const baseList: PunchList = {
                    schemaVersion: 1,
                    id: 'sibling',
                    kind: 'bugfix',
                    after: 'hold',
                    title: 'Sibling existing guide',
                    goal: 'Validate existing-task relative paths when repo is unresolved.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    tasks: [{
                        id: 'build',
                        title: 'Build',
                        mode: 'NOTES_REVIEW',
                        allowed: 'read-only',
                        goal: 'Read guide.',
                        steps: ['Read.'],
                        outcomes: ['Done.'],
                        readFirst: [{ path: 'local-guide.md', role: 'reference' }],
                    }],
                };
                const baseText = JSON.stringify(baseList);
                const baseDigest = createHash('sha256').update(baseText).digest('hex');
                const sharedFile = join(workDir, `existing-guide-list-${withCommits}.json`);

                writeFileSync(sharedFile, baseText);
                const extendedText = JSON.stringify({
                    ...baseList,
                    tasks: [
                        ...baseList.tasks,
                        {
                            id: 'next',
                            title: 'Next',
                            mode: 'NOTES_REVIEW',
                            allowed: 'read-only',
                            goal: 'Follow up.',
                            steps: ['Check.'],
                            outcomes: ['Done.'],
                        },
                    ],
                });

                const buildTask = () => (withCommits ? mkTaskRun('build', baseOid, topicOid, false) : mkTaskRun('build', null, null, true));

                process.env['XDG_STATE_HOME'] = stateA;
                const storeA = RunStore.reserve(rootA);

                storeA.save({
                    runId: storeA.runId,
                    repository: rootA,
                    createdAt: '2026-11-27T00:00:00.000Z',
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [{
                        file: sharedFile,
                        digest: baseDigest,
                        id: 'sibling',
                        occurrence: 0,
                        branch: 'bugfix/sibling',
                        base: 'develop',
                        after: 'hold',
                        status: 'held',
                        tasks: [buildTask()],
                    }],
                });

                process.env['XDG_STATE_HOME'] = stateB;
                const storeB = RunStore.reserve(rootB);

                storeB.save({
                    runId: storeB.runId,
                    repository: rootB,
                    createdAt: '2026-11-27T00:00:01.000Z',
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [{
                        file: sharedFile,
                        digest: baseDigest,
                        id: 'sibling',
                        occurrence: 0,
                        branch: 'bugfix/sibling',
                        base: 'develop',
                        after: 'hold',
                        status: 'held',
                        tasks: [buildTask()],
                    }],
                });

                // Switch XDG_STATE_HOME to A's state home while testing B's entries.
                process.env['XDG_STATE_HOME'] = stateA;

                const copyWithIdB: PunchListRun = { ...structuredClone(storeB.load().punchLists[0]!), runId: storeB.runId };
                assert.throws(
                    () => extendRun(copyWithIdB, extendedText, [mkTaskRun('next', null, null, true)], [], {}),
                    /repositoryRoot|storeDirectory/i,
                    `withCommits=${withCommits}: copy-id of B must fail closed on existing-task relative readFirst`,
                );

                const copyNoIdB = structuredClone(storeB.load().punchLists[0]!);

                delete copyNoIdB.runId;
                assert.throws(
                    () => extendRun(copyNoIdB, extendedText, [mkTaskRun('next', null, null, true)], [], {}),
                    /repositoryRoot|storeDirectory/i,
                    `withCommits=${withCommits}: copy-no-id of B must fail closed on existing-task relative readFirst`,
                );

                if (!withCommits) {
                    const loadedCommitlessB = storeB.load().punchLists[0]!;
                    assert.throws(
                        () => extendRun(loadedCommitlessB, extendedText, [mkTaskRun('next', null, null, true)], [], {}),
                        /repositoryRoot|storeDirectory/i,
                        'commit-less RunStore.load() of B must fail closed on existing-task relative readFirst',
                    );

                    const loadedCommitlessA = storeA.load().punchLists[0]!;
                    assert.throws(
                        () => extendRun(loadedCommitlessA, extendedText, [mkTaskRun('next', null, null, true)], [], {}),
                        /repositoryRoot|storeDirectory/i,
                        'commit-less RunStore.load() of A must fail closed on existing-task relative readFirst',
                    );
                }

                // Explicit authority still accepts A and rejects B cleanly!
                const explicitA = storeA.load().punchLists[0]!;
                assert.doesNotThrow(
                    () => extendRun(explicitA, extendedText, [mkTaskRun('next', null, null, true)], [], { repositoryRoot: rootA }),
                    `withCommits=${withCommits}: explicit repositoryRoot A must accept`,
                );
                assert.deepEqual(explicitA.tasks.map((t) => t.id), ['build', 'next']);

                const explicitB = storeB.load().punchLists[0]!;
                assert.throws(
                    () => extendRun(explicitB, extendedText, [mkTaskRun('next', null, null, true)], [], { repositoryRoot: rootB }),
                    /local-guide\.md.*does not exist/i,
                    `withCommits=${withCommits}: explicit repositoryRoot B must reject missing local-guide.md`,
                );
            }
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

    it('scopes source-tag attribution by enclosing describe/suite hierarchy so shared leaf display names across sibling suites never cross-credit (AU-12)', async () => {
        const scenarios: { kind: string; code: string; expectCreditWhenRed0: boolean | null }[] = [
            {
                kind: 'sharedLeafDisplayNamesAcrossSiblingSuites',
                code: [
                    "import test, { describe } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import fs from 'node:fs';",
                    "const counts = JSON.parse(fs.readFileSync('counts.json', 'utf8'));",
                    "const prefix = 'rate ';",
                    'const withMarker = (s) => prefix + s.trim().toLowerCase();',
                    "describe('Tax', () => {",
                    "  for (const unit of [' JpY ', ' CaD ']) {",
                    '    // [R-17]',
                    "    test('rate ' + unit.trim().toLowerCase(), () => assert.equal(counts[0], 0));",
                    '  }',
                    '});',
                    "describe('Discount', () => {",
                    "  for (const unit of [' JpY ', ' CaD ']) {",
                    '    test(withMarker(unit), () => assert.equal(counts[1], 0));',
                    '  }',
                    '});',
                    '',
                ].join('\n'),
                expectCreditWhenRed0: true,
            },
            {
                kind: 'doublyNestedSharedInnerSuiteNames',
                code: [
                    "import test, { describe } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import fs from 'node:fs';",
                    "const counts = JSON.parse(fs.readFileSync('counts.json', 'utf8'));",
                    "describe('Billing', () => {",
                    "  describe('Tax', () => {",
                    "    for (const unit of [' JpY ', ' CaD ']) {",
                    '      // [R-17]',
                    "      test('rate ' + unit.trim().toLowerCase(), () => assert.equal(counts[0], 0));",
                    '    }',
                    '  });',
                    '});',
                    "describe('Invoice', () => {",
                    "  describe('Tax', () => {",
                    "    for (const unit of [' JpY ', ' CaD ']) {",
                    "      test('rate ' + unit.trim().toLowerCase(), () => assert.equal(counts[1], 0));",
                    '    }',
                    '  });',
                    '});',
                    '',
                ].join('\n'),
                expectCreditWhenRed0: true,
            },
            {
                kind: 'opaqueDynamicSuiteNamesFailClosed',
                code: [
                    "import test, { describe } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import fs from 'node:fs';",
                    "const counts = JSON.parse(fs.readFileSync('counts.json', 'utf8'));",
                    "const suiteA = (k) => 'group ' + k;",
                    "const suiteB = (k) => 'group ' + k;",
                    "describe(suiteA('alpha'), () => {",
                    '  // [R-17]',
                    "  test('rate jpy', () => assert.equal(counts[0], 0));",
                    '});',
                    "describe(suiteB('beta'), () => {",
                    "  test('rate jpy', () => assert.equal(counts[1], 0));",
                    '});',
                    '',
                ].join('\n'),
                expectCreditWhenRed0: null,
            },
        ];

        for (const scenario of scenarios) {
            for (const redIndex of [0, 1] as const) {
                const root = mkdtempSync(join(tmpdir(), `lad-a12-au12-${scenario.kind}-${redIndex}-`));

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
                    writeFileSync(join(root, 'test/cost.mjs'), scenario.code);

                    const counts = [0, 0];

                    counts[redIndex] = 1;
                    writeFileSync(join(root, 'counts.json'), JSON.stringify(counts));
                    git(root, 'add', '--all');
                    git(root, 'commit', '--quiet', '-m', ':test_tube: Exercise nested suites');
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
                            `${scenario.kind} (redIndex=1): untagged sibling suite failure MUST NOT earn credit`,
                        );
                    } else if (scenario.expectCreditWhenRed0 !== null) {
                        assert.equal(
                            credited,
                            scenario.expectCreditWhenRed0,
                            `${scenario.kind} (redIndex=0): tagged suite failure MUST earn credit`,
                        );
                    }
                } finally {
                    rmSync(root, { recursive: true, force: true });
                }
            }
        }
    });

    it('attributes source tags in a repository with more test files than the imported-module limit (AU-12)', async () => {
        for (const redIndex of [0, 1] as const) {
            const root = mkdtempSync(join(tmpdir(), `lad-a12-au12-many-files-${redIndex}-`));

            try {
                git(root, 'init', '--quiet', '--initial-branch=develop');
                git(root, 'config', 'user.email', 'test@example.com');
                git(root, 'config', 'user.name', 'Test');
                const cmd = `env -u NODE_TEST_CONTEXT REQUIREMENT={ids} ${JSON.stringify(process.execPath)} --test --test-reporter=junit --test-reporter-destination=observed.xml test/zz-cost.mjs`;

                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                    gate: ['true'],
                    defaultProfile: 'anthropic-opus-5.5',
                    requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: cmd, report: 'observed.xml' },
                }));
                writeFileSync(join(root, '.gitignore'), 'observed.xml\n');
                mkdirSync(join(root, 'test'), { recursive: true });

                // More test files than the imported-module limit, named to come before the tagged file.
                for (let index = 0; index < 140; index += 1) {
                    writeFileSync(
                        join(root, `test/aa-filler-${String(index).padStart(3, '0')}.mjs`),
                        `import test from 'node:test';\ntest('filler ${index}', () => {});\n`,
                    );
                }

                writeFileSync(join(root, 'test/zz-cost.mjs'), [
                    "import test from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import fs from 'node:fs';",
                    "const counts = JSON.parse(fs.readFileSync('counts.json', 'utf8'));",
                    '// [R-17]',
                    "test('rate jpy', () => assert.equal(counts[0], 0));",
                    "test('rate cad', () => assert.equal(counts[1], 0));",
                    '',
                ].join('\n'));

                const counts = [0, 0];

                counts[redIndex] = 1;
                writeFileSync(join(root, 'counts.json'), JSON.stringify(counts));
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':test_tube: Exercise many test files');
                const startOid = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', '-c', 'bugfix/cost');
                writeFileSync(join(root, 'counts.json'), JSON.stringify([0, 0]));
                git(root, 'add', 'counts.json');
                git(root, 'commit', '--quiet', '-m', ':bug: Fix rounding');

                const task: PunchList['tasks'][number] = {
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
                    tasks: [task],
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
                    task,
                    run: taskRun,
                    result: taskRun.result!,
                    log: () => {},
                }, startOid);
                const credited = proofRes.proofs.some((p) => p.onStartCommit === 'failed') && proofRes.failures.length === 0;

                assert.equal(proofRes.unavailableHold, undefined);
                assert.equal(
                    credited,
                    redIndex === 0,
                    redIndex === 0
                        ? 'a failure of the tagged test on the start commit must earn credit'
                        : 'a failure of only the untagged neighbor must not earn credit',
                );
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        }
    });

    it('matches a Pest case whose JUnit file attribute ends in ::<test name> to its own source file (AU-12)', async () => {
        for (const redIndex of [0, 1] as const) {
            const root = mkdtempSync(join(tmpdir(), `lad-a12-au12-pest-file-${redIndex}-`));

            try {
                git(root, 'init', '--quiet', '--initial-branch=develop');
                git(root, 'config', 'user.email', 'test@example.com');
                git(root, 'config', 'user.name', 'Test');
                // Writes a JUnit report as Pest does: file="<path>::<test name>".
                writeFileSync(join(root, 'report.mjs'), [
                    "import fs from 'node:fs';",
                    "const counts = JSON.parse(fs.readFileSync('counts.json', 'utf8'));",
                    "const names = ['rate jpy', 'rate cad'];",
                    'const cases = names.map((name, i) => {',
                    "    const file = `tests/CostTest.php::${name}`;",
                    "    const failure = counts[i] === 0 ? '' : '<failure type=\"PHPUnit\\\\Framework\\\\ExpectationFailedException\">Failed asserting that 1 is identical to 0.</failure>';",
                    "    return `<testcase name=\"${name}\" file=\"${file}\" class=\"Tests\\\\CostTest\" classname=\"Tests.CostTest\" assertions=\"1\" time=\"0.01\">${failure}</testcase>`;",
                    '});',
                    'const failed = counts.filter((c) => c !== 0).length;',
                    "const counted = `tests=\"2\" failures=\"${failed}\" errors=\"0\"`;",
                    "fs.writeFileSync('observed.xml', `<?xml version=\"1.0\"?><testsuites><testsuite name=\"${process.cwd()}/phpunit.xml\" ${counted}><testsuite name=\"Feature\" ${counted}><testsuite name=\"Tests\\\\CostTest\" file=\"tests/CostTest.php\" ${counted}>${cases.join('')}</testsuite></testsuite></testsuite></testsuites>`);",
                    'process.exit(failed === 0 ? 0 : 1);',
                    '',
                ].join('\n'));

                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                    gate: ['true'],
                    defaultProfile: 'anthropic-opus-5.5',
                    requirementTests: {
                        paths: ['tests'],
                        tag: "group\\([^)]*['\"]{id}['\"]",
                        run: `${JSON.stringify(process.execPath)} report.mjs {ids}`,
                        report: 'observed.xml',
                    },
                }));
                writeFileSync(join(root, '.gitignore'), 'observed.xml\n');
                mkdirSync(join(root, 'tests'), { recursive: true });
                writeFileSync(join(root, 'tests/CostTest.php'), [
                    '<?php',
                    '',
                    "test('rate cad', function () { expect(1)->toBe(1); });",
                    '',
                    "test('rate jpy', function () { expect(1)->toBe(1); })->group('R-17');",
                    '',
                ].join('\n'));
                // Every Laravel project has a TestCase class under tests/. Its class counts as an explicit suite,
                // so when a case matches no file, the cases of tests/CostTest.php match no declaration.
                writeFileSync(join(root, 'tests/TestCase.php'), [
                    '<?php',
                    '',
                    'namespace Tests;',
                    '',
                    'abstract class TestCase extends \\PHPUnit\\Framework\\TestCase',
                    '{',
                    '}',
                    '',
                ].join('\n'));

                const counts = [0, 0];

                counts[redIndex] = 1;
                writeFileSync(join(root, 'counts.json'), JSON.stringify(counts));
                git(root, 'add', '--all');
                git(root, 'commit', '--quiet', '-m', ':test_tube: Exercise Pest file attributes');
                const startOid = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', '-c', 'bugfix/cost');
                writeFileSync(join(root, 'counts.json'), JSON.stringify([0, 0]));
                git(root, 'add', 'counts.json');
                git(root, 'commit', '--quiet', '-m', ':bug: Fix rounding');

                const task: PunchList['tasks'][number] = {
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
                    tasks: [task],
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
                    task,
                    run: taskRun,
                    result: taskRun.result!,
                    log: () => {},
                }, startOid);
                const credited = proofRes.proofs.some((p) => p.onStartCommit === 'failed') && proofRes.failures.length === 0;

                assert.equal(proofRes.unavailableHold, undefined);
                assert.equal(
                    credited,
                    redIndex === 0,
                    redIndex === 0
                        ? `a failure of the tagged test on the start commit must earn credit: ${proofRes.failures.join('; ')}`
                        : 'a failure of only the untagged neighbor must not earn credit',
                );
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        }
    });

    it('preserves direct CR character references while rejecting DTD entity declarations and billion-laughs bombs (AU-13)', () => {
        const candidateXml = '<?xml version="1.0"?><testsuite tests="1" failures="0"><testcase name="t" classname="S"/></testsuite>';

        for (const standalone of ['yes', 'no'] as const) {
            const directXml = `<?xml version="1.0" standalone="${standalone}"?><testsuite tests="1" failures="1"><testcase name="t" classname="S"><failure type="AssertionError" message="fail">before&#13;after</failure></testcase></testsuite>`;
            const parsedDirect = parseJUnitReport(directXml);

            assert.equal(parsedDirect.valid, true, `standalone=${standalone}: direct &#13; must parse`);
            assert.equal(parsedDirect.cases[0]?.body, 'before\rafter');

            const spec = { specDigest: 'd', subject: 'requirement' as const, id: 'R-1', adverseSignature: 'before\rafter' };
            const directVerdict = evaluateProofWitness(spec, { exitCode: 1, reportXml: directXml }, { exitCode: 0, reportXml: candidateXml });

            assert.equal(directVerdict.credited, true, `standalone=${standalone}: direct CR must earn credit`);
        }

        const entityXml = '<?xml version="1.0"?><!DOCTYPE testsuite [<!ENTITY e "before&#13;after">]><testsuite tests="1" failures="1"><testcase name="t" classname="S"><failure type="AssertionError">&e;</failure></testcase></testsuite>';

        assert.equal(parseJUnitReport(entityXml).valid, false, 'DOCTYPE/DTD must be rejected');

        const bombXml = [
            '<?xml version="1.0"?>',
            '<!DOCTYPE testsuite [',
            '<!ENTITY l0 "lololololo">',
            '<!ENTITY l1 "&l0;&l0;&l0;&l0;&l0;&l0;&l0;&l0;&l0;&l0;">',
            '<!ENTITY l2 "&l1;&l1;&l1;&l1;&l1;&l1;&l1;&l1;&l1;&l1;">',
            '<!ENTITY l3 "&l2;&l2;&l2;&l2;&l2;&l2;&l2;&l2;&l2;&l2;">',
            '<!ENTITY l4 "&l3;&l3;&l3;&l3;&l3;&l3;&l3;&l3;&l3;&l3;">',
            '<!ENTITY l5 "&l4;&l4;&l4;&l4;&l4;&l4;&l4;&l4;&l4;&l4;">',
            ']>',
            '<testsuite tests="1" failures="1"><testcase name="t" classname="S"><failure type="AssertionError">&l5;</failure></testcase></testsuite>',
        ].join('');
        const parsedBomb = parseJUnitReport(bombXml);

        assert.equal(parsedBomb.valid, false, 'exponential entity amplification bomb must still be rejected');
        assert.match(parsedBomb.reason ?? '', /DOCTYPE\/DTD|expansion limit/i);
    });

    it('keeps pre-Wave unstamped legacy origins on attempt 1 across resubmissions and rejects pre-Wave foreign-run cached origins across chains, scorecards, and prompts (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a12-au38-'));

        try {
            const xdgHome = join(workDir, 'xdg-state');
            const root = join(workDir, 'repo');

            mkdirSync(xdgHome, { recursive: true });
            mkdirSync(root, { recursive: true });
            process.env['XDG_STATE_HOME'] = xdgHome;

            git(root, 'init', '--quiet', '--initial-branch=develop');
            git(root, 'config', 'user.email', 'test@example.com');
            git(root, 'config', 'user.name', 'Test');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
            writeFileSync(join(root, 'tracked.txt'), 'line 1\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Base');
            const c0 = git(root, 'rev-parse', 'HEAD');

            const commitStep = (content: string, msg: string): string => {
                writeFileSync(join(root, 'tracked.txt'), content);
                git(root, 'add', 'tracked.txt');
                git(root, 'commit', '--quiet', '-m', msg);

                return git(root, 'rev-parse', 'HEAD');
            };

            const c1 = commitStep('left\n', ':bug: Fix LEFT-1');
            const c2 = commitStep('right\n', ':bug: Fix RIGHT-1');
            const c3 = commitStep('first\n', ':bug: Fix F-1 in reconcile-first');
            const c4 = commitStep('second\n', ':bug: Fix F-1 in reconcile-second');

            const doc: PunchList = {
                schemaVersion: 1,
                id: 'batch.v2',
                kind: 'bugfix',
                after: 'hold',
                title: 'Pre-Wave legacy origins',
                goal: 'Scope legacy origins by attempt and run.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'source-left', title: 'Left', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'Left.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'source-right', title: 'Right', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'Right.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'reconcile-first', title: 'First', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'First.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'reconcile-second', title: 'Second', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'Second.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'inspect', title: 'Inspect', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', allowed: 'read-only', goal: 'Inspect.', steps: ['Inspect.'], outcomes: ['Done.'] },
                    { id: 'repair', title: 'Repair', mode: 'REMEDIATION', profile: 'anthropic-opus-5.5', allowed: 'code', goal: 'Repair.', steps: ['Repair.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listFile = join(workDir, 'batch.v2.json');
            const docText = JSON.stringify(doc);
            const docDigest = createHash('sha256').update(docText).digest('hex');

            writeFileSync(listFile, docText);
            const config = loadRepositoryConfig(root);

            const makeLegacyTask = (
                id: string,
                startCommit: string,
                endCommit: string,
                finding?: { id: string; title: string; fixed: boolean },
                legacyOrigin?: { finding: string; introducedBy: string; inFixOf: string[] },
            ): PunchListRun['tasks'][number] => ({
                id,
                profile: id === 'inspect' ? 'openai-gpt-6.2-astra' : 'anthropic-opus-5.5',
                status: id === 'repair' ? 'pending' : 'done',
                sessionId: null,
                startCommit,
                endCommit,
                rounds: 0,
                turns: id === 'repair' ? 0 : 1,
                attempt: 1,
                result: id === 'repair' ? null : {
                    status: 'done',
                    summary: 'Done.',
                    steps: [],
                    guidanceUsed: [],
                    findings: finding === undefined ? [] : [{
                        id: finding.id,
                        title: finding.title,
                        fixed: finding.fixed,
                        severity: 'high',
                        likelihood: 'routine',
                        confidence: 'confirmed',
                        lens: 'SECURITY',
                        location: 'tracked.txt:1',
                        proofTest: finding.fixed ? 'balance' : null,
                    }],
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
                // Pre-Wave archive format: NO `attempt` or `occurrence` stamped on persisted origins!
                ...(legacyOrigin === undefined ? {} : {
                    origins: [{
                        finding: legacyOrigin.finding,
                        location: 'tracked.txt:1',
                        commit: null,
                        introducedBy: legacyOrigin.introducedBy,
                        inFixOf: legacyOrigin.inFixOf,
                        missedBy: [],
                    }],
                }),
            });

            // Case 1: Genuine pre-Wave archive (unstamped `origins`) where `inspect` later resubmits as attempt 2
            // with an unrelated `A-1` that produces zero new origins.
            {
                const store = new RunStore(root, '20261119-001022');
                const state: RunState = {
                    runId: '20261119-001022',
                    repository: root,
                    createdAt: '2026-11-19T00:10:22.000Z',
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [{
                        file: listFile,
                        digest: docDigest,
                        id: 'batch.v2',
                        occurrence: 2,
                        branch: 'bugfix/batch.v2',
                        base: 'develop',
                        after: 'hold',
                        status: 'running',
                        tasks: [
                            makeLegacyTask('source-left', c0, c1, { id: 'LEFT-1', title: 'Left', fixed: true }),
                            makeLegacyTask('source-right', c1, c2, { id: 'RIGHT-1', title: 'Right', fixed: true }),
                            makeLegacyTask('reconcile-first', c2, c3, { id: 'F-1', title: 'See LEFT-1', fixed: true }, { finding: 'F-1', introducedBy: 'source-left', inFixOf: ['LEFT-1'] }),
                            makeLegacyTask('reconcile-second', c3, c4, { id: 'F-1', title: 'See RIGHT-1', fixed: true }, { finding: 'F-1', introducedBy: 'source-right', inFixOf: ['RIGHT-1'] }),
                            makeLegacyTask('inspect', c4, c4, { id: 'A-1', title: 'Unrelated resubmitted finding on attempt 2', fixed: false }, { finding: 'A-1', introducedBy: 'reconcile-second', inFixOf: ['F-1'] }),
                            makeLegacyTask('repair', c4, c4),
                        ],
                    }],
                };

                // Simulate attempt 2 resubmission on the resumed pre-Wave archive (keeping attempt 1's unstamped origin intact).
                state.punchLists[0]!.tasks[4]!.attempt = 2;
                store.save(state);

                const loaded = store.load();
                const run = loaded.punchLists[0]!;

                assert.deepEqual(
                    originChain(run, 'A-1', 'inspect', 2, loaded.runId),
                    ['A-1'],
                    'attempt 2 on a pre-Wave archive must not borrow attempt 1 unstamped origin parent',
                );

                const card = buildScorecard(loaded, [], [], false);
                const inspectOriginAttempts = card.origins.filter((o) => o.reportedBy === 'inspect').map((o) => o.attempt);

                assert.deepEqual(
                    inspectOriginAttempts,
                    [1],
                    'scorecard must retain pre-Wave unstamped legacy origin at attempt 1 instead of relabeling it as attempt 2',
                );

                const prompt = taskPrompt(doc, doc.tasks[5]!, run, config, root);

                assert.equal(
                    prompt.includes('It is a defect of the fix for F-1'),
                    false,
                    'remediation prompt for attempt 2 must not emit attempt 1 legacy origin',
                );
            }

            // Case 2: Genuine pre-Wave two-fixer archive where `inspect` cited a foreign-run reference naming
            // `reconcile-first`, while pre-Wave `develop` cached `introducedBy: "reconcile-second"` from bare `F-1`.
            {
                const store = new RunStore(root, '20261119-001023');
                const state: RunState = {
                    runId: '20261119-001022',
                    repository: root,
                    createdAt: '2026-11-19T00:10:22.000Z',
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [{
                        file: listFile,
                        digest: docDigest,
                        id: 'batch.v2',
                        occurrence: 2,
                        branch: 'bugfix/batch.v2',
                        base: 'develop',
                        after: 'hold',
                        status: 'running',
                        tasks: [
                            makeLegacyTask('source-left', c0, c1, { id: 'LEFT-1', title: 'Left', fixed: true }),
                            makeLegacyTask('source-right', c1, c2, { id: 'RIGHT-1', title: 'Right', fixed: true }),
                            makeLegacyTask('reconcile-first', c2, c3, { id: 'F-1', title: 'See source-left#1:finding:LEFT-1', fixed: true }, { finding: 'F-1', introducedBy: 'source-left', inFixOf: ['LEFT-1'] }),
                            makeLegacyTask('reconcile-second', c3, c4, { id: 'F-1', title: 'See source-right#1:RIGHT-1', fixed: true }, { finding: 'F-1', introducedBy: 'source-right', inFixOf: ['RIGHT-1'] }),
                            makeLegacyTask(
                                'inspect',
                                c4,
                                c4,
                                { id: 'A-1', title: '20251119-001022/2/batch.v2/reconcile-first/F-1#a1', fixed: false },
                                // Old `develop` ignored qualifiers and attributed bare `F-1` to the latest fixer (`reconcile-second`)!
                                { finding: 'A-1', introducedBy: 'reconcile-second', inFixOf: ['F-1'] },
                            ),
                            makeLegacyTask('repair', c4, c4),
                        ],
                    }],
                };

                store.save(state);

                const loaded = store.load();
                const run = loaded.punchLists[0]!;

                assert.deepEqual(
                    originChain(run, 'A-1', 'inspect', 1, loaded.runId),
                    ['A-1'],
                    'originChain must reject pre-Wave foreign-run cached origin even when cached introducedBy differs from referenced task',
                );

                const card = buildScorecard(loaded, [], [], false);

                assert.deepEqual(
                    card.origins.filter((o) => o.reportedBy === 'inspect'),
                    [],
                    'scorecard must suppress pre-Wave foreign-run cached origin',
                );

                const tail = tailSection(doc, run, doc.tasks[5]!, config.risk).join('\n');
                const prompt = taskPrompt(doc, doc.tasks[5]!, run, config, root);

                assert.equal(tail.includes('It is a defect of the fix for F-1'), false, 'tailSection must suppress pre-Wave foreign-run cached origin');
                assert.equal(tail.includes('Each fix in this chain caused the next defect'), false, 'tailSection must suppress pre-Wave foreign-run chain');
                assert.equal(prompt.includes('It is a defect of the fix for F-1'), false, 'resumed taskPrompt must suppress pre-Wave foreign-run cached origin');
                assert.equal(prompt.includes('Each fix in this chain caused the next defect'), false, 'resumed taskPrompt must suppress pre-Wave foreign-run chain');
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });
});
