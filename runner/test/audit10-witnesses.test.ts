import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateProofWitness, parseJUnitReport, proofChecks } from '../src/checks.ts';
import { planRun } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { extendRun, savePunchListCopy } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import type { CriticalSubjectCard } from '../src/kernel.ts';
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

    if (res.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
    }

    return res.stdout.trim();
}

function initMinimalRepo(prefix: string): string {
    const root = mkdtempSync(join(tmpdir(), prefix));

    git(root, 'init', '--quiet', '--initial-branch=develop');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
    writeFileSync(join(root, 'tracked.txt'), 'seed\n');
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Start');

    return root;
}

describe('Closing Audit 10 boundary witnesses', () => {
    it('never resurrects completed multi-owner runs across pointer tiers under equal timestamps or clock rollback (AU-26)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a10-au26-'));
        const RealDate = Date;

        try {
            const validList = {
                schemaVersion: 1,
                id: 'review',
                kind: 'chore',
                after: 'hold',
                title: 'Review',
                goal: 'Each note has a verdict.',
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
            const listFile = join(workDir, 'valid.json');
            writeFileSync(listFile, JSON.stringify(validList));

            for (const clockMode of ['equal-clock', 'rollback-clock'] as const) {
                const root = initMinimalRepo(`lad-a10-au26-${clockMode}-`);
                const adminDir = join(root, '.git', 'lad');
                const configLock = join(root, '.git', 'config.lock');
                const setTier = (tier: 1 | 2 | 3): void => {
                    chmodSync(adminDir, tier === 1 ? 0o755 : 0o555);

                    if (tier === 3) {
                        writeFileSync(configLock, 'unrelated owner');
                    } else if (existsSync(configLock)) {
                        rmSync(configLock);
                    }
                };

                try {
                    mkdirSync(adminDir, { recursive: true });

                    const ids = ['20250101-010101', '20250102-010101', '20250103-010101'];
                    const owners = ids.map((id, idx) => {
                        const vol = mkdtempSync(join(workDir, `vol-${clockMode}-${idx}-`));
                        const wt = mkdtempSync(join(workDir, `wt-${clockMode}-${idx}-`));

                        git(root, 'worktree', 'add', '--quiet', '--detach', wt);
                        process.env['XDG_STATE_HOME'] = vol;

                        const base = checkoutStateDirectory(wt);
                        const data: RunState = {
                            runId: id,
                            repository: wt,
                            status: 'held',
                            createdAt: `2025-01-0${idx + 1}T00:00:00.000Z`,
                            reason: null,
                            punchLists: [],
                        };

                        mkdirSync(join(base, id), { recursive: true });
                        writeFileSync(join(base, id, 'state.json'), JSON.stringify(data));
                        writeFileSync(join(base, 'current'), `${id}\n`);

                        return { id, vol, base, data };
                    });

                    const frozenMs = 1795000000000;
                    const rollbackMs = RealDate.now() - 60_000;
                    const installClock = (fixedMs: number): void => {
                        globalThis.Date = class extends RealDate {
                            constructor(...args: unknown[]) {
                                if (args.length > 0) super(...(args as [string | number]));
                                else super(fixedMs);
                            }

                            static override now(): number {
                                return fixedMs;
                            }
                        } as unknown as DateConstructor;
                    };

                    if (clockMode === 'equal-clock') {
                        installClock(frozenMs);
                    }

                    // Discover all 3 held legacy owners under Tier 2 (`git config`), matching tie10/clock10.
                    setTier(2);
                    for (const idx of [2, 1, 0]) {
                        process.env['XDG_STATE_HOME'] = owners[idx]!.vol;
                        RunStore.unfinished(root);
                    }

                    if (clockMode === 'rollback-clock') {
                        installClock(rollbackMs);
                    }

                    // Take all 3 volumes offline and verify all 3 remain tracked fail-closed.
                    for (const owner of owners) renameSync(owner.vol, `${owner.vol}-off`);
                    process.env['XDG_STATE_HOME'] = mkdtempSync(join(workDir, `cold-${clockMode}-`));
                    assert.deepEqual(RunStore.unfinished(root).map((entry) => entry.store.runId).sort(), ids);
                    assert.equal(planRun(root, [listFile]).punchLists.length, 0);

                    // Complete all 3 owners under Tier 3 (`info/lad-active-run.json`) in order [0, 1, 2],
                    // taking each back offline immediately after completion!
                    const liveIds = [...ids];

                    for (const idx of [0, 1, 2]) {
                        const owner = owners[idx]!;
                        setTier(3);
                        renameSync(`${owner.vol}-off`, owner.vol);

                        const store = new RunStore(root, owner.id, owner.base, { create: false, activateOnFirstSave: false });
                        store.save({ ...owner.data, status: 'done' });
                        assert.equal(store.load().status, 'done');

                        liveIds.splice(liveIds.indexOf(owner.id), 1);
                        assert.deepEqual(
                            RunStore.unfinished(root).map((entry) => entry.store.runId).sort(),
                            liveIds,
                            `${clockMode}: after completing ${owner.id}`,
                        );
                        assert.equal(
                            planRun(root, [listFile]).punchLists.length,
                            liveIds.length === 0 ? 1 : 0,
                            `${clockMode}: admission after completing ${owner.id}`,
                        );

                        renameSync(owner.vol, `${owner.vol}-off`);
                        assert.deepEqual(
                            RunStore.unfinished(root).map((entry) => entry.store.runId).sort(),
                            liveIds,
                            `${clockMode}: offline read after completing ${owner.id}`,
                        );
                        assert.equal(
                            planRun(root, [listFile]).punchLists.length,
                            liveIds.length === 0 ? 1 : 0,
                            `${clockMode}: offline admission after completing ${owner.id}`,
                        );
                    }

                    // Restore normal wall clock, unlock Tier 1, and confirm merged pointer has zero unfinished runs.
                    globalThis.Date = RealDate;
                    setTier(1);
                    process.env['XDG_STATE_HOME'] = mkdtempSync(join(workDir, `unlocked-${clockMode}-`));

                    const merged = readRepositoryActivePointer(root);
                    assert.ok(merged !== null);
                    assert.equal(merged.status, 'done');
                    assert.equal(merged.unfinishedRuns, undefined, `${clockMode}: completed pointer must not retain stale unfinishedRuns`);
                    assert.deepEqual((merged.completedRuns ?? []).map((entry) => entry.runId).sort(), ids);
                    assert.deepEqual(RunStore.unfinished(root), []);
                    assert.equal(planRun(root, [listFile]).punchLists.length, 1);

                    // Also test legacy pre-sequence equal-clock Tier 2 vs Tier 3 files directly:
                    // Tier 2 still carries stale unfinishedRuns at the exact same updatedAt while Tier 3 marks all 3 done.
                    const sameTs = '2026-11-27T12:00:00.000Z';
                    const legacyDone = {
                        runId: owners[2]!.id,
                        baseDirectory: owners[2]!.base,
                        directory: join(owners[2]!.base, owners[2]!.id),
                        status: 'done',
                        createdAt: owners[2]!.data.createdAt,
                        updatedAt: sameTs,
                        knownBaseDirectories: owners.map((o) => o.base),
                        completedRuns: owners.map((o) => ({ runId: o.id, baseDirectory: o.base, completedAt: sameTs })),
                    };
                    const legacyStale = {
                        runId: owners[2]!.id,
                        baseDirectory: owners[2]!.base,
                        directory: join(owners[2]!.base, owners[2]!.id),
                        status: 'held',
                        createdAt: owners[2]!.data.createdAt,
                        updatedAt: sameTs,
                        knownBaseDirectories: owners.map((o) => o.base),
                        unfinishedRuns: owners.map((o) => ({
                            runId: o.id, baseDirectory: o.base, directory: join(o.base, o.id),
                            status: 'held', createdAt: o.data.createdAt, updatedAt: sameTs,
                        })),
                    };
                    rmSync(join(adminDir, 'active-run.json'), { force: true });
                    git(root, 'config', '--local', 'lad.activeRun', JSON.stringify(legacyStale));
                    writeFileSync(join(root, '.git', 'info', 'lad-active-run.json'), JSON.stringify(legacyDone));

                    const legacyMerged = readRepositoryActivePointer(root);
                    assert.ok(legacyMerged !== null);
                    assert.equal(legacyMerged.status, 'done');
                    assert.equal(legacyMerged.unfinishedRuns, undefined, 'legacy equal-clock merge must drop stale unfinishedRuns');
                    assert.deepEqual(RunStore.unfinished(root), []);
                    assert.equal(planRun(root, [listFile]).punchLists.length, 1);
                } finally {
                    globalThis.Date = RealDate;
                    try { chmodSync(adminDir, 0o755); } catch { /* ignore */ }
                    try { rmSync(configLock, { force: true }); } catch { /* ignore */ }
                    rmSync(root, { recursive: true, force: true });
                }
            }
        } finally {
            globalThis.Date = RealDate;
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('invalidates cached gate receipts when an existing ignored dependency directory or root receives its first tracked child in C and drifts in mode (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a10-au11-'));

        try {
            process.env['XDG_STATE_HOME'] = join(workDir, 'xdg');

            for (const depRoot of ['vendor', 'node_modules'] as const) {
                for (const targetKind of ['package', 'root'] as const) {
                    const pkg = `${depRoot}/package`;
                    const targetRel = targetKind === 'package' ? pkg : depRoot;

                    for (const drift of [false, true] as const) {
                        const root = mkdtempSync(join(tmpdir(), `lad-a10-au11-${depRoot}-${targetKind}-${drift ? 'drift' : 'clean'}-`));

                        try {
                            const gateCmd = `test "$(stat -c %a ${targetRel})" = 750 && test -f ${pkg}/new.txt`;

                            git(root, 'init', '--quiet', '--initial-branch=develop');
                            git(root, 'config', 'user.email', 'test@example.com');
                            git(root, 'config', 'user.name', 'Test');
                            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                                gate: [gateCmd],
                                defaultProfile: 'anthropic-opus-5.5',
                            }));
                            writeFileSync(join(root, '.gitignore'), `${depRoot}/\n`);
                            writeFileSync(join(root, '.keep'), 'v1\n');
                            git(root, 'add', '--all');
                            git(root, 'commit', '--quiet', '-m', ':tada: Base without tracked dependency files');
                            const baseOid = git(root, 'rev-parse', 'HEAD');

                            // Topic branch introduces the FIRST tracked file inside the previously ignored directory tree.
                            git(root, 'switch', '--quiet', '-c', 'bugfix/incoming');
                            mkdirSync(join(root, pkg), { recursive: true });
                            writeFileSync(join(root, pkg, 'new.txt'), 'new\n');
                            git(root, 'add', '-f', `${pkg}/new.txt`);
                            git(root, 'commit', '--quiet', '-m', ':bug: Track first file under dependency tree');
                            const headOid = git(root, 'rev-parse', 'HEAD');

                            // Return to `develop` where `depRoot/package` exists ONLY as an ignored directory at mode 0750.
                            git(root, 'switch', '--quiet', 'develop');
                            mkdirSync(join(root, pkg), { recursive: true });
                            chmodSync(join(root, targetRel), 0o750);

                            const doc: PunchList = {
                                schemaVersion: 1,
                                id: 'incoming',
                                kind: 'bugfix',
                                after: 'merge',
                                title: 'Incoming tracked dependency directory',
                                goal: 'Bind existing ignored ancestor modes receiving first tracked child.',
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
                            const docFile = join(workDir, `incoming-${depRoot}-${targetKind}-${drift ? 'drift' : 'clean'}.json`);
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
                                    branch: 'bugfix/incoming',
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

                                assert.equal(first.outcome, 'held-decision', `${depRoot}/${targetKind}: first gate must pass at 0750 and hold for decision`);
                                assert.equal(git(root, 'rev-parse', 'develop'), baseOid);

                                if (drift) {
                                    chmodSync(join(root, targetRel), 0o700);
                                }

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
                                        requestId: `accept-${depRoot}-${targetKind}-${drift ? 'drift' : 'clean'}`,
                                        run: decision.run,
                                        occurrence: decision.occurrence,
                                        revision: decision.revision,
                                        group: decision.group,
                                        decisions: [{ subject: decision.subjects[0]!.subject, choice: 'Accept', reason: 'Accept risk' }],
                                    },
                                });

                                if (drift) {
                                    assert.equal(
                                        second.outcome,
                                        'gate-failed',
                                        `${depRoot}/${targetKind}: mode drift 0750->0700 on incoming tracked ancestor MUST invalidate cached receipt`,
                                    );
                                    assert.equal(git(root, 'rev-parse', 'develop'), baseOid);
                                    assert.equal(git(root, 'for-each-ref', '--format=%(objectname)', 'refs/lad/receipts'), '');
                                } else {
                                    assert.equal(
                                        second.outcome,
                                        'published',
                                        `${depRoot}/${targetKind}: unchanged 0750 incoming tracked ancestor MUST publish cleanly (got ${second.outcome}: ${second.message})`,
                                    );
                                    const installed = git(root, 'rev-parse', 'develop');
                                    const receipt = git(root, 'for-each-ref', '--format=%(objectname)', 'refs/lad/receipts');
                                    const liveGate = spawnSync('sh', ['-c', gateCmd], { cwd: root });

                                    assert.notEqual(installed, baseOid);
                                    assert.equal(receipt, installed);
                                    assert.equal(liveGate.status, 0, `${depRoot}/${targetKind}: gate command MUST pass on installed checkout`);
                                }
                            } finally {
                                lease.release();
                            }
                        } finally {
                            try { chmodSync(join(root, pkg), 0o700); } catch { /* ignore */ }
                            try { chmodSync(join(root, depRoot), 0o700); } catch { /* ignore */ }
                            rmSync(root, { recursive: true, force: true });
                        }
                    }
                }
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('blocks pending change-board or release approval riders while parking software exception and user retry triggers (AU-10)', () => {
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

            assert.equal(split.parked.length + split.blocking.length, 1, `exactly one bucket for: ${ask}`);

            return split.parked.length === 1 ? 'park' : 'block';
        };

        const cases: [string, 'park' | 'block'][] = [
            // Unstructured free-form prose fails closed offline without a Layer-2 classifier.
            ['after a retry times out', 'block'],
            ['before the cache expires', 'block'],
            ['until the lease expires', 'block'],
            ['while retrying a slow request', 'block'],
            ['after a worker restarts', 'block'],
            ['under concurrent load', 'block'],
            ['after a worker catches an exception', 'block'],
            ['when the user retries a failed request', 'block'],
            ['after a pending request times out', 'block'],
            ['after the team approves', 'block'],
            ['before the release', 'block'],
            ['under an approved exception', 'block'],
            ['after the change board signs off', 'block'],
            ['until production deployment', 'block'],
            ['after a worker restarts before the release', 'block'],
            ['under concurrent load until production deployment', 'block'],
            ['pending change-board approval', 'block'],
            ['subject to release approval', 'block'],
            ['awaiting security sign-off', 'block'],
            ['when the user approves the exception', 'block'],
        ];

        for (const [clause, expected] of cases) {
            const ask = `For F-2, should we accept the risk of duplicate notifications ${clause}?`;
            assert.equal(route(ask), expected, `unexpected routing for clause "${clause}"`);
        }

        assert.equal(route('For F-2, should we accept the risk of a retention policy mismatch?'), 'block');
        assert.equal(route('For F-2, should we accept or fix F-2?'), 'park');
    });

    it('fails closed on commit-less external shared lists across alternate state homes while preserving single-repo branch-mutation parity (AU-34)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a10-au34-'));

        try {
            const commonHome = join(workDir, 'common-state');
            const otherHome = join(workDir, 'other-state');
            const emptyHome = join(workDir, 'empty-state');
            mkdirSync(commonHome, { recursive: true });
            mkdirSync(otherHome, { recursive: true });
            mkdirSync(emptyHome, { recursive: true });

            const baseList: PunchList = {
                schemaVersion: 1,
                id: 'same',
                kind: 'bugfix',
                after: 'hold',
                title: 'Shared external list',
                goal: 'Never borrow another repository files across state homes.',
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

            const extendedText = JSON.stringify({
                ...baseList,
                tasks: [
                    ...baseList.tasks,
                    {
                        id: 'next',
                        title: 'Next',
                        mode: 'NOTES_REVIEW',
                        allowed: 'read-only',
                        goal: 'Read required file.',
                        steps: ['Read.'],
                        outcomes: ['Done.'],
                        readFirst: [{ path: 'required-relative.txt', role: 'reference' }],
                    },
                ],
            });
            const mkPending = (id: string): PunchListRun['tasks'][number] => ({
                id,
                profile: 'anthropic-opus-5.5',
                status: 'pending',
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

            const rootA = initMinimalRepo('lad-a10-au34-a-');
            const rootB = initMinimalRepo('lad-a10-au34-b-');

            try {
                writeFileSync(join(rootA, 'identity'), 'A\n');
                writeFileSync(join(rootA, 'required-relative.txt'), 'available in A only\n');
                git(rootA, 'add', 'identity');
                git(rootA, 'commit', '--quiet', '-m', ':wrench: Identify A');
                const headA = git(rootA, 'rev-parse', 'HEAD');

                writeFileSync(join(rootB, 'identity'), 'B\n');
                git(rootB, 'add', 'identity');
                git(rootB, 'commit', '--quiet', '-m', ':wrench: Identify B');

                // Save identical commit-less pending runs in DIFFERENT XDG_STATE_HOME roots.
                process.env['XDG_STATE_HOME'] = commonHome;
                const storeA = RunStore.reserve(rootA);
                const pendingRunA: PunchListRun = {
                    file: sharedFile,
                    digest: baseDigest,
                    id: 'same',
                    occurrence: 0,
                    branch: 'develop',
                    base: 'develop',
                    after: 'hold',
                    status: 'held',
                    tasks: [mkPending('build')],
                };
                storeA.save({
                    runId: storeA.runId,
                    repository: rootA,
                    createdAt: '2026-11-27T00:00:00.000Z',
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [pendingRunA],
                });

                process.env['XDG_STATE_HOME'] = otherHome;
                const storeB = RunStore.reserve(rootB);
                const pendingRunB: PunchListRun = {
                    file: sharedFile,
                    digest: baseDigest,
                    id: 'same',
                    occurrence: 0,
                    branch: 'develop',
                    base: 'develop',
                    after: 'hold',
                    status: 'held',
                    tasks: [mkPending('build')],
                };
                storeB.save({
                    runId: storeB.runId,
                    repository: rootB,
                    createdAt: '2026-11-27T00:00:01.000Z',
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [pendingRunB],
                });

                // 1. With XDG_STATE_HOME pointing at commonHome (only A visible), implicit extendRun
                //    MUST fail closed for BOTH B and A (never borrowing A's required-relative.txt for B!).
                process.env['XDG_STATE_HOME'] = commonHome;
                const loadedB = RunStore.latest(rootB)!;
                assert.equal(loadedB.directory, storeB.directory);

                const implicitB = loadedB.load().punchLists[0]!;
                assert.throws(
                    () => extendRun(implicitB, extendedText, [mkPending('next')], [], {}),
                    /repositoryRoot|storeDirectory/i,
                    'implicit extendRun on B must fail closed instead of borrowing A from common-state',
                );
                assert.deepEqual(implicitB.tasks.map((t) => t.id), ['build']);

                const implicitA = storeA.load().punchLists[0]!;
                assert.throws(
                    () => extendRun(implicitA, extendedText, [mkPending('next')], [], {}),
                    /repositoryRoot|storeDirectory/i,
                    'implicit extendRun on commit-less external run A must also fail closed',
                );
                assert.deepEqual(implicitA.tasks.map((t) => t.id), ['build']);

                // 2. Explicit repositoryRoot and storeDirectory options still succeed for A and reject for B.
                const explicitRepoA = storeA.load().punchLists[0]!;
                extendRun(explicitRepoA, extendedText, [mkPending('next')], [], { repositoryRoot: rootA });
                assert.deepEqual(explicitRepoA.tasks.map((t) => t.id), ['build', 'next']);

                const explicitStoreA = storeA.load().punchLists[0]!;
                extendRun(explicitStoreA, extendedText, [mkPending('next')], [], { storeDirectory: storeA.directory });
                assert.deepEqual(explicitStoreA.tasks.map((t) => t.id), ['build', 'next']);

                const explicitRepoB = loadedB.load().punchLists[0]!;
                assert.throws(
                    () => extendRun(explicitRepoB, extendedText, [mkPending('next')], [], { repositoryRoot: rootB }),
                    /required-relative\.txt/,
                );

                const explicitStoreB = loadedB.load().punchLists[0]!;
                assert.throws(
                    () => extendRun(explicitStoreB, extendedText, [mkPending('next')], [], { storeDirectory: loadedB.directory }),
                    /required-relative\.txt/,
                );

                // 3. Switching XDG_STATE_HOME to a third empty state home STILL fails closed on relative readFirst.
                process.env['XDG_STATE_HOME'] = emptyHome;
                const emptyHomeB = loadedB.load().punchLists[0]!;
                assert.throws(
                    () => extendRun(emptyHomeB, extendedText, [mkPending('next')], [], {}),
                    /repositoryRoot|storeDirectory/i,
                );

                // 4. Single-repo parity regression: when a saved run has concrete task commits under
                //    branch `bugfix/semantic` and the caller mutates `run.branch = run.base` in memory,
                //    implicit extendRun MUST still resolve the owning repository and reject missing relative readFirst!
                process.env['XDG_STATE_HOME'] = commonHome;
                const storeParity = RunStore.reserve(rootA);
                const parityRun: PunchListRun = {
                    runId: storeParity.runId,
                    file: sharedFile,
                    digest: baseDigest,
                    id: 'same',
                    occurrence: 0,
                    branch: 'bugfix/semantic',
                    base: 'develop',
                    after: 'hold',
                    status: 'held',
                    tasks: [{
                        ...mkPending('build'),
                        status: 'done',
                        sessionId: 's1',
                        startCommit: headA,
                        endCommit: headA,
                        turns: 1,
                        attempt: 1,
                    }],
                };
                storeParity.save({
                    runId: storeParity.runId,
                    repository: rootA,
                    createdAt: '2026-11-27T00:00:02.000Z',
                    status: 'held',
                    reason: null,
                    revision: 1,
                    punchLists: [parityRun],
                });

                const mutatedInMemory = structuredClone(parityRun);
                mutatedInMemory.branch = mutatedInMemory.base;
                const missingRelText = JSON.stringify({
                    ...baseList,
                    tasks: [
                        ...baseList.tasks,
                        {
                            id: 'next',
                            title: 'Next',
                            mode: 'NOTES_REVIEW',
                            allowed: 'read-only',
                            goal: 'Read absent file.',
                            steps: ['Read.'],
                            outcomes: ['Done.'],
                            readFirst: [{ path: 'absent.md', role: 'reference' }],
                        },
                    ],
                });
                assert.throws(
                    () => extendRun(mutatedInMemory, missingRelText, [mkPending('next')], [], {}),
                    /absent\.md/,
                    'in-memory branch mutation must not prevent commit-backed single-repo resolution',
                );
                assert.deepEqual(mutatedInMemory.tasks.map((t) => t.id), ['build']);

                // Control: existing file in rootA still succeeds on the in-memory branch-mutated run.
                const presentRelRun = structuredClone(parityRun);
                presentRelRun.branch = presentRelRun.base;
                extendRun(presentRelRun, extendedText, [mkPending('next')], [], {});
                assert.deepEqual(presentRelRun.tasks.map((t) => t.id), ['build', 'next']);
            } finally {
                rmSync(rootA, { recursive: true, force: true });
                rmSync(rootB, { recursive: true, force: true });
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('fails closed on multi-line opaque test declarations and helper calls taking string literal arguments instead of crediting failing untagged neighbors (AU-12)', async () => {
        const scenarios = [
            { kind: 'opaqueWithOptions', target: "withMarker(unit, 'ledger')", other: "withPrecision(unit, 'ledger')", multiLine: false, expectCreditWhenRed0: false },
            { kind: 'opaqueAcrossLines', target: 'withMarker(unit)', other: 'withPrecision(unit)', multiLine: true, expectCreditWhenRed0: false },
            { kind: 'staticAcrossLines', target: '`rate ${unit.trim().toLowerCase()}`', other: '`rate group ${unit.trim().toLowerCase()}`', multiLine: true, expectCreditWhenRed0: true },
        ] as const;

        for (const scenario of scenarios) {
            for (const redIndex of [0, 1] as const) {
                const root = mkdtempSync(join(tmpdir(), `lad-a10-au12-${scenario.kind}-${redIndex}-`));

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
                        `  test(${scenario.multiLine ? '\n    ' : ''}${expr}, () => assert.equal(counts[${i}], 0));`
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
                        decl(scenario.target, 0),
                        '',
                        decl(scenario.other, 1),
                        '}',
                        '',
                    ].join('\n'));
                    const counts = [0, 0];
                    counts[redIndex] = 1;
                    writeFileSync(join(root, 'counts.json'), JSON.stringify(counts));
                    git(root, 'add', '--all');
                    git(root, 'commit', '--quiet', '-m', ':test_tube: Exercise local currency rounding');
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
                    const expectedCredit = redIndex === 0 && scenario.expectCreditWhenRed0;

                    assert.equal(proofRes.unavailableHold, undefined);
                    assert.equal(
                        credited,
                        expectedCredit,
                        `${scenario.kind} (redIndex=${redIndex}): expected credited=${expectedCredit}, got ${credited} (failures=${JSON.stringify(proofRes.failures)})`,
                    );
                } finally {
                    rmSync(root, { recursive: true, force: true });
                }
            }
        }
    });

    it('rejects DTD parameter-entity and ATTLIST declarations across both standalone settings (AU-13)', () => {
        const red = '<testsuite><testcase name="check" classname="batch"><failure type="AssertionError">expected zero</failure></testcase></testsuite>';
        const green = '<testsuite><testcase name="check" classname="batch"/></testsuite>';
        const pe = '<!ENTITY % gap "">%gap;';

        for (const standalone of ['yes', 'no'] as const) {
            const dtd = `${pe}<!ATTLIST testsuite tests CDATA "1">`;
            const xml = `<?xml version="1.0" standalone="${standalone}"?><!DOCTYPE testsuite [${dtd}]>${red}`;
            const verdict = evaluateProofWitness(
                { specDigest: 'a10', subject: 'requirement', id: 'R-1', witnessedCaseIds: ['::batch::check'] },
                { reportXml: xml, exitCode: 1 },
                { reportXml: green, exitCode: 0 },
                { adapterConfigured: true },
            );

            assert.equal(verdict.credited, false, `standalone="${standalone}": DOCTYPE/DTD must fail closed`);
        }
    });

    it('follows Git include.path directives when reading repository known state roots for ledger ambiguity (AU-37)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-a10-au37-'));

        try {
            const stamp = '20261119-001022';
            const at = '2026-11-19T00:10:22.000Z';

            for (const keySpelling of ['lad.knownStateRoot', 'lad.knownstateroot', 'LAD.KNOWNSTATEROOT'] as const) {
                const root = initMinimalRepo(`lad-a10-au37-${keySpelling.toLowerCase()}-`);
                const wtA = mkdtempSync(join(workDir, `wtA-${keySpelling}-`));
                const wtB = mkdtempSync(join(workDir, `wtB-${keySpelling}-`));
                const xdg = mkdtempSync(join(workDir, `xdg-${keySpelling}-`));

                try {
                    process.env['XDG_STATE_HOME'] = xdg;
                    git(root, 'worktree', 'add', '--quiet', '--detach', wtA);
                    git(root, 'worktree', 'add', '--quiet', '--detach', wtB);

                    const makeState = (repoPath: string, noteText: string) => {
                        const listFile = join(workDir, `expense-${keySpelling}-${noteText.replace(/\s+/g, '-')}.json`);
                        const doc: PunchList = {
                            schemaVersion: 1,
                            id: 'expense.v2',
                            kind: 'bugfix',
                            after: 'hold',
                            title: 'Expense',
                            goal: 'Reconcile.',
                            authority: [{ path: 'ladstack.json', governs: 'config' }],
                            tasks: [{
                                id: 'reconcile',
                                title: 'Reconcile',
                                mode: 'CLOSING_AUDIT',
                                allowed: 'read-only',
                                goal: 'Reconcile.',
                                steps: ['Check.'],
                                outcomes: ['Checked.'],
                            }],
                        };
                        const text = JSON.stringify(doc);
                        writeFileSync(listFile, text);

                        const base = checkoutStateDirectory(repoPath);
                        const runDir = join(base, stamp);
                        mkdirSync(runDir, { recursive: true });
                        const state: RunState = {
                            runId: stamp,
                            createdAt: at,
                            revision: 1,
                            repository: repoPath,
                            status: 'done',
                            reason: null,
                            punchLists: [{
                                file: listFile,
                                digest: createHash('sha256').update(text).digest('hex'),
                                id: doc.id,
                                occurrence: 0,
                                branch: 'bugfix/expense.v2',
                                base: 'develop',
                                after: 'hold',
                                status: 'done',
                                tasks: [{
                                    id: 'reconcile',
                                    profile: 'anthropic-opus-5.5',
                                    status: 'done',
                                    sessionId: 's1',
                                    startCommit: null,
                                    endCommit: null,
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
                                        notes: [noteText],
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
                        writeFileSync(join(runDir, 'state.json'), JSON.stringify(state));

                        return base;
                    };

                    const volumeA = makeState(wtA, 'Legacy expense');
                    // Record a legacy bare-key dismissal (pre-occurrence format) matching wtA's note.
                    recordDecision(root, {
                        at,
                        keys: [`${stamp}/expense.v2/reconcile/R-1`],
                        kind: 'dismissed',
                        reason: 'Legacy expense',
                    });

                    // Neighbor linked worktree archives a distinct note at the same legacy bare key.
                    makeState(wtB, 'Separate receipt');

                    // Register volumeA ONLY via an included Git config file (`include.path`), then take volumeA offline.
                    const includeFile = join(root, '.git', 'registered-roots.inc');
                    git(root, 'config', '--file', includeFile, '--add', keySpelling, volumeA);
                    git(root, 'config', '--local', 'include.path', 'registered-roots.inc');
                    renameSync(volumeA, `${volumeA}-offline`);

                    assert.equal(
                        readRepositoryKnownRoots(root).includes(volumeA),
                        true,
                        `${keySpelling}: readRepositoryKnownRoots must follow include.path`,
                    );

                    const ledger = readLedger(root);
                    assert.equal(ledger.length, 1);
                    assert.equal(ledger[0]!.text, 'Separate receipt');
                    assert.equal(ledger[0]!.status, 'offered', `${keySpelling}: legacy dismissal must NOT silently dismiss Separate receipt when included offline root exists`);
                    assert.equal(ledger[0]!.ambiguousLegacy, true, `${keySpelling}: Separate receipt must be flagged ambiguousLegacy`);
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

    it('tracks attempt-specific parent chains without borrowing resubmitted parents and rejects foreign-run references across origins, scorecard, and prompts', () => {
        const root = initMinimalRepo('lad-a10-origins-');

        try {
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
                goal: 'Keep attempt chains and run IDs isolated.',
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
            const first = tasks[2]!;
            const audit = tasks[4]!;

            for (const t of tasks) {
                if (t.result) t.origins = findingOrigins(g, doc, run, t.id, t.result.findings, t.startCommit!);
            }

            // 1. Attempt-specific parent chaining: reconcile-first resubmits F-1 on attempt 2 pointing to RIGHT-1,
            //    overwriting first.origins with only attempt 2's origin. Referencing attempt 1 MUST NOT borrow RIGHT-1!
            const firstAttemptFinding = first.result!.findings[0]!;
            const firstAttemptOrigins = [...(first.origins ?? [])];
            const secondAttemptFinding = mkFinding('F-1', 'See source-right#1:finding:RIGHT-1');

            first.recordedFindings = [
                { attempt: 1, turn: 1, finding: firstAttemptFinding },
                { attempt: 2, turn: 2, finding: secondAttemptFinding },
            ];
            first.attempt = 2;
            first.result = mkRes([secondAttemptFinding]);
            first.origins = findingOrigins(g, doc, run, first.id, first.result.findings, first.startCommit!);

            // Attempt 2 reference follows RIGHT-1 cleanly.
            audit.result!.findings = [mkFinding('A-1', 'reconcile-first#2:finding:F-1', false)];
            audit.origins = findingOrigins(g, doc, run, 'inspect', audit.result!.findings, audit.startCommit!);
            assert.deepEqual(originChain(run, 'A-1', 'inspect', 1), ['RIGHT-1', 'F-1', 'A-1']);
            assert.deepEqual(
                buildScorecard(state, [], [], false).origins.find((o) => o.reportedBy === 'inspect')?.chain,
                ['RIGHT-1', 'F-1', 'A-1'],
            );

            // Attempt 1 reference MUST NOT borrow attempt 2's RIGHT-1 when attempt 1's origin was overwritten.
            audit.result!.findings = [mkFinding('A-1', 'reconcile-first#1:finding:F-1', false)];
            audit.origins = findingOrigins(g, doc, run, 'inspect', audit.result!.findings, audit.startCommit!);
            const attempt1Chain = originChain(run, 'A-1', 'inspect', 1);
            const attempt1Card = buildScorecard(state, [], [], false).origins.find((o) => o.reportedBy === 'inspect')?.chain;
            const attempt1Prompt = tailSection(doc, run, { id: 'repair' }).filter((l) => l.includes('Each fix in this chain'));

            assert.equal(attempt1Chain.includes('RIGHT-1'), false, `attempt 1 must not borrow attempt 2 parent: ${JSON.stringify(attempt1Chain)}`);
            assert.deepEqual(attempt1Chain, ['F-1', 'A-1']);
            assert.equal(attempt1Card?.includes('RIGHT-1'), false);
            assert.deepEqual(attempt1Card, ['F-1', 'A-1']);
            assert.equal(attempt1Prompt.some((l) => l.includes('RIGHT-1')), false);

            // When both attempt 1 and attempt 2 origins are preserved (as run.ts::traceFindings now does),
            // attempt 1 recovers its exact LEFT-1 parent while attempt 2 keeps RIGHT-1!
            first.origins = [...firstAttemptOrigins, ...(first.origins ?? [])];
            assert.deepEqual(originChain(run, 'A-1', 'inspect', 1), ['LEFT-1', 'F-1', 'A-1']);
            audit.result!.findings = [mkFinding('A-1', 'reconcile-first#2:finding:F-1', false)];
            audit.origins = findingOrigins(g, doc, run, 'inspect', audit.result!.findings, audit.startCommit!);
            assert.deepEqual(originChain(run, 'A-1', 'inspect', 1), ['RIGHT-1', 'F-1', 'A-1']);

            // 2. Foreign-run rejection across buildScorecard (even from 6-arg findingOrigins without run.runId)
            //    AND across findingOrigins / originChain / tailSection when runId is supplied!
            for (const foreignRef of [
                '20251119-001022/2/reconcile-first#1:finding:F-1',
                '20251119-001022/2/batch.v2/reconcile-first/F-1#a1',
            ]) {
                // 2a. Even if a caller ran 6-arg findingOrigins without run.runId, buildScorecard knows state.runId and filters it!
                audit.result!.findings = [mkFinding('A-1', foreignRef, false)];
                audit.origins = findingOrigins(g, doc, run, 'inspect', audit.result!.findings, audit.startCommit!);
                assert.deepEqual(
                    buildScorecard(state, [], [], false).origins.filter((o) => o.reportedBy === 'inspect'),
                    [],
                    `buildScorecard must reject foreign run reference ${foreignRef}`,
                );

                // 2b. When run carries its runId (or findingOrigins receives expectedRunId), ALL consumers reject & mask it!
                const scopedRun: PunchListRun = { ...run, runId: state.runId };
                const scopedOrigins = findingOrigins(g, doc, scopedRun, 'inspect', [mkFinding('A-1', foreignRef, false)], audit.startCommit!);
                assert.deepEqual(scopedOrigins, [], `findingOrigins with runId must reject and mask ${foreignRef}`);

                audit.origins = scopedOrigins;
                assert.deepEqual(originChain(scopedRun, 'A-1', 'inspect', 1), ['A-1']);
                assert.deepEqual(
                    tailSection(doc, scopedRun, { id: 'repair' }).filter((l) => l.includes('defect of the fix') || l.includes('Each fix in this chain')),
                    [],
                );
            }

            // Control: matching runId colon and slash references STILL resolve cleanly!
            const scopedRun: PunchListRun = { ...run, runId: state.runId };
            for (const localRef of [
                '20261119-001022/2/reconcile-first#1:finding:F-1',
                '20261119-001022/2/batch.v2/reconcile-first/F-1#a1',
            ]) {
                const matched = findingOrigins(g, doc, scopedRun, 'inspect', [mkFinding('A-1', localRef, false)], audit.startCommit!);
                assert.deepEqual(matched.map((o) => o.introducedBy), ['reconcile-first'], `same-run ref ${localRef} must still attribute`);
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
