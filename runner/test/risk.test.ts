import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { loadRepositoryConfig } from '../src/config.ts';
import { Git } from '../src/git.ts';
import { notesCommand } from '../src/ledger-command.ts';
import { readLedger, recordReviews } from '../src/ledger.ts';
import { tailSection } from '../src/prompt.ts';
import type { PunchList } from '../src/punch-list.ts';
import { validatePunchListText } from '../src/punch-list.ts';
import { taskResultProblems } from '../src/result.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { autoFix, defaultRiskBar, effectiveFindingRoute, findingRoute, parseRiskBar, riskSection } from '../src/risk.ts';
import { missingCriticalProofReason, unresolvedCriticalSubjects } from '../src/findings.ts';
import { drive, partitionRareCriticalQuestions, tailSkipReason } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState, TaskRun } from '../src/state.ts';
import { ledgerAction } from '../src/watch.ts';

function finding(id: string, severity: ReviewFinding['severity'], likelihood: NonNullable<ReviewFinding['likelihood']>): ReviewFinding {
    return {
        id, lens: 'EXECUTION_PATH', severity, likelihood, confidence: 'confirmed', conditions: 'Two blocks move in opposite directions.',
        title: `Defect ${id}.`, affects: 'A voided invoice stays in the monthly total.', trigger: '1. A clerk voids two invoices. 2. The clerk opens the monthly report.', location: 'app/Rules.php:12', fixed: false, proofTest: null,
    };
}

function taskRun(id: string, overrides: Partial<TaskRun> = {}): TaskRun {
    return {
        id, profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's', startCommit: 'a', endCommit: 'a', rounds: 0, turns: 1, result: null,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false, ...overrides,
    };
}

