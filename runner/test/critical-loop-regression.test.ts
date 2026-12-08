import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { findingReviewProblems } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver, TurnRequest } from '../src/drivers/driver.ts';
import { unresolvedCriticalSubjects } from '../src/findings.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { taskPrompt } from '../src/prompt.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { defaultRiskBar } from '../src/risk.ts';
import { drive, mergeHeldBranchDetailed } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState } from '../src/state.ts';
import { submitGroupDisposition } from '../src/watch.ts';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));

    git(dir, 'init', '--initial-branch=develop');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    writeFileSync(join(dir, 'hello.txt'), 'hello\n');
    writeFileSync(join(dir, 'ladstack.json'), JSON.stringify({
        base: 'develop',
        gate: ['node -e "process.exit(0)"'],
        defaultProfile: 'anthropic-opus-5.5',
        requirementTests: {
            run: 'node test/{id}.mjs',
            runOne: 'node test/{test}.mjs',
            report: 'report.xml',
            tag: '@req {id}',
            paths: ['test'],
        },
        audits: { composer: null, npm: null },
    }, null, 2));
    git(dir, 'add', '--all');
    git(dir, 'commit', '--quiet', '-m', 'Initial commit');

    return dir;
}

function baseResult(mode: PunchList['tasks'][number]['mode'], overrides: Partial<TaskResult> = {}): TaskResult {
    return {
        status: 'done',
        summary: 'Done.',
        questions: [],
        guidanceUsed: [],
        steps: Array.from({ length: playbookStepCount(mode) }, (_, idx) => ({ step: idx + 1, status: 'done' as const, evidence: 'Checked.' })),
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
    };
}

function scripted(turns: ((request: TurnRequest) => TaskResult)[]): Driver {
    let idx = 0;

    return {
        canEnforceReadOnly: true,
        async turn(request) {
            const handler = turns[idx];

            if (handler === undefined) {
                throw new Error(`unexpected extra turn #${idx + 1} for ${request.cwd}: ${request.message.slice(0, 400)}`);
            }

            idx += 1;

            return { sessionId: `sess-${idx}`, output: handler(request), error: null };
        },
    };
}

