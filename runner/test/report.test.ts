import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { punchListCopy, savePunchListCopy } from '../src/extend.ts';
import { buildScorecard, failureKind, renderScorecard, repeatedFailureKinds } from '../src/report.ts';
import { ledgerLine, notesByHandle } from '../src/ledger.ts';
import type { LedgerNote } from '../src/ledger.ts';
import { addNote, notesFile, readNotes } from '../src/notes.ts';
import { defaultRiskBar } from '../src/risk.ts';
import type { TaskResult } from '../src/result.ts';
import type { RunState, TaskRun } from '../src/state.ts';

const gate = ['lando gate'];

function result(overrides: Partial<TaskResult> = {}): TaskResult {
    return {
        status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [], dependenciesAdded: [],
        commitMessage: null, commits: [], decisions: [], domainChecks: [], noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [], story: [], requirementReview: [], walk: [], handoff: null, ...overrides,
    };
}

function taskRun(id: string, profile: string, overrides: Partial<TaskRun> = {}): TaskRun {
    return {
        id, profile, status: 'done', sessionId: 's', startCommit: 'a', endCommit: 'b', rounds: 0, turns: 1, result: result(),
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false, ...overrides,
    };
}

function run(): { state: RunState; events: Record<string, unknown>[] } {
    const file = join(mkdtempSync(join(tmpdir(), 'ladstack-report-')), 'list.json');
    writeFileSync(file, JSON.stringify({
        id: 'billing',
        tasks: [
            { id: 'void-invoice', mode: 'FEATURE_IMPLEMENTATION', covers: ['R-1', 'R-2'] },
            { id: 'review', mode: 'REVIEW_AND_FIX' },
        ],
    }));

    const state: RunState = {
        runId: 'r1', repository: '/repo', createdAt: '2026-10-23T00:00:00.000Z', status: 'done', reason: null,
        punchLists: [{
            file, digest: 'x', id: 'billing', branch: 'feature/billing', base: 'develop', after: 'merge', status: 'merged',
            tasks: [
                taskRun('void-invoice', 'anthropic-opus-5.5', {
                    turns: 3,
                    rounds: 2,
                    result: result({
                        guidanceUsed: [{ file: '/home/me/ladstack/guidance/modes/FEATURE_IMPLEMENTATION.md', why: 'The mode.' }, { file: 'lenses/DDD.md', why: 'Layers.' }],
                        steps: [{ step: 8, status: 'skipped', evidence: 'No flow map yet.' }],
                    }),
                }),
                taskRun('review', 'openai-gpt-6-astra', {
                    result: result({
                        findings: [
                            { id: 'F-1', proofTest: 'it refuses a second void', lens: 'EXECUTION_PATH', severity: 'high', conditions: 'none', likelihood: 'routine', confidence: 'confirmed', title: 'A refused void leaves the notice in the queue.', location: 'app/Application/Billing/UseCases/VoidInvoice.php:40', fixed: true },
                            { id: 'F-2', proofTest: null, lens: 'SECURITY', severity: 'medium', conditions: 'A signed-in clerk edits the hidden field.', likelihood: 'deliberate', confidence: 'high-confidence', title: 'The void form trusts a hidden invoice ID.', location: 'app/Livewire/Billing/VoidInvoiceForm.php:22', fixed: false },
                        ],
                    }),
                }),
            ],
        }],
    };
    const events = [
        { at: '2026-10-23T00:00:00.000Z', type: 'turn.started', task: 'void-invoice' },
        { at: '2026-10-23T00:01:00.000Z', type: 'feed', task: 'void-invoice', kind: 'usage', costUsd: 0.5, inputTokens: 1000, outputTokens: 100, durationMs: 60000 },
        { at: '2026-10-23T00:01:01.000Z', type: 'checks.failed', task: 'void-invoice', failures: ['`lando gate` exited 1:\nFAIL', 'commit 1234abcd "add void": the subject must be a gitmoji shortcode, one space, then a sentence; amend it'] },
        { at: '2026-10-23T00:02:00.000Z', type: 'questions', task: 'void-invoice', fromRunner: true, questions: [] },
        { at: '2026-10-23T00:03:00.000Z', type: 'checks.failed', task: 'void-invoice', failures: ['`lando gate` exited 1:\nFAIL'] },
        { at: '2026-10-23T00:05:00.000Z', type: 'task.done', task: 'void-invoice' },
        { at: '2026-10-23T00:05:01.000Z', type: 'turn.started', task: 'review' },
        { at: '2026-10-23T00:06:00.000Z', type: 'feed', task: 'review', kind: 'usage', costUsd: null, inputTokens: 5000, outputTokens: 300, durationMs: null },
        { at: '2026-10-23T00:07:01.000Z', type: 'task.done', task: 'review' },
    ];

    return { state, events };
}

