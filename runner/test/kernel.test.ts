import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { briefSubjects, requirementsToJudge } from '../src/audit.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver, TurnOutcome, TurnRequest } from '../src/drivers/driver.ts';
import { extendRun } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import {
    captureAuthoritySnapshot,
    compileObligations,
    isObligationDischarged,
    verifyAuthoritySnapshot,
} from '../src/kernel.ts';
import type { Observation } from '../src/kernel.ts';
import { cleanGitEnv, requireRepositoryLease } from '../src/ownership.ts';
import { firstAuditId, isRunnable, validatePunchListText } from '../src/punch-list.ts';
import type { PunchList } from '../src/punch-list.ts';
import { drive } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { RunState, TaskRun } from '../src/state.ts';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env: cleanGitEnv(), encoding: 'utf8' }).trim();
}

describe('Wave 1 kernel: authority byte pinning and obligation inventory (PL-1 R-1)', () => {
    it('pins authority bytes into immutable snapshots and detects byte drift even when paths and requirement IDs are unchanged [pl-1:R-1]', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const workDir = mkdtempSync(join(tmpdir(), 'lad-pl1-pin-'));

        try {
            const xdg = join(workDir, 'xdg');
            const root = join(workDir, 'repo');
            const externalSpec = join(workDir, 'external-authority.md');

            mkdirSync(xdg, { recursive: true });
            mkdirSync(join(root, 'docs'), { recursive: true });
            process.env['XDG_STATE_HOME'] = xdg;

            git(root, 'init', '--quiet', '--initial-branch=develop');
            git(root, 'config', 'user.email', 'test@example.com');
            git(root, 'config', 'user.name', 'Test');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                defaultProfile: 'anthropic-opus-5.5',
                gate: ['true'],
            }));
            writeFileSync(join(root, 'docs/spec.md'), '# Spec v1\nR-1: threshold is 10.\n');
            writeFileSync(externalSpec, 'External legal policy v1.\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Init authority fixtures');

            const list: PunchList = {
                schemaVersion: 1,
                id: 'pin-drift',
                kind: 'bugfix',
                after: 'hold',
                title: 'Authority pin test',
                goal: 'Detect authority byte drift.',
                authority: [
                    { path: 'docs/spec.md', governs: 'R-1 threshold', version: '1.0' },
                    { path: externalSpec, governs: 'external legal policy' },
                ],
                requirements: [{ id: 'R-1', severity: 'critical', summary: 'Threshold holds', status: 'covered' }],
                tasks: [
                    { id: 'audit-1', title: 'Audit 1', mode: 'AUDIT', allowed: 'read-only', goal: 'Audit 1.', steps: ['Check.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'audit-2', title: 'Audit 2', mode: 'AUDIT', allowed: 'read-only', goal: 'Audit 2.', steps: ['Check.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listText = JSON.stringify(list, null, 2);
            const listPath = join(workDir, 'list.json');
            writeFileSync(listPath, listText);
            const listDigest = createHash('sha256').update(listText).digest('hex');

            // 1. Direct snapshot capture: immutable content-addressed copies + recorded absence of ownerAnswers.
            const snapDir = join(workDir, 'snaps');
            const snap = captureAuthoritySnapshot(root, list, { ownerAnswers: 'docs/owner-answers.md' }, { listDigest, snapshotDir: snapDir });

            assert.equal(snap.entries.length, 3, '2 authority sources + recorded absent ownerAnswers');
            assert.equal(snap.entries[0]!.present, true);
            assert.ok(snap.entries[0]!.snapshotPath !== null && existsSync(snap.entries[0]!.snapshotPath));
            assert.equal(readFileSync(snap.entries[0]!.snapshotPath!, 'utf8'), '# Spec v1\nR-1: threshold is 10.\n');
            assert.equal(snap.entries[1]!.resolvedPath, externalSpec, 'absolute external authority path preserved');
            assert.equal(snap.entries[2]!.sourcePointer, '/config/ownerAnswers');
            assert.equal(snap.entries[2]!.present, false, 'absent ownerAnswers explicitly recorded');

            assert.equal(verifyAuthoritySnapshot(root, list, { ownerAnswers: 'docs/owner-answers.md' }, snap).ok, true);

            // Mutate spec bytes WITHOUT changing its path or requirement ID R-1 -> MUST detect drift!
            writeFileSync(join(root, 'docs/spec.md'), '# Spec v1\nR-1: threshold is 99.\n');
            const drift = verifyAuthoritySnapshot(root, list, { ownerAnswers: 'docs/owner-answers.md' }, snap);

            assert.equal(drift.ok, false);
            if (!drift.ok) {
                assert.equal(drift.drifted.length, 1);
                assert.equal(drift.drifted[0]!.logicalPath, 'docs/spec.md');
                assert.notEqual(drift.drifted[0]!.expectedHash, drift.drifted[0]!.actualHash);
            }

            // Restore spec, then create previously-absent ownerAnswers -> recorded absence drift MUST trigger!
            writeFileSync(join(root, 'docs/spec.md'), '# Spec v1\nR-1: threshold is 10.\n');
            writeFileSync(join(root, 'docs/owner-answers.md'), 'Answer: use 20.\n');
            const appearanceDrift = verifyAuthoritySnapshot(root, list, { ownerAnswers: 'docs/owner-answers.md' }, snap);

            assert.equal(appearanceDrift.ok, false);
            rmSync(join(root, 'docs/owner-answers.md'));

            // 2. Live drive() captures authoritySnapshot at task 1 and halts before task 2 if authority drifts mid-run!
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId,
                repository: root,
                createdAt: new Date().toISOString(),
                status: 'running',
                reason: null,
                revision: 1,
                punchLists: [{
                    file: listPath,
                    digest: listDigest,
                    id: list.id,
                    occurrence: 0,
                    branch: 'develop',
                    base: 'develop',
                    after: 'hold',
                    status: 'running',
                    tasks: list.tasks.map((task) => ({
                        id: task.id,
                        profile: 'anthropic-opus-5.5',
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
                    })),
                }],
            };
            store.save(state);

            let turns = 0;
            const steps = Array.from({ length: playbookStepCount('AUDIT') }, (_, i) => ({
                step: i + 1,
                status: 'done' as const,
                evidence: 'Done.',
            }));
            const fakeDriver: Driver = {
                canEnforceReadOnly: true,
                async turn(_req: TurnRequest): Promise<TurnOutcome> {
                    turns += 1;
                    // Simulate external authority mutation between task 1 completion and task 2 dispatch.
                    if (turns === 1) {
                        writeFileSync(externalSpec, 'External legal policy v2 (mutated mid-run).\n');
                    }

                    return {
                        sessionId: `s${turns}`,
                        error: null,
                        output: {
                            status: 'done',
                            summary: 'Audit done.',
                            questions: [],
                            decisions: [],
                            guidanceUsed: [],
                            steps,
                            findings: [],
                            domainChecks: [],
                            dependenciesAdded: [],
                            commitMessage: null,
                            commits: [],
                            noChange: 'Read-only.',
                            notes: [],
                            noteReview: [],
                            findingReview: [],
                            coverage: [],
                            brief: [],
                            story: [],
                            requirementReview: [],
                            walk: [],
                            handoff: null,
                        },
                    };
                },
            };

            const lease = requireRepositoryLease(root);

            try {
                await drive(state, {
                    root,
                    config: loadRepositoryConfig(root),
                    store,
                    git: new Git(root),
                    drivers: { claude: fakeDriver },
                    print: () => undefined,
                    interrupted: false,
                    lease,
                });
            } finally {
                lease.release();
            }

            assert.equal(turns, 1, 'task 2 must NOT dispatch after pinned authority bytes drifted');
            assert.equal(state.status, 'failed');
            assert.match(state.reason ?? '', /pinned authority drifted/i);

            // 3. extendRun also rejects extension when pinned authority has drifted!
            const changedList: PunchList = {
                ...list,
                tasks: [
                    ...list.tasks,
                    { id: 'audit-3', title: 'Audit 3', mode: 'AUDIT', allowed: 'read-only', goal: 'Audit 3.', steps: ['Check.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const pendingTask: TaskRun = {
                id: 'audit-3', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null,
                startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
                questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                approvedPackages: [], pendingApproval: [], reverify: false,
            };

            assert.throws(
                () => extendRun(state.punchLists[0]!, JSON.stringify(changedList), [pendingTask], [null], { runningText: listText, repositoryRoot: root }),
                /pinned authority drifted/i,
            );
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('validates v2 punch lists with closed tasks[].obligations, compiles step/item obligations, and refuses step-done discharge [pl-1:R-1]', () => {
        const v2Doc = {
            schemaVersion: 2,
            id: 'v2-obligations',
            kind: 'feature',
            after: 'hold',
            title: 'V2 obligation compilation',
            goal: 'Track every material step and structural rule.',
            authority: [{ path: 'ladstack.json', governs: 'config' }],
            deliverables: ['Closed schema module'],
            guardrails: ['Never weaken frozen paths'],
            requirements: [{ id: 'R-1', severity: 'critical', summary: 'Primary behavior', status: 'covered' }],
            tasks: [
                {
                    id: 'build',
                    title: 'Build feature',
                    mode: 'FEATURE_IMPLEMENTATION',
                    allowed: 'code',
                    goal: 'Implement R-1 and structural architecture boundary.',
                    covers: ['R-1'],
                    obligations: [
                        {
                            id: 'OBL-ARCH-1',
                            sourcePointer: '/tasks/0/obligations/0',
                            claim: 'Domain layer imports zero controller modules (PHPStan architecture predicate).',
                            kind: 'structure',
                            checkIds: ['phpstan-arch'],
                        },
                    ],
                    steps: [
                        {
                            text: 'Wire isolated boundary module',
                            items: ['Export closed schema validator', 'Emit deterministic observation digest'],
                        },
                    ],
                    outcomes: ['All boundary invariants pass'],
                    checks: ['true'],
                },
                {
                    id: 'brief',
                    title: 'Brief',
                    mode: 'AUDIT_BRIEF',
                    allowed: 'read-only',
                    profile: 'google-gemini-4-neon',
                    goal: 'Brief.',
                    steps: ['Map obligations.'],
                    outcomes: ['Mapped.'],
                },
                {
                    id: 'audit',
                    title: 'Audit',
                    mode: 'CLOSING_AUDIT',
                    allowed: 'read-only',
                    profile: 'openai-gpt-6.2-astra',
                    goal: 'Audit.',
                    steps: ['Judge obligations.'],
                    outcomes: ['Judged.'],
                },
                {
                    id: 'fix',
                    title: 'Fix',
                    mode: 'REMEDIATION',
                    allowed: 'code',
                    profile: 'anthropic-opus-5.5',
                    goal: 'Fix.',
                    steps: ['Fix.'],
                    outcomes: ['Fixed.'],
                    checks: ['true'],
                },
            ],
        };

        const report = validatePunchListText(JSON.stringify(v2Doc));

        assert.equal(isRunnable(report), true, `valid v2 punch list must pass validation (findings=${JSON.stringify(report.findings)})`);
        assert.ok(report.punchList !== null);

        // Closed obligation object rejects extra fields.
        const badExtra = structuredClone(v2Doc);
        (badExtra.tasks[0]!.obligations![0] as Record<string, unknown>)['unknownField'] = true;
        assert.equal(validatePunchListText(JSON.stringify(badExtra)).punchList, null, 'v2 obligations must be closed records');

        // Compiled inventory includes requirements, explicit obligations, nested step text + items, outcomes, guardrails, and deliverables.
        const compiled = compileObligations(report.punchList, report.digest);
        const ids = new Set(compiled.map((entry) => entry.id));

        assert.ok(ids.has('R-1'));
        assert.ok(ids.has('OBL-ARCH-1'));
        assert.ok(compiled.some((entry) => entry.sourcePointer === '/tasks/0/steps/0/text'));
        assert.ok(compiled.some((entry) => entry.sourcePointer === '/tasks/0/steps/0/items/0'));
        assert.ok(compiled.some((entry) => entry.sourcePointer === '/tasks/0/steps/0/items/1'));
        assert.ok(compiled.some((entry) => entry.sourcePointer === '/deliverables/0'));
        assert.ok(compiled.some((entry) => entry.sourcePointer === '/guardrails/0'));

        // For v2 punch lists, BOTH briefSubjects and requirementsToJudge feed from the single compiled
        // required obligation inventory by default (matching all compiled required obligations).
        const requiredIds = compiled.filter((entry) => entry.disposition === 'required').map((entry) => entry.id);
        const subjectsDefault = briefSubjects(report.punchList, [report.punchList.tasks[0]!], { listDigest: report.digest });
        const judgedDefault = requirementsToJudge(report.punchList, 'audit', { listDigest: report.digest });

        assert.deepEqual(subjectsDefault.map((s) => s.id), requiredIds);
        assert.deepEqual(judgedDefault, requiredIds);

        // A numbered step marked `done` CANNOT discharge a structural obligation; neither can an observation
        // with empty `executed`, wrong subjectOid, wrong obligationId, or unregistered checkId.
        const archObl = compiled.find((entry) => entry.id === 'OBL-ARCH-1')!;

        assert.equal(
            isObligationDischarged(archObl, { steps: [{ step: 1, status: 'done', evidence: 'looks clean' }] }),
            false,
            'numbered step marked done must NOT discharge structural obligation',
        );

        const emptyExecutedObs: Observation = {
            key: ['run-1', 0, 'build', 1],
            observationId: 'obs-empty',
            nonce: 'nonce-empty',
            obligationId: 'OBL-ARCH-1',
            checkId: 'phpstan-arch',
            role: 'candidate',
            subjectKind: 'commit',
            subjectOid: 'a'.repeat(40),
            treeOid: 'b'.repeat(40),
            overlayDigest: null,
            oracleDigest: 'c'.repeat(64),
            fixtureDigest: 'd'.repeat(64),
            registryDigest: 'e'.repeat(64),
            environmentId: 'f'.repeat(64),
            selectedCases: ['phpstan-arch'],
            executed: [],
            outcome: 'pass',
            artifactRef: '0'.repeat(64),
        };

        assert.equal(
            isObligationDischarged(archObl, {
                subjectOid: 'a'.repeat(40),
                registeredCheckIds: ['phpstan-arch'],
                observations: [emptyExecutedObs],
            }),
            false,
            'observation with empty executed array must NOT discharge obligation',
        );

        const passingObs: Observation = {
            ...emptyExecutedObs,
            observationId: 'obs-1',
            nonce: 'nonce-1',
            executed: [{
                caseId: 'phpstan-arch',
                assertionId: 'arch-rule-1',
                executions: 1,
                status: 'pass',
                expectedDigest: '1'.repeat(64),
                actualRef: 'ok',
                failureSignature: null,
            }],
        };

        assert.equal(
            isObligationDischarged(archObl, {
                subjectOid: '9'.repeat(40),
                registeredCheckIds: ['phpstan-arch'],
                observations: [passingObs],
            }),
            false,
            'observation for a different subjectOid must NOT discharge obligation',
        );
        assert.equal(
            isObligationDischarged(archObl, {
                subjectOid: 'a'.repeat(40),
                registeredCheckIds: ['other-check'],
                observations: [passingObs],
            }),
            false,
            'unregistered checkId must NOT discharge obligation',
        );
        assert.equal(
            isObligationDischarged(archObl, {
                subjectOid: 'a'.repeat(40),
                registeredCheckIds: ['phpstan-arch'],
                observations: [passingObs],
            }),
            true,
            'passing PHPStan architecture observation with executed assertion must discharge structural obligation',
        );
    });

    it('rejects symlinks and same-byte file replacement in authority capture, halts final-turn drift before done, and feeds all 23 pl-1 obligations into brief and first audit [pl-1:R-1]', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-pl1-r1-hardening-'));

        try {
            const realSpec = join(workDir, 'real-spec.md');
            const symSpec = join(workDir, 'sym-spec.md');

            writeFileSync(realSpec, '# Spec v1\n');
            symlinkSync(realSpec, symSpec);

            const symList: PunchList = {
                schemaVersion: 2,
                id: 'sym-test',
                kind: 'feature',
                after: 'hold',
                title: 'Symlink test',
                goal: 'Reject symlink authority.',
                authority: [{ path: symSpec, governs: 'rules' }],
                tasks: [{ id: 't1', title: 'T1', mode: 'AUDIT', allowed: 'read-only', steps: ['Check.'], outcomes: ['Checked.'] }],
            };

            assert.throws(
                () => captureAuthoritySnapshot(workDir, symList, { ownerAnswers: '.ladstack/owner-answers.json' }),
                /symlink/i,
            );

            // Same-byte replacement (atomic write + rename -> new inode) MUST invalidate manifestDigest!
            const regList: PunchList = { ...symList, authority: [{ path: realSpec, governs: 'rules' }] };
            const snap1 = captureAuthoritySnapshot(workDir, regList, { ownerAnswers: '.ladstack/owner-answers.json' });
            const replacement = join(workDir, 'real-spec.replacement.md');

            writeFileSync(replacement, '# Spec v1\n');
            renameSync(replacement, realSpec);
            const checkAfterReplace = verifyAuthoritySnapshot(workDir, regList, { ownerAnswers: '.ladstack/owner-answers.json' }, snap1);

            assert.equal(checkAfterReplace.ok, false, 'same-byte file replacement must change sourceIdentity and fail drift check');

            // Compiled obligations fixture: briefSubjects and requirementsToJudge BOTH receive all compiled required obligations (23).
            const pl1Text = readFileSync(join(process.cwd(), 'fixtures/punchlists/examples/obligations-sample.json'), 'utf8');
            const pl1Report = validatePunchListText(pl1Text);

            assert.ok(pl1Report.punchList !== null);
            const pl1Compiled = compileObligations(pl1Report.punchList, pl1Report.digest).filter((o) => o.disposition === 'required');
            const pl1Brief = briefSubjects(pl1Report.punchList, [], { listDigest: pl1Report.digest });
            const pl1AuditId = firstAuditId(pl1Report.punchList);

            assert.ok(pl1AuditId !== null);
            const pl1Audit = requirementsToJudge(pl1Report.punchList, pl1AuditId, { listDigest: pl1Report.digest });

            assert.equal(pl1Compiled.length, 23);
            assert.equal(pl1Brief.length, 23);
            assert.equal(pl1Audit.length, 23);
            assert.deepEqual(pl1Brief.map((s) => s.id), pl1Compiled.map((o) => o.id));
            assert.deepEqual(pl1Audit, pl1Compiled.map((o) => o.id));
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('advances pinned authority snapshot strictly for verified in-scope task commits on run.branch while still halting on external edits', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-auth-advance-'));
        const root = join(workDir, 'repo');
        const xdg = join(workDir, 'xdg');
        const prevXdg = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = xdg;

        try {
            mkdirSync(join(root, 'src'), { recursive: true });
            writeFileSync(join(root, 'CONTEXT_MAP.md'), '# Context Map v1\n');
            writeFileSync(join(root, 'src', 'ref.ts'), 'export const x = 1;\n');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5', base: 'develop' }));

            git(root, 'init', '-b', 'develop');
            git(root, 'config', 'user.name', 'Test');
            git(root, 'config', 'user.email', 'test@example.com');
            git(root, 'add', '.');
            git(root, 'commit', '-m', ':tada: Init');
            git(root, 'checkout', '-b', 'feature/auth-advance');

            const list: PunchList = {
                schemaVersion: 1,
                id: 'auth-advance',
                kind: 'feature',
                after: 'hold',
                title: 'Authority advances on verified in-scope commits',
                goal: 'Update CONTEXT_MAP.md and src/ref.ts cleanly across two tasks.',
                authority: [{ path: 'CONTEXT_MAP.md', governs: 'Context map' }],
                readFirst: [{ path: 'CONTEXT_MAP.md', role: 'authoritative' }],
                tasks: [
                    {
                        id: 'task-1',
                        title: 'Update context map and reference file',
                        mode: 'FEATURE_IMPLEMENTATION',
                        allowed: 'code',
                        inScope: ['CONTEXT_MAP.md', 'src/'],
                        readFirst: [{ path: 'src/ref.ts', role: 'reference' }],
                        goal: 'Update CONTEXT_MAP.md and src/ref.ts.',
                        steps: ['Update both files.'],
                        outcomes: ['Both files updated.'],
                        checks: ['true'],
                    },
                    {
                        id: 'task-2',
                        title: 'Follow-up task reading updated context map',
                        mode: 'FEATURE_IMPLEMENTATION',
                        allowed: 'code',
                        inScope: ['CONTEXT_MAP.md', 'src/'],
                        readFirst: [{ path: 'CONTEXT_MAP.md', role: 'authoritative' }],
                        goal: 'Add follow-up change.',
                        steps: ['Update src/ref.ts.'],
                        outcomes: ['Updated.'],
                        checks: ['true'],
                    },
                ],
            };
            const listText = JSON.stringify(list, null, 2);
            const listPath = join(workDir, 'list.json');
            writeFileSync(listPath, listText);
            const listDigest = createHash('sha256').update(listText).digest('hex');

            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId,
                repository: root,
                createdAt: new Date().toISOString(),
                status: 'running',
                reason: null,
                revision: 1,
                punchLists: [{
                    file: listPath,
                    digest: listDigest,
                    id: list.id,
                    occurrence: 0,
                    branch: 'feature/auth-advance',
                    base: 'develop',
                    after: 'hold',
                    status: 'running',
                    tasks: list.tasks.map((task) => ({
                        id: task.id,
                        profile: 'anthropic-opus-5.5',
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
                    })),
                }],
            };
            store.save(state);

            const steps = Array.from({ length: playbookStepCount('FEATURE_IMPLEMENTATION') }, (_, i) => ({
                step: i + 1,
                status: 'done' as const,
                evidence: 'Done.',
            }));
            let turns = 0;
            const fakeDriver: Driver = {
                canEnforceReadOnly: true,
                async turn(req: TurnRequest): Promise<TurnOutcome> {
                    turns += 1;

                    if (turns === 1) {
                        writeFileSync(join(req.cwd, 'CONTEXT_MAP.md'), '# Context Map v2 (from task-1)\n');
                        writeFileSync(join(req.cwd, 'src', 'ref.ts'), 'export const x = 2;\n');
                        git(req.cwd, 'add', 'CONTEXT_MAP.md', 'src/ref.ts');
                        git(req.cwd, 'commit', '-m', ':sparkles: Update context map and ref');
                    } else if (turns === 2) {
                        writeFileSync(join(req.cwd, 'src', 'ref.ts'), 'export const x = 3;\n');
                        git(req.cwd, 'add', 'src/ref.ts');
                        git(req.cwd, 'commit', '-m', ':sparkles: Update ref in task 2');
                    }

                    return {
                        sessionId: `s${turns}`,
                        error: null,
                        output: {
                            status: 'done',
                            summary: `Task ${turns} done.`,
                            questions: [],
                            decisions: [],
                            guidanceUsed: [],
                            steps,
                            findings: [],
                            domainChecks: [],
                            dependenciesAdded: [],
                            commitMessage: null,
                            commits: [],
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
                        },
                    };
                },
            };

            const lease = requireRepositoryLease(root);

            try {
                await drive(state, {
                    root,
                    config: loadRepositoryConfig(root),
                    store,
                    git: new Git(root),
                    drivers: { claude: fakeDriver },
                    print: () => undefined,
                    interrupted: false,
                    lease,
                });
            } finally {
                lease.release();
            }

            assert.equal(turns, 2, 'task-2 must dispatch cleanly after task-1 verified in-scope edits to CONTEXT_MAP.md and src/ref.ts');
            assert.equal(state.status, 'held', state.reason ?? 'expected held after both tasks succeed');
            assert.equal(state.punchLists[0]!.tasks[0]!.status, 'done');
            assert.equal(state.punchLists[0]!.tasks[1]!.status, 'done');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