describe('Critical settlement and non-redundant decision loop regressions', () => {
    it('does not clone findings into duplicate attempts across check-repair turns and settles remediation fixes cleanly', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-loop1-xdg-'));

        process.env['XDG_STATE_HOME'] = xdg;

        const root = initRepo('lad-loop1-repo-');

        try {
            const list: PunchList = {
                schemaVersion: 1,
                id: 'loop-repair-rounds',
                kind: 'bugfix',
                after: 'hold',
                title: 'Same-session audit repair rounds',
                goal: 'Verify check-repair turns do not duplicate audit attempts or block remediation settlement.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'build', title: 'Build', mode: 'BUG_FIX', profile: 'anthropic-opus-5.5', allowed: 'code', goal: 'Patch hello.', steps: ['Patch hello.'], outcomes: ['Patched.'], checks: ['true'] },
                    { id: 'closing-audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', allowed: 'read-only', goal: 'Audit hello.', steps: ['Audit.'], outcomes: ['Audited.'] },
                    { id: 'remediation', title: 'Remediation', mode: 'REMEDIATION', profile: 'google-gemini-4-neon', allowed: 'code', goal: 'Fix A-5.', steps: ['Fix A-5.'], outcomes: ['Fixed.'], checks: ['true'] },
                ],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-loop1-list-')), 'list.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const rareA1: ReviewFinding = {
                id: 'A-1', proofTest: null, lens: 'EXECUTION_PATH', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
                title: 'Rare same-second race', location: 'hello.txt:1', affects: 'history', trigger: 'same second', conditions: 'rare', fixed: false,
            };
            const uncommonA5: ReviewFinding = {
                id: 'A-5', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'uncommon', confidence: 'confirmed',
                title: 'Wrong recipient on partial retry', location: 'hello.txt:1', affects: 'privacy', trigger: 'partial retry', conditions: 'retry', fixed: false,
            };

            const claude = scripted([
                (req) => {
                    writeFileSync(join(req.cwd, 'hello.txt'), 'hello-v1\n');
                    git(req.cwd, 'add', 'hello.txt');
                    git(req.cwd, 'commit', '--quiet', '-m', ':bug: Update hello');

                    return baseResult('BUG_FIX');
                },
            ]);
            // closing-audit fails check on turn 1 (missing coverage), passes on turn 2 — MUST remain attempt 1!
            // Also verify AU-7: turn 2 omits A-1, yet A-1 from turn 1 MUST survive on attempt 1 without duplicating A-5!
            const codex = scripted([
                () => baseResult('CLOSING_AUDIT', {
                    findings: [rareA1, uncommonA5],
                    coverage: [], // intentionally incomplete -> triggers scheduleRepair()
                    story: ['User updates hello.'],
                    walk: [{ step: 'User updates hello.', verdict: 'holds', evidence: 'hello.txt:1', finding: null }],
                }),
                () => baseResult('CLOSING_AUDIT', {
                    findings: [uncommonA5], // omits A-1 to also verify AU-7 preservation on same attempt
                    coverage: [{ path: 'hello.txt', units: ['greeting'], checks: 'SECURITY', result: 'findings' }],
                    story: ['User updates hello.'],
                    walk: [{ step: 'User updates hello.', verdict: 'holds', evidence: 'hello.txt:1', finding: null }],
                }),
            ]);
            const agy = scripted([
                (req) => {
                    mkdirSync(join(req.cwd, 'test'), { recursive: true });
                    writeFileSync(join(req.cwd, 'test', 'a5.mjs'), [
                        "import { readFileSync, writeFileSync } from 'node:fs';",
                        "if (!readFileSync('hello.txt', 'utf8').includes('fixed-a5')) {",
                        "    writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"1\"><testcase name=\"a5\"><failure type=\"AssertionError\">missing fix</failure></testcase></testsuite>');",
                        '    process.exit(1);',
                        '}',
                        "writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"0\"><testcase name=\"a5\"/></testsuite>');",
                    ].join('\n'));
                    writeFileSync(join(req.cwd, 'hello.txt'), 'hello-v1 fixed-a5\n');
                    git(req.cwd, 'add', '--all');
                    git(req.cwd, 'commit', '--quiet', '-m', ':bug: Fix A-5 recipient leak');

                    return baseResult('REMEDIATION', {
                        findings: [{ ...uncommonA5, fixed: true, proofTest: 'a5' }],
                        findingReview: [{ finding: 'A-5', status: 'fixed', evidence: 'Fixed A-5 with proof test a5.' }],
                    });
                },
            ]);

            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId,
                repository: root,
                createdAt: new Date().toISOString(),
                status: 'running',
                reason: null,
                revision: 1,
                punchLists: [{
                    file: listFile,
                    digest: createHash('sha256').update(listText).digest('hex'),
                    id: list.id,
                    occurrence: 0,
                    branch: 'bugfix/loop-repair-rounds',
                    base: 'develop',
                    after: 'hold',
                    status: 'pending',
                    tasks: list.tasks.map((t) => ({
                        id: t.id,
                        profile: t.profile!,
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
            const config = loadRepositoryConfig(root);
            const ctx: RunContext = { root, config, store, git: new Git(root), print: () => undefined, interrupted: false, drivers: { claude, codex, agy } };

            await drive(state, ctx);

            const plRun = state.punchLists[0]!;
            const auditRun = plRun.tasks.find((t) => t.id === 'closing-audit')!;

            assert.equal(auditRun.rounds, 1, 'closing-audit should have run one check-repair round');
            assert.equal(auditRun.attempt, 1, 'same-session check-repair rounds must stay on attempt 1');
            assert.deepEqual(
                (auditRun.recordedFindings ?? []).map((entry) => [entry.attempt, entry.finding.id]),
                [[1, 'A-1'], [1, 'A-5']],
                'recordedFindings must contain exactly one entry per finding (no attempt cloning, AU-7 preserved)',
            );

            assert.equal(state.status, 'held');
            const pending = plRun.pendingCritical!;

            assert.ok(pending !== null && pending !== undefined);
            assert.deepEqual(
                pending.subjects.map((s) => s.findingId),
                ['A-1'],
                'A-5 must settle as fixed via remediation; ONLY rare A-1 remains open once',
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('aligns prompts and findingReviewProblems with AU-8 qualified IDs when multiple attempts genuinely exist', () => {
        const list: PunchList = {
            schemaVersion: 1,
            id: 'multi-att-parity',
            kind: 'bugfix',
            after: 'hold',
            title: 'Multi-attempt parity',
            goal: 'Verify prompt and check parity for multi-attempt findings.',
            authority: [{ path: 'ladstack.json', governs: 'config' }],
            tasks: [
                { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', allowed: 'read-only', goal: 'Audit.', steps: ['Audit.'], outcomes: ['Audited.'] },
                { id: 'remediation', title: 'Remediation', mode: 'REMEDIATION', profile: 'google-gemini-4-neon', allowed: 'code', goal: 'Fix.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
            ],
        };
        const f1: ReviewFinding = {
            id: 'A-5', lens: 'SECURITY', severity: 'critical', likelihood: 'uncommon', confidence: 'confirmed',
            title: 'Attempt 1 leak', location: 'a.ts:1', fixed: false,
        };
        const f2: ReviewFinding = {
            id: 'A-5', lens: 'SECURITY', severity: 'critical', likelihood: 'uncommon', confidence: 'confirmed',
            title: 'Attempt 2 leak', location: 'a.ts:2', fixed: false,
        };
        const run: PunchListRun = {
            file: '/x.json', digest: 'd', id: list.id, occurrence: 0, branch: 'bugfix/multi', base: 'develop', after: 'hold', status: 'running',
            tasks: [
                {
                    id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'a',
                    rounds: 0, turns: 2, attempt: 2,
                    recordedFindings: [{ attempt: 1, turn: 1, finding: f1 }, { attempt: 2, turn: 2, finding: f2 }],
                    result: baseResult('CLOSING_AUDIT', { findings: [f2] }),
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
                {
                    id: 'remediation', profile: 'google-gemini-4-neon', status: 'running', sessionId: null, startCommit: null, endCommit: null,
                    rounds: 0, turns: 0, attempt: 1, result: null,
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                },
            ],
        };
        const config = {
            base: 'develop', wrapper: null, ownerAnswers: 'docs/owner-answers.md', gate: ['true'], defaultProfile: 'anthropic-opus-5.5',
            settings: {}, frozen: [], requirementTests: null, audits: { composer: null, npm: null }, writableRoots: [],
            caps: { memoryMax: '24G', cpuQuota: '1600%' }, punchListDirectory: 'docs/punchlists', specDirectory: 'docs/specs', auditDirectory: 'docs/audits', risk: defaultRiskBar,
        };

        const remPrompt = taskPrompt(list, list.tasks[1]!, run, config, process.cwd());

        assert.match(remPrompt, /- audit#1:A-5 /, 'remediation prompt must show attempt-qualified ID for attempt 1');
        assert.match(remPrompt, /- audit#2:A-5 /, 'remediation prompt must show attempt-qualified ID for attempt 2');
        assert.match(remPrompt, /keep the `<task>#<attempt>:<id>` prefix/, 'remediation prompt must instruct qualified IDs');

        // Bare findings[].id = 'A-5' must be rejected at check time when multiple attempts exist!
        const bareProblems = findingReviewProblems(
            ['audit#1:A-5', 'audit#2:A-5'],
            [
                { finding: 'audit#1:A-5', status: 'fixed', evidence: 'commit 1' },
                { finding: 'audit#2:A-5', status: 'fixed', evidence: 'commit 2' },
            ],
            [{ ...f1, id: 'A-5', fixed: true, proofTest: 't1' }],
            ['A-5'],
        );

        assert.ok(bareProblems.length > 0, 'bare findings[].id must fail findingReviewProblems when multiple attempts share A-5');

        // Qualified findings[].id for each attempt passes cleanly!
        const qualifiedProblems = findingReviewProblems(
            ['audit#1:A-5', 'audit#2:A-5'],
            [
                { finding: 'audit#1:A-5', status: 'fixed', evidence: 'commit 1' },
                { finding: 'audit#2:A-5', status: 'fixed', evidence: 'commit 2' },
            ],
            [
                { ...f1, id: 'audit#1:A-5', fixed: true, proofTest: 't1' },
                { ...f2, id: 'audit#2:A-5', fixed: true, proofTest: 't2' },
            ],
            ['A-5'],
        );

        assert.deepEqual(qualifiedProblems, [], 'qualified findings[].id must satisfy findingReviewProblems');
    });

    it('carries prior operator Accept decisions onto subsequent candidates while preserving candidate binding', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-loop3-xdg-'));

        process.env['XDG_STATE_HOME'] = xdg;

        const root = initRepo('lad-loop3-repo-');

        try {
            const B = git(root, 'rev-parse', 'develop');

            git(root, 'switch', '--quiet', '--create', 'bugfix/prior-accept', 'develop');
            writeFileSync(join(root, 'hello.txt'), 'initial-work\n');
            git(root, 'add', 'hello.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Initial work');
            const H = git(root, 'rev-parse', 'bugfix/prior-accept');

            git(root, 'switch', '--quiet', 'develop');

            const list: PunchList = {
                schemaVersion: 1,
                id: 'prior-accept',
                kind: 'bugfix',
                after: 'hold',
                title: 'Prior accept continuity',
                goal: 'Verify prior Accept decisions attach to next candidate.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'build', title: 'Build', mode: 'BUG_FIX', profile: 'anthropic-opus-5.5', allowed: 'code', goal: 'Build.', steps: ['Build.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const listFile = join(mkdtempSync(join(tmpdir(), 'lad-loop3-list-')), 'list.json');
            const listText = JSON.stringify(list);

            writeFileSync(listFile, listText);

            const rc1: ReviewFinding = {
                id: 'RC-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
                title: 'Rare one', location: 'hello.txt:1', affects: 'a', trigger: 'rare', conditions: 'rare', fixed: false,
            };
            const rc2: ReviewFinding = {
                id: 'RC-2', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
                title: 'Rare two', location: 'hello.txt:1', affects: 'b', trigger: 'rare', conditions: 'rare', fixed: false,
            };
            const store = RunStore.reserve(root);
            const state: RunState = {
                runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: null, revision: 1,
                punchLists: [{
                    file: listFile, digest: createHash('sha256').update(listText).digest('hex'), id: list.id, occurrence: 0,
                    branch: 'bugfix/prior-accept', base: 'develop', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: B, endCommit: H,
                        rounds: 0, turns: 1, attempt: 1, result: baseResult('BUG_FIX', { findings: [rc1, rc2] }),
                        recordedFindings: [{ attempt: 1, turn: 1, finding: rc1 }, { attempt: 1, turn: 1, finding: rc2 }],
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            };

            store.save(state);
            const config = loadRepositoryConfig(root);
            const ctx: RunContext = { root, config, store, git: new Git(root), print: () => undefined, interrupted: false };

            const hold1 = await mergeHeldBranchDetailed(state, ctx, false);

            assert.equal(hold1.outcome, 'held-decision');
            const pending1 = state.punchLists[0]!.pendingCritical!;

            assert.equal(pending1.subjects.length, 2);

            // Mixed Accept RC-1 (with blank reason) + Fix RC-2 (with operator guidance note)
            const mixed = await submitGroupDisposition(root, {
                requestId: 'req-prior-1',
                run: pending1.run,
                occurrence: pending1.occurrence,
                revision: pending1.revision,
                group: pending1.group,
                decisions: [
                    { subject: pending1.subjects[0]!.subject, choice: 'Accept', reason: '' },
                    { subject: pending1.subjects[1]!.subject, choice: 'Fix', reason: 'Keep the fix scoped to hello.txt.' },
                ],
            }, { actor: 'operator-1' });

            assert.equal(mixed.status, 200);
            assert.equal(mixed.receipt?.outcome, 'repair');
            assert.equal(mixed.receipt?.decisions.find((d) => d.subjectKey === pending1.subjects[0]!.subjectKey)?.reason, '');

            // Drive the repair job + verification audit
            const repairState = store.load();
            let repairPromptSeen = '';
            const repairDriver: Driver = {
                canEnforceReadOnly: true,
                async turn(req) {
                    if (req.readOnly === true) {
                        return {
                            sessionId: 'v-1',
                            output: baseResult('CLOSING_AUDIT', {
                                coverage: [
                                    { path: 'hello.txt', units: ['fix'], checks: 'SECURITY', result: 'clean' },
                                    { path: 'test/rc2.mjs', units: ['proof'], checks: 'TEST_PROOF', result: 'clean' },
                                ],
                            }),
                            error: null,
                        };
                    }

                    repairPromptSeen = req.message;

                    if (readFileSync(join(req.cwd, 'hello.txt'), 'utf8').includes('fixed-rc2')) {
                        throw new Error(`unexpected retry of repair job: ${req.message.slice(0, 400)}`);
                    }

                    mkdirSync(join(req.cwd, 'test'), { recursive: true });
                    writeFileSync(join(req.cwd, 'test', 'rc2.mjs'), [
                        "import { readFileSync, writeFileSync } from 'node:fs';",
                        "if (!readFileSync('hello.txt', 'utf8').includes('fixed-rc2')) {",
                        "    writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"1\"><testcase name=\"rc2\"><failure type=\"AssertionError\">missing</failure></testcase></testsuite>');",
                        '    process.exit(1);',
                        '}',
                        "writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"0\"><testcase name=\"rc2\"/></testsuite>');",
                    ].join('\n'));
                    writeFileSync(join(req.cwd, 'hello.txt'), 'initial-work fixed-rc2\n');
                    git(req.cwd, 'add', '--all');
                    git(req.cwd, 'commit', '--quiet', '-m', ':bug: Fix RC-2');

                    return {
                        sessionId: 'r-1',
                        output: baseResult('REMEDIATION', {
                            findings: [{ ...rc2, fixed: true, proofTest: 'rc2' }],
                            findingReview: [{ finding: 'RC-2', status: 'fixed', evidence: 'Fixed RC-2.' }],
                        }),
                        error: null,
                    };
                },
            };

            await drive(repairState, { ...ctx, drivers: { claude: repairDriver, codex: repairDriver, agy: repairDriver } });

            const nextPending = repairState.punchLists[0]!.pendingCritical!;

            assert.match(repairPromptSeen, /Operator note: Keep the fix scoped to hello\.txt\./, 'optional Fix note must be forwarded to the repair agent');
            assert.deepEqual(nextPending.subjects.map((s) => s.findingId), ['RC-1']);
            assert.equal(nextPending.subjects[0]!.priorDecision?.choice, 'Accept');
            assert.equal(nextPending.subjects[0]!.priorDecision?.reason, '');
            assert.equal(nextPending.subjects[0]!.priorDecision?.candidate, pending1.C);
            assert.equal(nextPending.subjects[0]!.priorDecision?.actor, 'operator-1');

            // Verify accepting on C' with omitted reason also publishes cleanly.
            const finalAccept = await submitGroupDisposition(root, {
                requestId: 'req-prior-2',
                run: nextPending.run,
                occurrence: nextPending.occurrence,
                revision: nextPending.revision,
                group: nextPending.group,
                decisions: [{ subject: nextPending.subjects[0]!.subject, choice: 'Accept' }],
            }, { actor: 'operator-1' });

            assert.equal(finalAccept.status, 200);
            assert.equal(store.load().status, 'done');

            // Verify watch.html renders optional note input (not required) and pre-fills prior Accept decisions cleanly.
            const html = readFileSync(join(process.cwd(), 'runner', 'web', 'watch.html'), 'utf8');

            assert.match(html, /subject\.priorDecision/);
            assert.match(html, /checked: priorAccept/);
            assert.match(html, /Previously Accepted on candidate/);
            assert.doesNotMatch(html, /critical-reason[^\n]*required:\s*true/);

            // Verify unresolvedCriticalSubjects itself stays clean and deterministic.
            const open = unresolvedCriticalSubjects(repairState, 0, list, repairState.punchLists[0]!);

            assert.deepEqual(open.map((s) => s.findingId), ['RC-1']);
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });
});