describe('scorecard', () => {
    it('counts first passes, repair rounds, questions, usage, and time', () => {
        const { state, events } = run();
        const card = buildScorecard(state, events, gate, true);

        assert.deepEqual(card.totals, {
            tasks: 2, done: 2, firstPass: 1, repairRounds: 2, agentQuestions: 0, runnerQuestions: 1, noChange: 0,
            costUsd: 0.5, estimatedUsd: 0, inputTokens: 6000, cachedInputTokens: 0, outputTokens: 400, seconds: 420, turnSeconds: 420, checkSeconds: 0,
        });
        assert.deepEqual(card.failureKinds, { 'gate: lando gate': 2, 'commit style': 1 });
        assert.deepEqual(card.tasks[0]?.failureKinds, ['gate: lando gate', 'commit style']);
    });

    it('collects findings, skipped steps, guidance, and traced requirements', () => {
        const { state, events } = run();
        const card = buildScorecard(state, events, gate, true);

        assert.deepEqual(card.findings.map((finding) => [finding.severity, finding.fixed, finding.task]), [['high', true, 'review'], ['medium', false, 'review']]);
        assert.deepEqual(card.skippedSteps, { 'FEATURE_IMPLEMENTATION step 8': ['No flow map yet.'] });
        assert.deepEqual(card.guidance, { 'modes/FEATURE_IMPLEMENTATION.md': 1, 'lenses/DDD.md': 1 });
        assert.deepEqual(card.requirementsTraced, ['R-1', 'R-2']);
        assert.equal(buildScorecard(state, events, gate, false).requirementsTraced, null);
    });

    it("lists the follow-ups agents noted outside their tasks' scope", () => {
        const { state, events } = run();
        state.punchLists[0]!.tasks[0]!.result!.notes = ['The void form has no loading state.'];
        const card = buildScorecard(state, events, gate, true);

        assert.deepEqual(card.followUps, [{ task: 'void-invoice', note: 'The void form has no loading state.' }]);
        assert.match(renderScorecard(card), /## Follow-ups outside the tasks' scope\n\n- The void form has no loading state\. \(void-invoice\)/);
    });

    it('lists the decisions agents made without the operator, near the top', () => {
        const { state, events } = run();
        state.punchLists[0]!.tasks[1]!.result!.decisions = [{
            decision: 'What happens when a clerk voids an invoice that has a notice in the queue?',
            options: ['Refuse the void', 'Void the invoice and cancel the notice'],
            chose: 'Refuse the void',
            why: 'The customer gets no notice of a voided invoice; choose the other option to let clerks void at any time.',
            finding: 'AU-R2',
        }];
        const card = buildScorecard(state, events, gate, true);
        const text = renderScorecard(card);

        assert.equal(card.decisions[0]?.task, 'review');
        assert.match(text, /## Decisions made without you\n\n- \*\*What happens when a clerk voids an invoice that has a notice in the queue\?\*\* Chose: Refuse the void\. Other options: Void the invoice and cancel the notice\. Why: The customer gets no notice of a voided invoice; choose the other option to let clerks void at any time\. \(review AU-R2\)/);
        assert.ok(text.indexOf('## Decisions made without you') < text.indexOf('## Check failures by kind'));
        assert.match(renderScorecard(buildScorecard(run().state, events, gate, true)), /## Decisions made without you\n\nNone reported\./);
    });

    it('lists the compliance questions for the operator before the standards the agents applied', () => {
        const { state, events } = run();
        state.punchLists[0]!.tasks[0]!.result!.domainChecks = [
            { domain: 'TIME', kind: 'applied', item: 'Zone names from the IANA database.', source: 'https://www.iana.org/time-zones', note: 'Due dates store America/Denver; DueDateTest covers both changes.' },
            { domain: 'MONEY', kind: 'question', item: 'Which rounding rule applies to the tax of each line?', source: null, note: 'Each line rounds half up now.' },
        ];
        const text = renderScorecard(buildScorecard(state, events, gate, true));

        assert.match(text, /## Domain checks\n\n### Questions for you\n\n- MONEY: Which rounding rule applies to the tax of each line\? Each line rounds half up now\. \(void-invoice\)\n\n### Standards applied\n\n- TIME: Zone names from the IANA database\. Due dates store America\/Denver; DueDateTest covers both changes\. \(void-invoice; source: https:\/\/www\.iana\.org\/time-zones\)/);
        assert.match(renderScorecard(buildScorecard(run().state, events, gate, true)), /## Domain checks\n\nNone reported\./);
    });

    it('counts each task\'s notes, so a task that wrote none shows', () => {
        const { state, events } = run();
        const at = '2026-10-23T00:10:00.000Z';
        const noteEvent = (line: Record<string, unknown>): Record<string, unknown> => ({ at, type: 'note', task: 'void-invoice', note: { at, ...line } });

        events.push(
            noteEvent({ kind: 'note', id: 'N-1', agent: 'main', type: 'candidate', text: 'No stale check.', file: null, line: null }),
            noteEvent({ kind: 'note', id: 'N-2', agent: 'tests', type: 'observation', text: '12 queries.', file: null, line: null }),
            noteEvent({ kind: 'close', id: 'N-1', agent: 'main', how: 'finding', reason: 'F-1.' }),
        );
        const card = buildScorecard(state, events, gate, true);

        assert.deepEqual(card.tasks.find((score) => score.task === 'void-invoice')?.notes, { written: 2, bySubagents: 1, open: 1, fixed: 0, finding: 1, moved: 0, retracted: 0 });
        assert.match(renderScorecard(card), /## Notes\n\n1 of 2 tasks wrote no note\.\n\n\| Task \| Notes \| By subagents \| Open \| Fixed \| Finding \| Moved \| Retracted \|\n\| --- .*\n\| void-invoice \| 2 \| 1 \| 1 \| 0 \| 1 \| 0 \| 0 \|\n\| review \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \|/);
    });

    it('lists the guidance files no task read in this run or the runs before it', () => {
        const { state, events } = run();
        const earlier = run().state;
        earlier.punchLists[0]!.tasks[0]!.result!.guidanceUsed = [{ file: 'guidance/principles/scope-discipline.md', why: 'Scope.' }];
        const files = ['principles/scope-discipline.md', 'principles/write-plainly.md', 'modes/FEATURE_IMPLEMENTATION.md', 'lenses/DDD.md', 'sieves/RETRY_SAFETY.md'];

        assert.equal(buildScorecard(state, events, gate, true).guidanceUnread, null);
        assert.deepEqual(buildScorecard(state, events, gate, true, { files, earlier: [] }).guidanceUnread, {
            runs: 1, files: ['principles/scope-discipline.md', 'principles/write-plainly.md', 'sieves/RETRY_SAFETY.md'],
        });

        const card = buildScorecard(state, events, gate, true, { files, earlier: [earlier] });

        assert.deepEqual(card.guidanceUnread, { runs: 2, files: ['principles/write-plainly.md', 'sieves/RETRY_SAFETY.md'] });
        assert.match(renderScorecard(card), /## Guidance no task read in the last 2 runs\n\n- principles \(1\): write-plainly\n- sieves \(1\): RETRY_SAFETY\n/);
    });

    it('lists the guidance a result named that the session did not open, and the tests rerun on the start commit', () => {
        const { state, events } = run();
        const voidTask = state.punchLists[0]!.tasks[0]!;
        voidTask.proofs = [{ subject: 'requirement', id: 'R-1', onStartCommit: 'failed' }, { subject: 'requirement', id: 'R-2', onStartCommit: 'error' }];

        assert.deepEqual(buildScorecard(state, events, gate, true).guidanceNotOpened, [], 'no read or command is recorded, so nothing can be compared');

        events.push(
            { at: '2026-10-23T00:00:10.000Z', type: 'feed', task: 'void-invoice', kind: 'read', path: '/home/me/ladstack/guidance/modes/FEATURE_IMPLEMENTATION.md' },
            { at: '2026-10-23T00:00:20.000Z', type: 'feed', task: 'void-invoice', kind: 'command', command: 'lando artisan test --compact', exitCode: 0 },
        );
        const card = buildScorecard(state, events, gate, true);
        const text = renderScorecard(card);

        assert.deepEqual(card.guidanceNotOpened, [{ task: 'void-invoice', files: ['lenses/DDD.md'] }]);
        assert.match(text, /## Guidance listed but not opened\n\n- void-invoice: lenses\/DDD\.md\n/);
        assert.match(text, /- void-invoice, requirement R-1: failed by assertion, so the test shows what the task changed\n- void-invoice, requirement R-2: stopped with an error/);

        events.push({ at: '2026-10-23T00:00:30.000Z', type: 'feed', task: 'void-invoice', kind: 'command', command: 'sed -n 1,40p /home/me/ladstack/guidance/lenses/DDD.md', exitCode: 0 });

        assert.deepEqual(buildScorecard(state, events, gate, true).guidanceNotOpened, []);
    });

    it('names the kinds of check that failed in two rounds, and leaves out failures of no known kind', () => {
        const first = ['`lando gate` exited 1:\nFAIL one', 'something else went wrong'];
        const second = ['`lando gate` exited 1:\nFAIL two', 'another thing went wrong', 'there is no new commit; commit your work'];

        assert.deepEqual(repeatedFailureKinds(first, second, gate), ['gate: lando gate']);
        assert.deepEqual(repeatedFailureKinds([], second, gate), []);
    });

    it('renders findings by severity, most severe first', () => {
        const { state, events } = run();
        const text = renderScorecard(buildScorecard(state, events, gate, true));

        assert.match(text, /critical 0 \(0 fixed\), high 1 \(1 fixed\), medium 1 \(0 fixed\), low 0 \(0 fixed\)/);
        assert.match(text, /- \*\*high\*\*, routine, EXECUTION_PATH, confirmed, fixed: A refused void leaves the notice in the queue\./);
        assert.match(text, /- \*\*medium\*\*, deliberate, SECURITY, high-confidence, open: .* Needs: A signed-in clerk edits the hidden field\./);
        assert.match(text, /\| billing \/ void-invoice \| anthropic-opus-5\.5 \| done \| no \| 2 \| gate: lando gate; commit style \| 1 \| 3 \| 5m 00s \|/);
    });

    it('names the kind of each failure', () => {
        assert.equal(failureKind('`php artisan test --group=R-1` exited 2:\n', gate), 'check: php artisan test --group=R-1');
        assert.equal(failureKind('the tree has uncommitted changes (a.php); commit your work', gate), 'uncommitted work');
        assert.equal(failureKind('these changed paths are outside inScope (src/): docs/x.md; revert those', gate), 'out of scope');
        assert.equal(failureKind('result.steps: lists steps 1, 2, but the playbook has steps 1 to 9', gate), 'playbook steps');
        assert.equal(failureKind('result: missing required field "steps"', gate), 'result shape');
        assert.equal(failureKind("no test is tagged with R-3; tag the tests", gate), 'untagged requirement');
    });
});

describe('scorecard: cost, time, and the review tail', () => {
    /** A run of one build task, an audit on GPT-6.2 Astra, and a remediation on Neon. */
    function auditedRun(): { state: RunState; events: Record<string, unknown>[] } {
        const file = join(mkdtempSync(join(tmpdir(), 'ladstack-report-')), 'list.json');
        writeFileSync(file, JSON.stringify({
            id: 'pay',
            tasks: [
                { id: 'build', mode: 'BUG_FIX' },
                { id: 'audit', mode: 'CLOSING_AUDIT' },
                { id: 'remediate', mode: 'REMEDIATION' },
            ],
        }));
        const finding = (id: string, severity: 'critical' | 'high', fixed = false) => ({
            id, proofTest: fixed ? `proves ${id}` : null, lens: 'DDD' as const, severity, conditions: 'none', likelihood: 'routine' as const, confidence: 'confirmed' as const,
            title: `Defect ${id}.`, location: 'app/Pay.php:1', fixed,
        });
        const state: RunState = {
            runId: 'r2', repository: '/repo', createdAt: '2026-11-20T00:00:00.000Z', status: 'held', reason: null,
            punchLists: [{
                file, digest: 'x', id: 'pay', branch: 'bugfix/pay', base: 'develop', after: 'hold', status: 'held',
                tasks: [
                    taskRun('build', 'anthropic-opus-5.5', { turns: 2 }),
                    taskRun('audit', 'openai-gpt-6.2-astra', { startCommit: 'b', endCommit: 'b', result: result({ findings: [finding('A-1', 'critical'), finding('A-2', 'high'), finding('A-3', 'high')] }) }),
                    taskRun('remediate', 'google-gemini-4-neon', {
                        startCommit: 'b',
                        endCommit: 'c',
                        result: result({
                            findings: [finding('A-1', 'critical', true), finding('N-1', 'high', true)],
                            findingReview: [
                                { finding: 'A-1', status: 'fixed', evidence: 'Commit c.' },
                                { finding: 'A-2', status: 'disputed', evidence: 'The test passes without a fix.' },
                                { finding: 'A-3', status: 'open', evidence: 'A person decides.' },
                            ],
                        }),
                    }),
                ],
            }],
        };
        const events = [
            { at: '2026-11-20T00:00:00.000Z', type: 'turn.started', task: 'build' },
            { at: '2026-11-20T00:00:01.000Z', type: 'feed', task: 'build', kind: 'session', sessionId: 's-1' },
            { at: '2026-11-20T00:10:00.000Z', type: 'feed', task: 'build', kind: 'usage', costUsd: 10, inputTokens: 1000, outputTokens: 10, durationMs: 1 },
            { at: '2026-11-20T00:10:00.000Z', type: 'result', task: 'build' },
            { at: '2026-11-20T00:10:00.000Z', type: 'checks.started', task: 'build' },
            { at: '2026-11-20T00:30:00.000Z', type: 'checks.failed', task: 'build', failures: ['`lando gate` exited 1:\nFAIL'] },
            { at: '2026-11-20T00:30:00.000Z', type: 'turn.started', task: 'build' },
            // The machine restarts in this turn, so it ends without a result.
            { at: '2026-11-20T00:35:00.000Z', type: 'feed', task: 'build', kind: 'command', command: 'ls', exitCode: 0 },
            { at: '2026-11-20T07:35:00.000Z', type: 'resumed', note: null },
            { at: '2026-11-20T07:35:00.000Z', type: 'turn.started', task: 'build' },
            { at: '2026-11-20T07:40:00.000Z', type: 'feed', task: 'build', kind: 'usage', costUsd: 12.5, inputTokens: 300, outputTokens: 5, durationMs: 1 },
            { at: '2026-11-20T07:40:00.000Z', type: 'result', task: 'build' },
            { at: '2026-11-20T07:40:00.000Z', type: 'checks.started', task: 'build' },
            { at: '2026-11-20T08:00:00.000Z', type: 'task.done', task: 'build' },
            { at: '2026-11-20T08:00:00.000Z', type: 'turn.started', task: 'audit' },
            { at: '2026-11-20T08:30:00.000Z', type: 'feed', task: 'audit', kind: 'usage', costUsd: null, inputTokens: 2_000_000, cachedInputTokens: 1_000_000, outputTokens: 10_000, durationMs: null },
            { at: '2026-11-20T08:30:00.000Z', type: 'result', task: 'audit' },
            { at: '2026-11-20T08:30:00.000Z', type: 'run.halted', status: 'needs_input', reason: 'audit has questions' },
            { at: '2026-11-20T09:00:00.000Z', type: 'answered', task: 'audit', answer: '1' },
            { at: '2026-11-20T09:00:00.000Z', type: 'turn.started', task: 'audit' },
            { at: '2026-11-20T09:10:00.000Z', type: 'result', task: 'audit' },
            { at: '2026-11-20T09:10:00.000Z', type: 'task.done', task: 'audit' },
        ];

        return { state, events };
    }

    const prices = { 'gpt-6.2-astra': [{ from: null, input: 8, cachedInput: 0.4, output: 40 }] };

    it("takes a resumed session's cost as the change in its running total, and estimates a token-only turn at list prices", () => {
        const { state, events } = auditedRun();
        const card = buildScorecard(state, events, gate, false, undefined, { prices });

        // The second usage of session s-1 reports 12.5 in total, so that turn cost 2.5.
        assert.equal(card.tasks[0]?.costUsd, 12.5);
        // 1M uncached at $8, 1M cached at $0.40, and 10K output at $40, per million.
        assert.equal(card.tasks[1]?.estimatedUsd?.toFixed(2), '8.80');
        assert.equal(card.totals.cachedInputTokens, 1_000_000);
        assert.match(renderScorecard(card), /\$12\.50 reported by the runtimes, and about \$8\.80 estimated from tokens at list prices/);
    });

    it('counts turn and check time, and lists the halts apart', () => {
        const { state, events } = auditedRun();
        const card = buildScorecard(state, events, gate, false, undefined, { prices });

        // Turns: 10 + 5 (until the last event before the restart) + 5 minutes. Checks: 20 + 20 minutes.
        assert.deepEqual([card.tasks[0]?.turnSeconds, card.tasks[0]?.checkSeconds], [20 * 60, 40 * 60]);
        assert.deepEqual(card.halts.map((halt) => [halt.task, halt.kind, halt.seconds]), [['build', 'no process', 7 * 3600], ['audit', 'question', 30 * 60]]);
        assert.match(renderScorecard(card), /- \*\*Halts:\*\* build had no process running for 7h 00m; audit waited for your answer for 30m 00s\./);
    });

    it("shows each audit finding as the remediation settled it, and lists the remediation's commits as unreviewed", () => {
        const { state, events } = auditedRun();
        const card = buildScorecard(state, events, gate, false, undefined, {
            prices,
            commits: (start, end) => (start === 'b' && end === 'c' ? [{ sha: 'c000000000', subject: ':bug: Fix A-1' }] : []),
        });

        assert.deepEqual(card.findings.map((finding) => [finding.id, finding.status, finding.task]), [
            ['A-1', 'fixed', 'audit'], ['A-2', 'disputed', 'audit'], ['A-3', 'open', 'audit'], ['N-1', 'fixed', 'remediate'],
        ]);
        assert.deepEqual(card.unreviewedCommits, [{ task: 'remediate', sha: 'c000000000', subject: ':bug: Fix A-1' }]);

        const text = renderScorecard(card);

        assert.match(text, /critical 1 \(1 fixed\), high 3 \(1 fixed, 1 disputed\)/);
        assert.match(text, /## Commits no agent reviewed\n\nNo later task checked these fixes, so a review of the branch starts here:\n\n- `c000000` :bug: Fix A-1 \(remediate\)/);
    });

    it('shows a domain question that several tasks raised once, with each task', () => {
        const { state, events } = auditedRun();
        const question = (task: TaskRun, item: string): void => {
            task.result = result({ ...task.result, domainChecks: [{ domain: 'MONEY', kind: 'question', item, source: null, note: 'The owners decide.' }] });
        };

        question(state.punchLists[0]!.tasks[0]!, 'Who is the employer for overtime?');
        question(state.punchLists[0]!.tasks[1]!, 'Who is the employer for overtime');

        const text = renderScorecard(buildScorecard(state, events, gate, false, undefined, { prices }));

        assert.match(text, /- MONEY: Who is the employer for overtime\? The owners decide\. \(build, audit\)/);
        assert.equal(text.match(/employer for overtime/g)?.length, 1);
    });

    it('lists each requirement that an audit did not find met, each met one whose tests prove less, and each step of the story that does not hold', () => {
        const { state, events } = run();

        assert.match(renderScorecard(buildScorecard(state, events, gate, true)), /## Requirements, as the audit judged them\n\nNo audit judged a requirement or walked a story in this run\./);

        state.punchLists[0]!.tasks[1]!.result = result({
            requirementReview: [
                { requirement: 'R-1', verdict: 'met', evidence: 'app/Invoices.php:12 refuses it, and tests/InvoicesTest.php:30 fails without it.', proves: 'The test proves the refusal for an administrator, not for a clerk.', finding: null },
                { requirement: 'R-2', verdict: 'broken', evidence: 'The request stays saved.', proves: 'No test', finding: 'A-1' },
                { requirement: 'R-3', verdict: 'unproven', evidence: 'Nothing runs the nightly job.', proves: 'No test', finding: null },
                { requirement: 'R-4', verdict: 'met', evidence: 'app/Invoices.php:40 and tests/InvoicesTest.php:55.', proves: 'The test covers each role.', finding: null },
            ],
            walk: [
                { step: 'A clerk asks for a void.', verdict: 'holds', evidence: 'app/Invoices.php:12 stores it.', finding: null },
                { step: 'An administrator refuses it.', verdict: 'breaks', evidence: 'app/Invoices.php:40 leaves the request saved.', finding: 'A-1' },
            ],
        });

        const card = buildScorecard(state, events, gate, true);
        const text = renderScorecard(card);

        assert.deepEqual(card.requirementVerdicts?.map((entry) => [entry.requirement, entry.verdict, entry.task]), [['R-1', 'met', 'review'], ['R-2', 'broken', 'review'], ['R-3', 'unproven', 'review'], ['R-4', 'met', 'review']]);
        assert.match(text, /Of 4 requirements: 2 met, 1 broken, 1 unproven\.\n- \*\*R-2\*\*, broken \(A-1\): The request stays saved\. Its tests: No test\n- \*\*R-3\*\*, unproven: Nothing runs the nightly job\. Its tests: No test\n/);
        assert.match(text, /Met, with tests that prove less than the requirement says:\n\n- \*\*R-1\*\*: The test proves the refusal for an administrator, not for a clerk\.\n/);
        assert.doesNotMatch(text, /\*\*R-4\*\*/, 'a requirement that is met and proved is only in the count');
        assert.match(text, /The main story has 2 steps, and 1 holds\.\n- breaks \(A-1\): An administrator refuses it\. app\/Invoices\.php:40 leaves the request saved\./);
    });

    it('keeps repeated dotted occurrences independent [pl-0:R-6]', () => {
        const dir = mkdtempSync(join(tmpdir(), 'ladstack-r6-occ-'));
        const listText = JSON.stringify({
            id: 'pay.v2',
            tasks: [
                { id: 'audit', mode: 'CLOSING_AUDIT', allowed: 'read-only' },
                { id: 'remediate', mode: 'REMEDIATION', allowed: 'code' },
            ],
        });
        const listDigest = createHash('sha256').update(listText).digest('hex');
        const listFile = join(dir, 'pay.v2.json');

        writeFileSync(listFile, listText);
        savePunchListCopy(dir, 'pay.v2', listText, 0);
        savePunchListCopy(dir, 'pay.v2', listText, 1);

        // AU-21: `1.pay.v2/audit` at occurrence 0 and `pay.v2/audit` at occurrence 1 MUST NEVER collide on disk!
        const notesColl0 = notesFile(dir, '1.pay.v2', 'audit', 0);
        const notesColl1 = notesFile(dir, 'pay.v2', 'audit', 1);
        const copyColl0 = punchListCopy(dir, '1.pay.v2', 0);
        const copyColl1 = punchListCopy(dir, 'pay.v2', 1);

        assert.notEqual(notesColl0, notesColl1, '1.pay.v2/audit at occ 0 and pay.v2/audit at occ 1 must never collide on notes path (AU-21)');
        assert.notEqual(copyColl0, copyColl1, '1.pay.v2 at occ 0 and pay.v2 at occ 1 must never collide on punch-list copy path (AU-21)');

        // Notes files for dotted punch list ID `pay.v2` stay distinct across occurrence 0 and occurrence 1.
        const notes0 = notesFile(dir, 'pay.v2', 'audit', 0);
        const notes1 = notesFile(dir, 'pay.v2', 'audit', 1);

        assert.notEqual(notes0, notes1);
        addNote(notes0, { agent: 'main', type: 'candidate', text: 'Occ 0 note', file: null, line: null });
        addNote(notes1, { agent: 'main', type: 'candidate', text: 'Occ 1 note', file: null, line: null });
        assert.equal(readNotes(notes0).length, 1);
        assert.equal(readNotes(notes1).length, 1);
        assert.equal(readNotes(notes0)[0]?.text, 'Occ 0 note');
        assert.equal(readNotes(notes1)[0]?.text, 'Occ 1 note');

        // AU-48: Editing the original punch-list file on disk after the run MUST NOT change historical report facts
        // when the digest-matched occurrence copy exists in storeDirectory!
        writeFileSync(listFile, JSON.stringify({ id: 'pay.v2', tasks: [{ id: 'audit', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code' }] }));

        const reusedFinding = (title: string) => ({
            id: 'F-1', proofTest: null, lens: 'SECURITY' as const, severity: 'high' as const, conditions: 'none', likelihood: 'routine' as const,
            confidence: 'confirmed' as const, title, location: 'pay.ts:1', fixed: false,
        });
        const state: RunState = {
            runId: 'run-dotted', repository: '/repo', createdAt: '2026-11-26T00:00:00.000Z', status: 'done', reason: null, riskBar: defaultRiskBar,
            punchLists: [
                {
                    file: listFile, digest: listDigest, id: 'pay.v2', occurrence: 0, branch: 'bugfix/pay.v2', base: 'develop', after: 'merge', status: 'merged',
                    publication: {
                        id: 'pub-1', run: 'run-dotted', occurrence: 0, revision: 1, baseRef: 'refs/heads/develop', topicRef: 'refs/heads/bugfix/pay.v2',
                        B: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', H: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', C: 'cccccccccccccccccccccccccccccccccccccccc',
                        phase: 'published', by: 'runner', after: 'merge', deleteTopic: false, skip: [], controls: {} as never, gate: null, group: null, authorization: null,
                        checkout: {} as never,
                        reason: null,
                    },
                    tasks: [
                        taskRun('audit', 'anthropic-opus-5.5', {
                            attempt: 1, turns: 1, rounds: 0,
                            proofs: [{ subject: 'finding', id: 'F-1', onStartCommit: 'failed' }],
                            origins: [{ occurrence: 0, attempt: 1, finding: 'F-1', location: 'pay.ts:1', commit: null, introducedBy: 'audit', inFixOf: [], missedBy: [] }],
                            result: result({
                                findings: [reusedFinding('First occurrence defect')],
                                notes: ['Follow-up occ 0'],
                                decisions: [{ decision: 'D0', options: ['A'], chose: 'A', why: 'w', finding: 'F-1' }],
                                domainChecks: [{ domain: 'MONEY', kind: 'applied', item: 'Cents', source: null, note: 'ok' }],
                                requirementReview: [{ requirement: 'R-1', verdict: 'met', evidence: 'e', proves: 'p', finding: null }],
                                walk: [{ step: 'S1', verdict: 'holds', evidence: 'e', finding: null }],
                            }),
                        }),
                        taskRun('remediate', 'google-gemini-4-neon', { attempt: 0, turns: 0, rounds: 0, skipped: 'skipped because nothing to fix', result: null }),
                    ],
                },
                {
                    file: listFile, digest: listDigest, id: 'pay.v2', occurrence: 1, branch: 'bugfix/pay.v2-occ-1', base: 'develop', after: 'merge', status: 'merged',
                    externalIntegration: { commit: 'dddddddddddddddddddddddddddddddddddddddd', detectedAt: '2026-11-26T00:05:00.000Z' },
                    tasks: [
                        taskRun('audit', 'anthropic-opus-5.5', {
                            attempt: 2, turns: 1, rounds: 0,
                            proofs: [{ subject: 'finding', id: 'F-1', onStartCommit: 'failed' }],
                            origins: [{ occurrence: 1, attempt: 2, finding: 'F-1', location: 'pay.ts:1', commit: null, introducedBy: 'audit', inFixOf: [], missedBy: [] }],
                            result: result({
                                findings: [reusedFinding('Second occurrence defect')],
                                notes: ['Follow-up occ 1'],
                                decisions: [{ decision: 'D1', options: ['B'], chose: 'B', why: 'w', finding: 'F-1' }],
                                domainChecks: [{ domain: 'TIME', kind: 'applied', item: 'UTC', source: null, note: 'ok' }],
                                requirementReview: [{ requirement: 'R-1', verdict: 'met', evidence: 'e2', proves: 'p2', finding: null }],
                                walk: [{ step: 'S1', verdict: 'holds', evidence: 'e2', finding: null }],
                            }),
                        }),
                    ],
                },
            ],
        };
        const events: Record<string, unknown>[] = [
            // AU-39: Genuine overlapping spans through buildScorecard!
            // Occurrence 0 audit runs 00:00:00..00:00:10 (10s), Occurrence 1 audit overlaps 00:00:05..00:00:15 (10s).
            // Per-task durations MUST be 10s and 10s, while run-wide union elapsed duration MUST be 15s (never 0s or 20s)!
            { at: '2026-11-26T00:00:00.000Z', type: 'turn.started', occurrence: 0, punchList: 'pay.v2', task: 'audit' },
            { at: '2026-11-26T00:00:01.000Z', type: 'feed', occurrence: 0, punchList: 'pay.v2', task: 'audit', kind: 'session', sessionId: 's-occ0' },
            { at: '2026-11-26T00:00:05.000Z', type: 'turn.started', occurrence: 1, punchList: 'pay.v2', task: 'audit' },
            { at: '2026-11-26T00:00:06.000Z', type: 'feed', occurrence: 1, punchList: 'pay.v2', task: 'audit', kind: 'session', sessionId: 's-occ1' },
            { at: '2026-11-26T00:00:10.000Z', type: 'feed', occurrence: 0, punchList: 'pay.v2', task: 'audit', kind: 'usage', costUsd: 2, inputTokens: 100, outputTokens: 10, durationMs: 10000, sessionId: 's-occ0' },
            { at: '2026-11-26T00:00:10.000Z', type: 'result', occurrence: 0, punchList: 'pay.v2', task: 'audit' },
            { at: '2026-11-26T00:00:10.000Z', type: 'task.done', occurrence: 0, punchList: 'pay.v2', task: 'audit' },
            // Skipped third task (occurrence 0 remediate).
            { at: '2026-11-26T00:00:11.000Z', type: 'task.skipped', occurrence: 0, punchList: 'pay.v2', task: 'remediate', reason: 'skipped because nothing to fix' },
            { at: '2026-11-26T00:00:15.000Z', type: 'feed', occurrence: 1, punchList: 'pay.v2', task: 'audit', kind: 'usage', costUsd: 3, inputTokens: 200, outputTokens: 20, durationMs: 10000, sessionId: 's-occ1' },
            { at: '2026-11-26T00:00:15.000Z', type: 'result', occurrence: 1, punchList: 'pay.v2', task: 'audit' },
            { at: '2026-11-26T00:00:15.000Z', type: 'task.done', occurrence: 1, punchList: 'pay.v2', task: 'audit' },
            // Ambiguous legacy event lacking occurrence matching repeated `audit` task -> must stay unattributed & visible!
            { at: '2026-11-26T00:00:20.000Z', type: 'feed', task: 'audit', kind: 'usage', costUsd: 99, inputTokens: 9999, outputTokens: 999, durationMs: 1000 },
        ];

        const card = buildScorecard(state, events, gate, false, undefined, { storeDirectory: dir });
        const rendered = renderScorecard(card);

        // AU-48: Digest-matched copy preserved CLOSING_AUDIT mode despite edit to run.file!
        assert.equal(card.tasks[0]?.mode, 'CLOSING_AUDIT', 'scorecard must read digest-matched occurrence copy instead of edited run.file (AU-48)');
        assert.equal(card.punchLists[0]?.integration, 'lad-receipt');
        assert.equal(card.punchLists[1]?.integration, 'external');
        assert.match(rendered, /LAD-verified receipt cccccccc/);
        assert.match(rendered, /external integration \(dddddddd\)/);

        // Distinct charges 2 + 3 = 5 (never 10, never 1, and ambiguous legacy 99 not double-attributed!).
        assert.equal(card.tasks.length, 3);
        assert.equal(card.tasks[0]?.occurrence, 0);
        assert.equal(card.tasks[0]?.costUsd, 2);
        assert.equal(card.tasks[0]?.firstPass, true);
        // Skipped task MUST have firstPass: false!
        assert.equal(card.tasks[1]?.task, 'remediate');
        assert.equal(card.tasks[1]?.firstPass, false);
        assert.equal(card.tasks[2]?.occurrence, 1);
        assert.equal(card.tasks[2]?.costUsd, 3);
        assert.equal(card.tasks[2]?.firstPass, true);
        assert.equal(card.totals.costUsd, 5);
        assert.equal(card.totals.firstPass, 2);

        // AU-39: Overlapping tasks through buildScorecard: A = 10s, B = 10s, run-wide union = 15s!
        assert.equal(card.tasks[0]?.seconds, 10, 'task A overlapping span must keep full 10s');
        assert.equal(card.tasks[2]?.seconds, 10, 'task B overlapping span must keep full 10s');
        assert.equal(card.totals.seconds, 15, 'run-wide union of [0..10] and [5..15] must be 15s');
        assert.equal(card.totals.turnSeconds, 15);

        // AU-38: Repeated finding ID F-1 across both occurrences stays distinct in BOTH scorecard data AND rendered output,
        // and full (occurrence, task, attempt) origin flows through followUps, decisions, domainChecks, proofs, origins, verdicts, and walk!
        assert.equal(card.findings.length, 2);
        assert.deepEqual(card.findings.map((f) => [f.occurrence, f.attempt]), [[0, 1], [1, 2]]);
        assert.deepEqual(card.followUps.map((f) => [f.occurrence, f.attempt, f.task]), [[0, 1, 'audit'], [1, 2, 'audit']]);
        assert.deepEqual(card.decisions.map((d) => [d.occurrence, d.attempt, d.task]), [[0, 1, 'audit'], [1, 2, 'audit']]);
        assert.deepEqual(card.domainChecks.map((d) => [d.occurrence, d.attempt, d.task]), [[0, 1, 'audit'], [1, 2, 'audit']]);
        assert.deepEqual(card.proofs.map((p) => [p.occurrence, p.attempt, p.task]), [[0, 1, 'audit'], [1, 2, 'audit']]);
        assert.deepEqual(card.origins.map((o) => [o.occurrence, o.attempt, o.reportedBy]), [[0, 1, 'audit'], [1, 2, 'audit']]);
        assert.deepEqual(card.requirementVerdicts?.map((r) => [r.occurrence, r.attempt, r.task]), [[0, 1, 'audit'], [1, 2, 'audit']]);
        assert.deepEqual(card.walk?.map((w) => [w.occurrence, w.attempt, w.task]), [[0, 1, 'audit'], [1, 2, 'audit']]);
        assert.match(rendered, /#0 audit.*F-1/);
        assert.match(rendered, /#1 audit.*F-1/);
        assert.equal(card.ambiguousEvents, 1);
        assert.equal(card.policySource, 'pinned');
        assert.match(rendered, /Unattributed legacy events:\*\* 1/);

        // Distinct occurrence ledger keys and ambiguous short display handle protection!
        const key0 = 'run-dotted/pay.v2/audit/F-1';
        const key1 = 'run-dotted/1/pay.v2/audit/F-1';
        const collidingA = { handle: 'deadbeef', key: key0, runId: 'run-dotted', occurrence: 0, ambiguousHandle: true, punchList: 'pay.v2', task: 'audit', id: 'F-1', source: 'note', agent: 'main', type: 'candidate', text: 'First', file: null, line: null, at: '2026-11-26T00:00:00Z', closing: null, status: 'offered', history: [] } as LedgerNote;
        const collidingB = { ...collidingA, key: key1, occurrence: 1, text: 'Second' };
        const lookupShort = notesByHandle([collidingA, collidingB], ['deadbeef']);

        assert.deepEqual(lookupShort.found, []);
        assert.deepEqual(lookupShort.ambiguous, ['deadbeef']);
        assert.match(ledgerLine(collidingA), /deadbeef \[ambiguous: run-dotted\/pay\.v2\/audit\/F-1\]/);

        // Full canonical key resolves unambiguously even when short handle collides!
        const lookupFull = notesByHandle([collidingA, collidingB], [key1]);

        assert.equal(lookupFull.found.length, 1);
        assert.equal(lookupFull.found[0]?.key, key1);

        // AU-36 & AU-49: Verify watch.html uses taskKey(task) for Notes/Checks/subagent clicks and canonical note.key in ledger UI.
        const watchHtml = readFileSync(new URL('../web/watch.html', import.meta.url), 'utf8');

        assert.match(watchHtml, /function checkRounds\(task\) \{\s*const mine = eventsOf\(taskKey\(task\)\);/);
        assert.match(watchHtml, /function notesPanel\(task\) \{\s*const notes = notesOf\(taskKey\(task\)\);/);
        assert.match(watchHtml, /name === 'Notes' \? notesOf\(taskKey\(task\)\)/);
        assert.match(watchHtml, /chooseAgent\(eventOwnerKey\(event, selected\), row\.opens\)/);
        assert.match(watchHtml, /ledgerChosen\.has\(note\.key\)/);
        assert.match(watchHtml, /const handles = chosen\.map\(\(note\) => note\.key\);/);
    });

    it('records no-change completion, LAD receipt installation, and later external advancement distinctly (AU-48)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'ladstack-au48-'));
        const listFile = join(dir, 'list.json');
        const listText = JSON.stringify({ id: 'prov', tasks: [{ id: 't1', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code' }] });

        writeFileSync(listFile, listText);

        const state: RunState = {
            runId: 'run-au48',
            repository: '/repo',
            createdAt: '2026-11-26T00:00:00.000Z',
            status: 'done',
            reason: null,
            riskBar: defaultRiskBar,
            punchLists: [
                {
                    file: listFile, digest: 'd0', id: 'no-chg', occurrence: 0, branch: 'chore/no-chg', base: 'develop', after: 'merge', status: 'merged',
                    noChangeCompleted: true,
                    tasks: [taskRun('t1', 'anthropic-opus-5.5')],
                },
                {
                    file: listFile, digest: 'd1', id: 'receipt-only', occurrence: 1, branch: 'chore/r1', base: 'develop', after: 'merge', status: 'merged',
                    publication: {
                        id: 'pub-r1', run: 'run-au48', occurrence: 1, revision: 1, baseRef: 'refs/heads/develop', topicRef: 'refs/heads/chore/r1',
                        B: '1111111111111111111111111111111111111111', H: '2222222222222222222222222222222222222222', C: '3333333333333333333333333333333333333333',
                        phase: 'published', by: 'runner', after: 'merge', deleteTopic: false, skip: [], controls: {} as never, gate: null, group: null, authorization: null,
                        checkout: null, reason: null,
                    },
                    tasks: [taskRun('t1', 'anthropic-opus-5.5')],
                },
                {
                    file: listFile, digest: 'd2', id: 'receipt-then-adv', occurrence: 2, branch: 'chore/r2', base: 'develop', after: 'merge', status: 'merged',
                    publication: {
                        id: 'pub-r2', run: 'run-au48', occurrence: 2, revision: 1, baseRef: 'refs/heads/develop', topicRef: 'refs/heads/chore/r2',
                        B: '4444444444444444444444444444444444444444', H: '5555555555555555555555555555555555555555', C: '6666666666666666666666666666666666666666',
                        phase: 'published', by: 'runner', after: 'merge', deleteTopic: false, skip: [], controls: {} as never, gate: null, group: null, authorization: null,
                        checkout: null, reason: null,
                    },
                    externalIntegration: { commit: '7777777777777777777777777777777777777777', detectedAt: '2026-11-26T00:05:00.000Z' },
                    tasks: [taskRun('t1', 'anthropic-opus-5.5')],
                },
                {
                    file: listFile, digest: 'd3', id: 'ext-only', occurrence: 3, branch: 'chore/ext', base: 'develop', after: 'merge', status: 'merged',
                    externalIntegration: { commit: '8888888888888888888888888888888888888888', detectedAt: '2026-11-26T00:10:00.000Z' },
                    tasks: [taskRun('t1', 'anthropic-opus-5.5')],
                },
            ],
        };

        const card = buildScorecard(state, [], gate, false);
        const text = renderScorecard(card);

        assert.equal(card.punchLists[0]?.integration, 'no-change', 'genuine no-change completion must NOT be reported as external (AU-48)');
        assert.equal(card.punchLists[0]?.receiptCommit, null);
        assert.equal(card.punchLists[1]?.integration, 'lad-receipt');
        assert.equal(card.punchLists[1]?.receiptCommit, '3333333333333333333333333333333333333333');
        assert.equal(card.punchLists[2]?.integration, 'lad-receipt+external', 'receipt install followed by external advancement must preserve BOTH halves (AU-48)');
        assert.equal(card.punchLists[2]?.receiptCommit, '6666666666666666666666666666666666666666');
        assert.equal(card.punchLists[2]?.externalCommit, '7777777777777777777777777777777777777777');
        assert.equal(card.punchLists[3]?.integration, 'external');
        assert.equal(card.punchLists[3]?.externalCommit, '8888888888888888888888888888888888888888');
        assert.match(text, /no-chg \(#0\): no-change completion/);
        assert.match(text, /receipt-only \(#1\): LAD-verified receipt 33333333/);
        assert.match(text, /receipt-then-adv \(#2\): LAD-verified receipt 66666666, externally advanced to 77777777/);
        assert.match(text, /ext-only \(#3\): external integration \(88888888\)/);
    });
});