function tail(): PunchList {
    return {
        schemaVersion: 1, id: 'rules', kind: 'bugfix', title: 'Rules', goal: 'The rules hold.', authority: [{ path: 'ladstack.json', governs: 'everything' }],
        tasks: [
            { id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Fixed.', domains: ['TIME'], steps: ['Fix it.'], outcomes: ['Fixed.'], checks: ['true'] },
            { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh', allowed: 'read-only', goal: 'Audited.', steps: ['Audit.'], outcomes: ['Audited.'] },
            { id: 'remediation', title: 'Fix', mode: 'REMEDIATION', profile: 'google-gemini-4-neon', effort: 'xhigh', allowed: 'code', goal: 'Fixed.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
        ],
    } as PunchList;
}

describe('the risk bar', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-risk-state-'));
    });

    it('fixes Critical and High that are not rare, sends rare ones to a person, and records the rest', () => {
        assert.deepEqual(
            [finding('1', 'critical', 'uncommon'), finding('2', 'high', 'routine'), finding('3', 'critical', 'rare'), finding('4', 'high', 'rare'), finding('5', 'medium', 'routine'), finding('6', 'low', 'deliberate')]
                .map((entry) => findingRoute(entry, defaultRiskBar)),
            ['fix', 'fix', 'person', 'person', 'record', 'record'],
        );
    });

    it('reads a repository\'s bar from ladstack.json, and refuses a bar that fixes and sends the same case to a person', () => {
        const root = mkdtempSync(join(tmpdir(), 'lad-risk-'));
        const risk = { deployment: 'One server, one database, one queue server.', impossible: ['A second database or a read replica'], fix: { critical: ['deliberate', 'routine', 'uncommon', 'rare'], high: ['routine'] } };

        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5', risk: { ...risk, fix: { high: ['routine'] } } }));

        const bar = loadRepositoryConfig(root).risk;

        assert.equal(bar.deployment, 'One server, one database, one queue server.');
        assert.deepEqual(bar.fix.high, ['routine']);
        assert.deepEqual(parseRiskBar(risk).problems, ['risk: critical at rare is both fixed and sent to a person; choose one']);
        assert.deepEqual(parseRiskBar({ fix: { urgent: ['rare'] } }).problems, ['risk.fix.urgent must be a severity (critical, high, medium, low) with a list of likelihoods (deliberate, routine, uncommon, rare)']);

        const text = riskSection(parseRiskBar({ ...risk, fix: undefined }).bar).join('\n');

        assert.match(text, /The application: One server, one database, one queue server\./);
        assert.match(text, /- A second database or a read replica/);
        assert.match(text, /\*\*Fixed in the run:\*\* critical when deliberate, routine, uncommon; high when deliberate, routine, uncommon\./);
        assert.match(text, /\*\*Sent to a person to judge:\*\* critical when rare; high when rare\./);
    });

    it('gives the remediation only the findings to fix, and skips it when no finding meets the bar', () => {
        const punchList = tail();
        const auditWith = (findings: ReviewFinding[]): PunchListRun => ({
            file: '/x.json', digest: 'd', id: 'rules', branch: 'bugfix/rules', base: 'develop', after: 'hold', status: 'running',
            tasks: [taskRun('build', { startCommit: 'a', endCommit: 'b' }), taskRun('audit', { startCommit: 'b', endCommit: 'b', result: { findings } as TaskResult }), taskRun('remediation', { status: 'pending' })],
        });

        const mixed = auditWith([finding('A-1', 'critical', 'uncommon'), finding('A-2', 'high', 'rare'), finding('A-3', 'medium', 'routine')]);
        const text = tailSection(punchList, mixed, { id: 'remediation' }).join('\n');

        assert.match(text, /The findings that the risk bar sends to a fix:\n\n- A-1 /);
        assert.doesNotMatch(text, /- A-2 |- A-3 /);
        assert.match(text, /2 other findings go to a person to judge or to the known limits\. Don't fix them\./);
        assert.equal(tailSkipReason(punchList, mixed, 'remediation'), null);
        assert.match(tailSkipReason(punchList, auditWith([finding('A-2', 'high', 'rare')]), 'remediation') ?? '', /no finding of the audit, audit, meets the risk bar for a fix/);
    });

    it('lets a follow-up end with one audit pair, also when a task names a domain', () => {
        const errors = (list: PunchList): string[] => validatePunchListText(JSON.stringify(list)).findings.filter((entry) => entry.severity === 'error').map((entry) => entry.message);

        assert.ok(errors(tail()).some((message) => /a second pair must follow the first/.test(message)));
        assert.deepEqual(errors({ ...tail(), followUp: true }).filter((message) => /second pair/.test(message)), []);
    });

    it('waits for a person\'s judgment in the ledger, and moves a finding to the offered notes when the person chooses to fix it', () => {
        const root = mkdtempSync(join(tmpdir(), 'lad-risk-ledger-'));
        const list = join(root, 'list.json');

        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
        writeFileSync(list, JSON.stringify(tail()));
        new RunStore(root, '20261124-010000').save({
            runId: '20261124-010000', repository: root, createdAt: '2026-11-24T01:00:00.000Z', status: 'done', reason: null,
            punchLists: [{
                file: list, digest: 'd', id: 'rules', branch: 'bugfix/rules', base: 'develop', after: 'hold', status: 'merged',
                tasks: [
                    taskRun('build', { result: { notes: [] } as unknown as TaskResult }),
                    taskRun('audit', { result: { notes: [], findings: [finding('A-1', 'critical', 'uncommon'), finding('A-2', 'high', 'rare'), finding('A-3', 'low', 'routine')] } as unknown as TaskResult }),
                    taskRun('remediation', { result: { notes: [], findings: [{ ...finding('A-1', 'critical', 'uncommon'), fixed: true }], findingReview: [{ finding: 'A-1', status: 'fixed', evidence: 'c1' }] } as unknown as TaskResult }),
                ],
            }],
        });

        const notes = readLedger(root);
        const judge = notes.find((note) => note.id === 'A-2')!;
        const limit = notes.find((note) => note.id === 'A-3')!;

        assert.deepEqual(notes.filter((note) => note.source === 'finding').map((note) => [note.id, note.status]), [['A-2', 'judge'], ['A-3', 'limit']]);
        assert.equal(judge.finding?.affects, 'A voided invoice stays in the monthly total.');
        assert.equal(judge.finding?.policyProvenance, 'unknown');

        // AU-27: Editing today's ladstack.json risk bar MUST NOT hide or reclassify open findings from an unpinned archive!
        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
            gate: ['true'],
            defaultProfile: 'anthropic-opus-5.5',
            risk: {
                deployment: 'Strict today',
                impossible: [],
                fix: { critical: ['deliberate', 'routine', 'uncommon'], high: ['deliberate', 'routine', 'uncommon', 'rare'], medium: ['deliberate', 'routine', 'uncommon', 'rare'], low: ['deliberate', 'routine', 'uncommon', 'rare'] },
                person: { critical: ['rare'], high: [], medium: [], low: [] },
            },
        }));
        const afterEdit = readLedger(root).filter((note) => note.source === 'finding');

        assert.deepEqual(
            afterEdit.map((note) => [note.id, note.status, note.finding?.policyProvenance]),
            [['A-2', 'judge', 'unknown'], ['A-3', 'limit', 'unknown']],
            'editing today’s risk bar must never make an unpinned archive’s open findings disappear or change routing (AU-27)',
        );

        const out: string[] = [];

        assert.equal(notesCommand(['promote', judge.handle, '--repo', root], (text) => out.push(text)), 0);
        assert.deepEqual(ledgerAction(root, { action: 'promote', handles: [judge.handle] }, () => undefined).ok, false, 'an offered note is not promoted again');
        assert.equal(ledgerAction(root, { action: 'dismiss', handles: [limit.handle], reason: 'Not a bug for us.' }, () => undefined).ok, true);
        assert.deepEqual(readLedger(root).filter((note) => note.source === 'finding').map((note) => [note.id, note.status]), [['A-2', 'offered'], ['A-3', 'dismissed']]);

        // Unpinned archive with an open routine-High finding also stays visible under judge (never silently dropped by today's bar).
        new RunStore(root, '20261124-020000').save({
            runId: '20261124-020000', repository: root, createdAt: '2026-11-24T02:00:00.000Z', status: 'done', reason: null,
            punchLists: [{
                file: list, digest: 'd', id: 'rules', branch: 'bugfix/rules-2', base: 'develop', after: 'hold', status: 'merged',
                tasks: [
                    taskRun('build', { result: { notes: [] } as unknown as TaskResult }),
                    taskRun('audit', { result: { notes: [], findings: [finding('A-4', 'high', 'routine')] } as unknown as TaskResult }),
                ],
            }],
        });
        const a4 = readLedger(root).find((note) => note.id === 'A-4');

        assert.equal(a4?.status, 'judge', 'open finding from unpinned archive must stay visible as judge with unknown provenance (AU-27)');
        assert.equal(a4?.finding?.policyProvenance, 'unknown');
    });

    it('records a note that a notes review sends to a person as waiting for a judgment', () => {
        const root = mkdtempSync(join(tmpdir(), 'lad-risk-judge-'));

        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
        new RunStore(root, '20261119-010000').save({
            runId: '20261119-010000', repository: root, createdAt: '2026-11-19T01:00:00.000Z', status: 'done', reason: null,
            punchLists: [{ file: '/x.json', digest: 'd', id: 'slice', branch: 'feature/slice', base: 'develop', after: 'merge', status: 'merged', tasks: [taskRun('old', { result: { notes: ['Two managers save at once.'] } as TaskResult })] }],
        });

        const [note] = readLedger(root);

        recordReviews(root, 'review', 'review-notes', [note!], [{ note: note!.handle, status: 'judge', evidence: 'Affects: the project page. How it happens: two managers save the same project in the same second.' }]);

        const [after] = readLedger(root);

        assert.equal(after?.status, 'judge');
        assert.equal(after?.history.at(-1)?.kind, 'judging');
    });

    it('groups every unresolved Critical by origin, validates schema findingRefs, blocks spoofed repair-/unqualified proof overrides, and tracks policy provenance', () => {
        // Even under a customized risk matrix that attempts to auto-fix rare Critical, autoFix MUST return false and route to person/judge.
        const customBar = {
            deployment: 'Custom',
            impossible: [],
            fix: { critical: ['deliberate', 'routine', 'uncommon', 'rare'] as const, high: ['routine'] as const, medium: [] as const, low: [] as const },
            person: { critical: [] as const, high: ['rare'] as const, medium: [] as const, low: [] as const },
        } as unknown as typeof defaultRiskBar;

        assert.equal(autoFix(finding('C-RARE', 'critical', 'rare'), customBar), false);
        assert.equal(effectiveFindingRoute(finding('C-RARE', 'critical', 'rare'), customBar), 'person');
        assert.equal(autoFix(finding('C-UNCOMMON', 'critical', 'uncommon'), customBar), true);
        assert.equal(autoFix(finding('H-RARE', 'high', 'rare'), customBar), false);

        // AU-10: result.schema.json natively accepts `findingRefs` on questions.
        assert.deepEqual(taskResultProblems({
            status: 'needs_input', summary: 'Question.', guidanceUsed: [], steps: [], findings: [], decisions: [], domainChecks: [],
            dependenciesAdded: [], commitMessage: null, commits: [], noChange: null, notes: [], noteReview: [], findingReview: [],
            coverage: [], brief: [], story: [], requirementReview: [], walk: [], handoff: null,
            questions: [{ question: 'Approve accepting RC-1?', options: ['Yes', 'No'], recommendation: null, recommended: null, findingRefs: ['RC-1'] }],
        }), []);

        // AU-10: origin-qualified rare-Critical question with wording "approve" parks cleanly; ambiguous bare F-1 across two tasks stays blocking!
        const collisionRun: PunchListRun = {
            file: '/x.json', digest: 'd', id: 'rules', occurrence: 0, branch: 'bugfix/rules', base: 'develop', after: 'merge', status: 'running',
            tasks: [
                taskRun('task-a', { result: { findings: [finding('F-1', 'critical', 'rare')] } as TaskResult }),
                taskRun('task-b', { result: { findings: [finding('F-1', 'high', 'routine')] } as TaskResult }),
            ],
        };
        const rareResult = { findings: [finding('RC-1', 'critical', 'rare'), finding('ORD-1', 'high', 'routine')] } as TaskResult;
        const split = partitionRareCriticalQuestions([
            { question: 'Should we approve accepting RC-1?', options: ['Yes', 'No'], recommendation: null, findingRefs: ['RC-1'] },
            { question: 'Should we approve accepting task-a:F-1?', options: ['Yes', 'No'], recommendation: null, findingRefs: ['task-a:F-1'] },
            { question: 'Should we fix F-1?', options: ['Yes', 'No'], recommendation: null }, // ambiguous bare F-1 across task-a & task-b!
            { question: 'Should we handle RC-1 and ORD-1?', options: ['Yes', 'No'], recommendation: null, findingRefs: ['RC-1', 'ORD-1'] },
            { question: 'Which timezone should new accounts default to?', options: ['UTC', 'Local'], recommendation: null },
        ], collisionRun, rareResult, 'current');

        assert.equal(split.parked.length, 2, 'only unambiguous rare-Critical-only questions park');
        assert.equal(split.blocking.length, 3, 'ambiguous bare F-1, mixed question, and general question stay blocking');

        // Duplicate local finding IDs across tasks + AU-7 recordedFindings surviving continuation + AU-8 repair- spoof blocked + AU-9 unqualified proof override blocked.
        const pl: PunchList = {
            schemaVersion: 1, id: 'dup-crit', kind: 'bugfix', title: 'Dup', goal: 'Goal.', authority: [{ path: 'ladstack.json', governs: 'x' }],
            requirements: [
                { id: 'R-1', severity: 'critical', status: 'covered' },
                { id: 'R-2', severity: 'critical', status: 'covered' },
            ],
            tasks: [
                { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Built.', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] },
                { id: 'repair-spoof', title: 'Ordinary spoof', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Spoof.', steps: ['Spoof.'], outcomes: ['Done.'], checks: ['true'] },
                { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', allowed: 'read-only', goal: 'Audited.', steps: ['Audit.'], outcomes: ['Audited.'] },
                { id: 'fix', title: 'Fix', mode: 'REMEDIATION', profile: 'google-gemini-4-neon', allowed: 'code', goal: 'Fixed.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
            ],
        } as PunchList;
        const run: PunchListRun = {
            file: '/x.json', digest: 'd', id: 'dup-crit', occurrence: 0, branch: 'bugfix/dup-crit', base: 'develop', after: 'merge', status: 'held',
            tasks: [
                // Continuation turn emptied result.findings, while recordedFindings retains F-1 (AU-7).
                taskRun('build', {
                    attempt: 1,
                    recordedFindings: [{ attempt: 1, turn: 1, finding: finding('F-1', 'critical', 'rare') }],
                    result: { findings: [finding('H-R', 'high', 'rare')] } as TaskResult,
                }),
                // Ordinary task named `repair-spoof` tries to settle build's F-1 AND override R-1/R-2 to met (both MUST be ignored under AU-8 & AU-9!).
                taskRun('repair-spoof', {
                    attempt: 1, startCommit: 'a', endCommit: 'b',
                    result: {
                        findings: [{ ...finding('F-1', 'critical', 'rare'), fixed: true }],
                        findingReview: [{ finding: 'F-1', status: 'fixed', evidence: 'spoofed' }],
                        requirementReview: [
                            { requirement: 'R-1', verdict: 'met', evidence: 'spoofed', proves: 'spoofed', finding: null },
                            { requirement: 'R-2', verdict: 'met', evidence: 'spoofed', proves: 'spoofed', finding: null },
                        ],
                    } as unknown as TaskResult,
                }),
                // Audit marks R-1 unproven and omits R-2 completely (both must hold under AU-9).
                taskRun('audit', {
                    attempt: 1,
                    result: { findings: [finding('F-1', 'critical', 'uncommon')], requirementReview: [{ requirement: 'R-1', verdict: 'unproven', evidence: 'No test', proves: 'None', finding: null }] } as TaskResult,
                }),
                taskRun('fix', { attempt: 1, result: { findings: [], findingReview: [{ finding: 'F-1', status: 'disputed', evidence: 'Guard handles it.' }] } as unknown as TaskResult }),
            ],
        };

        const subjects = unresolvedCriticalSubjects({ runId: 'run-1' }, 0, pl, run);

        assert.equal(subjects.length, 2, 'repair-spoof cannot clear F-1 and recordedFindings preserves build:F-1');
        assert.deepEqual(subjects.map((s) => [s.task, s.findingId, s.disputed]).sort(), [['audit', 'F-1', true], ['build', 'F-1', false]]);

        const proofHold = missingCriticalProofReason(pl, run) ?? '';

        assert.match(proofHold, /R-1: No test/, 'ordinary task cannot override audit unproven verdict (AU-9)');
        assert.match(proofHold, /R-2: no authorized closing audit verdict/, 'missing audit verdict for covered critical requirement must hold (AU-9)');
    });

    it('preserves an earlier open Critical finding when a same-attempt continuation repeats its ID at lower severity (AU-7)', () => {
        const pl: PunchList = {
            schemaVersion: 1, id: 'au7-downgrade', kind: 'bugfix', title: 'AU-7', goal: 'Goal.', authority: [{ path: 'ladstack.json', governs: 'x' }],
            tasks: [{ id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Built.', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] }],
        } as PunchList;
        const run: PunchListRun = {
            file: '/x.json', digest: 'd', id: 'au7-downgrade', occurrence: 0, branch: 'bugfix/au7', base: 'develop', after: 'merge', status: 'held',
            tasks: [
                taskRun('build', {
                    attempt: 1,
                    recordedFindings: [
                        { attempt: 1, turn: 1, finding: finding('RC-7', 'critical', 'rare') },
                        { attempt: 1, turn: 2, finding: finding('RC-7', 'low', 'rare') },
                    ],
                    result: { findings: [finding('RC-7', 'low', 'rare')] } as TaskResult,
                }),
            ],
        };

        const subjects = unresolvedCriticalSubjects({ runId: 'run-au7' }, 0, pl, run);

        assert.equal(subjects.length, 1, 'same-attempt severity downgrade must NEVER remove an open Critical');
        assert.equal(subjects[0]!.findingId, 'RC-7');
        assert.equal(subjects[0]!.severity, 'critical');
    });

    it('matches exact attempt, rejects ambiguous bare IDs across attempts, and requires accepted fix proof for repair settlement (AU-8)', () => {
        const pl: PunchList = {
            schemaVersion: 1, id: 'au8-attempt', kind: 'bugfix', title: 'AU-8', goal: 'Goal.', authority: [{ path: 'ladstack.json', governs: 'x' }],
            tasks: [{ id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Built.', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] }],
        } as PunchList;
        const baseRun: PunchListRun = {
            file: '/x.json', digest: 'd', id: 'au8-attempt', occurrence: 0, branch: 'bugfix/au8', base: 'develop', after: 'merge', status: 'held',
            tasks: [
                taskRun('build', {
                    attempt: 2,
                    recordedFindings: [
                        { attempt: 1, turn: 1, finding: finding('F-1', 'critical', 'rare') },
                        { attempt: 2, turn: 2, finding: finding('F-1', 'critical', 'rare') },
                    ],
                    result: { findings: [finding('F-1', 'critical', 'rare')] } as TaskResult,
                }),
            ],
        };

        const before = unresolvedCriticalSubjects({ runId: 'run-au8' }, 0, pl, baseRun);

        assert.equal(before.length, 2, 'both attempt 1 and attempt 2 F-1 must be distinct unresolved Critical subjects');
        const attempt2Card = before.find((card) => card.subject[0][3] === 2)!;

        // 1. Repair job selected for attempt 2 using ambiguous bare ID `F-1` MUST settle NEITHER attempt!
        const bareRun: PunchListRun = {
            ...baseRun,
            tasks: [
                ...baseRun.tasks,
                taskRun('repair-1', {
                    repairJobId: 'job-1',
                    repairSubjects: [attempt2Card],
                    startCommit: 'c1',
                    endCommit: 'c2',
                    proofs: [{ subject: 'finding', id: 'F-1', onStartCommit: 'failed' }],
                    result: {
                        findings: [{ ...finding('F-1', 'critical', 'rare'), fixed: true, proofTest: 't1' }],
                        findingReview: [{ finding: 'F-1', status: 'fixed', evidence: 'bare id' }],
                    } as unknown as TaskResult,
                }),
            ],
        };

        assert.equal(unresolvedCriticalSubjects({ runId: 'run-au8' }, 0, pl, bareRun).length, 2, 'bare ID across multiple attempts must not settle either');

        // 2. Repair job with exact subjectKey but missing accepted red-on-start proof MUST settle NEITHER!
        const noProofRun: PunchListRun = {
            ...baseRun,
            tasks: [
                ...baseRun.tasks,
                taskRun('repair-2', {
                    repairJobId: 'job-2',
                    repairSubjects: [attempt2Card],
                    startCommit: 'c1',
                    endCommit: 'c2',
                    proofs: [],
                    result: {
                        findings: [{ ...finding('F-1', 'critical', 'rare'), fixed: true }],
                        findingReview: [{ finding: attempt2Card.subjectKey, status: 'fixed', evidence: 'no proof' }],
                    } as unknown as TaskResult,
                }),
            ],
        };

        assert.equal(unresolvedCriticalSubjects({ runId: 'run-au8' }, 0, pl, noProofRun).length, 2, 'repair without accepted proof must not settle');

        // 3. Repair job bound to attempt 2 with exact subjectKey AND accepted red-on-start proof settles ONLY attempt 2!
        const exactRun: PunchListRun = {
            ...baseRun,
            tasks: [
                ...baseRun.tasks,
                taskRun('repair-3', {
                    repairJobId: 'job-3',
                    repairSubjects: [attempt2Card],
                    startCommit: 'c1',
                    endCommit: 'c2',
                    proofs: [{ subject: 'finding', id: 'F-1', onStartCommit: 'failed' }],
                    result: {
                        findings: [{ ...finding('F-1', 'critical', 'rare'), fixed: true, proofTest: 't1' }],
                        findingReview: [{ finding: attempt2Card.subjectKey, status: 'fixed', evidence: 'exact attempt 2 fixed' }],
                    } as unknown as TaskResult,
                }),
            ],
        };
        const after = unresolvedCriticalSubjects({ runId: 'run-au8' }, 0, pl, exactRun);

        assert.equal(after.length, 1, 'repair selected for attempt 2 must settle ONLY attempt 2');
        assert.equal(after[0]!.subject[0][3], 1, 'attempt 1 MUST remain open');
    });

    it('rejects unfinished audit verdicts, broken verdicts naming nonexistent findings, and resumed contained-tip merges without proof (AU-9)', async () => {
        const pl: PunchList = {
            schemaVersion: 1, id: 'au9-proof', kind: 'bugfix', title: 'AU-9', goal: 'Goal.', authority: [{ path: 'ladstack.json', governs: 'x' }],
            requirements: [{ id: 'R-1', severity: 'critical', status: 'covered' }],
            tasks: [
                { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Built.', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] },
                { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', allowed: 'read-only', goal: 'Audited.', steps: ['Audit.'], outcomes: ['Audited.'] },
            ],
        } as PunchList;

        // 1. Unfinished CLOSING_AUDIT (`running`) claiming `met` MUST still hold unproven.
        const unfinishedRun: PunchListRun = {
            file: '/x.json', digest: 'd', id: 'au9-proof', occurrence: 0, branch: 'bugfix/au9', base: 'develop', after: 'merge', status: 'held',
            tasks: [
                taskRun('build'),
                taskRun('audit', {
                    status: 'running',
                    result: { findings: [], requirementReview: [{ requirement: 'R-1', verdict: 'met', evidence: 'incomplete', proves: 'incomplete', finding: null }] } as unknown as TaskResult,
                }),
            ],
        };

        assert.match(missingCriticalProofReason(pl, unfinishedRun) ?? '', /no authorized closing audit verdict/);

        // 2. Done CLOSING_AUDIT claiming `broken` with a nonexistent finding ID `A-999` MUST still hold unproven.
        const ghostBrokenRun: PunchListRun = {
            file: '/x.json', digest: 'd', id: 'au9-proof', occurrence: 0, branch: 'bugfix/au9', base: 'develop', after: 'merge', status: 'held',
            tasks: [
                taskRun('build'),
                taskRun('audit', {
                    status: 'done',
                    result: { findings: [], requirementReview: [{ requirement: 'R-1', verdict: 'broken', evidence: 'broken', proves: 'x', finding: 'A-999' }] } as unknown as TaskResult,
                }),
            ],
        };

        assert.match(missingCriticalProofReason(pl, ghostBrokenRun) ?? '', /nonexistent finding "A-999"/);

        // 3. Done CLOSING_AUDIT claiming `broken` WITH an actual matching finding clears the missing-proof hold (and feeds into Critical decision!).
        const linkedBrokenRun: PunchListRun = {
            file: '/x.json', digest: 'd', id: 'au9-proof', occurrence: 0, branch: 'bugfix/au9', base: 'develop', after: 'merge', status: 'held',
            tasks: [
                taskRun('build'),
                taskRun('audit', {
                    status: 'done',
                    result: { findings: [finding('A-1', 'critical', 'rare')], requirementReview: [{ requirement: 'R-1', verdict: 'broken', evidence: 'broken', proves: 'x', finding: 'A-1' }] } as unknown as TaskResult,
                }),
            ],
        };

        assert.equal(missingCriticalProofReason(pl, linkedBrokenRun), null);

        // 4. Resuming a missing-proof hold via `drive()` when admitted H is already contained in develop MUST stay held!
        const repo = mkdtempSync(join(tmpdir(), 'lad-au9-repo-'));
        const runGit = (...args: string[]): string => {
            const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });

            assert.equal(res.status, 0, res.stderr);

            return res.stdout.trim();
        };

        runGit('init', '--quiet', '--initial-branch=main');
        runGit('config', 'user.email', 'test@example.com');
        runGit('config', 'user.name', 'Test');
        writeFileSync(join(repo, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
        runGit('add', '--all');
        runGit('commit', '--quiet', '-m', ':tada: Init');
        runGit('switch', '--quiet', '--create', 'develop');
        const B = runGit('rev-parse', 'develop');

        runGit('switch', '--quiet', '--create', 'bugfix/au9-proof', 'develop');
        const plFile = join(mkdtempSync(join(tmpdir(), 'lad-au9-pl-')), 'au9-proof.json');
        const plText = JSON.stringify(pl);

        writeFileSync(plFile, plText);
        const store = RunStore.reserve(repo);
        const state: RunState = {
            runId: store.runId, repository: repo, createdAt: new Date().toISOString(), status: 'held', reason: 'missing proof', revision: 1,
            punchLists: [{
                file: plFile, digest: createHash('sha256').update(plText).digest('hex'), id: 'au9-proof', occurrence: 0,
                branch: 'bugfix/au9-proof', base: 'develop', after: 'merge', status: 'held',
                tasks: [
                    taskRun('build', { startCommit: B, endCommit: B }),
                    taskRun('audit', { startCommit: B, endCommit: B, result: { findings: [], requirementReview: [{ requirement: 'R-1', verdict: 'unproven', evidence: 'missing test', proves: 'none', finding: null }] } as unknown as TaskResult }),
                ],
            }],
        };

        store.save(state);
        await drive(state, { root: repo, config: loadRepositoryConfig(repo), store, git: new Git(repo), print: () => undefined, interrupted: false });
        assert.equal(state.status, 'held', 'resuming missing-proof hold with H contained in base must stay held');
        assert.equal(state.punchLists[0]!.status, 'held', 'list must NOT be marked merged without mandatory proof');
        assert.match(state.reason ?? '', /mandatory proof is missing/i);
    });

    it('validates full run/occurrence/attempt in findingRefs and blocks questions asking for non-disposition permissions (AU-10)', () => {
        const run: PunchListRun = {
            file: '/x.json', digest: 'd', id: 'rules', occurrence: 0, branch: 'bugfix/rules', base: 'develop', after: 'merge', status: 'running',
            tasks: [
                taskRun('audit', {
                    attempt: 1,
                    recordedFindings: [{ attempt: 1, turn: 1, finding: finding('RC-1', 'critical', 'rare') }],
                    result: { findings: [finding('RC-1', 'critical', 'rare')] } as TaskResult,
                }),
            ],
        };
        const currentResult = { findings: [finding('RC-1', 'critical', 'rare')] } as TaskResult;
        const ctx = { runId: 'run-live', occurrence: 0, attempt: 1 };

        const split = partitionRareCriticalQuestions([
            // Valid full subjectKey matching exact run, occurrence, task, attempt, and disposition-only -> parks!
            { question: 'Should we accept or fix RC-1?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: ['run-live/0/audit#1:finding:RC-1'] },
            // Foreign runId in full subjectKey -> MUST BLOCK!
            { question: 'Should we accept RC-1?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: ['other-run/0/audit#1:finding:RC-1'] },
            // Wrong occurrence in full subjectKey -> MUST BLOCK!
            { question: 'Should we accept RC-1?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: ['run-live/2/audit#1:finding:RC-1'] },
            // Wrong attempt in full subjectKey -> MUST BLOCK!
            { question: 'Should we accept RC-1?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: ['run-live/0/audit#9:finding:RC-1'] },
            // Valid local rare Critical ref BUT also asks for release permission -> MUST BLOCK!
            { question: 'Should we accept RC-1 and grant release permission tonight?', options: ['Yes', 'No'], recommendation: null, findingRefs: ['run-live/0/audit#1:finding:RC-1'] },
            // Explicitly marked dispositionOnly: false -> MUST BLOCK!
            { question: 'Should we accept RC-1?', options: ['Accept', 'Fix'], recommendation: null, findingRefs: ['RC-1'], dispositionOnly: false },
        ], run, currentResult, 'audit', ctx);

        assert.equal(split.parked.length, 1, 'only exact-origin disposition-only rare Critical question may park');
        assert.equal(split.blocking.length, 5, 'wrong run/occ/attempt, release permission, and non-disposition questions MUST block');
    });
});
