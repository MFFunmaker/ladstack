import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findingReviewProblems } from '../src/checks.ts';
import { domainQuestionsSection, repairMessage } from '../src/prompt.ts';
import { taskResultProblems } from '../src/result.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import type { PunchListRun, TaskRun } from '../src/state.ts';

function taskRun(id: string, items: string[]): TaskRun {
    return {
        id, profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's', startCommit: 'a', endCommit: 'b', rounds: 0, turns: 1,
        result: { domainChecks: items.map((item) => ({ domain: 'MONEY', kind: 'question', item, source: null, note: 'The owners decide.' })) } as unknown as TaskResult,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
    };
}

describe('domain questions in the prompt', () => {
    // Without the list, one question was raised by six tasks of one run.
    it("lists each question the run's earlier tasks raised once, and where the owners answer them", () => {
        const run = { tasks: [taskRun('pay', ['Who is the employer for overtime?']), taskRun('hours', ['Who is the employer for overtime', 'May time be rounded?']), taskRun('review', [])] } as unknown as PunchListRun;
        const text = domainQuestionsSection(run, { id: 'review' }, 'docs/owner-answers.md').join('\n');

        assert.match(text, /The owners answer domain questions in `docs\/owner-answers\.md`/);
        assert.match(text, /- MONEY: Who is the employer for overtime\? \(pay\)\n- MONEY: May time be rounded\? \(hours\)/);
        assert.equal(text.match(/employer for overtime/g)?.length, 1);
        assert.deepEqual(domainQuestionsSection(run, { id: 'pay' }, null), [], 'the first task has no earlier questions, and the repository keeps no answers');
    });
});

describe('the repair message', () => {
    // In the on-call task's second repair round, the agent returned without seeing its fix pass, and the gate took 21 minutes to say so.
    it('tells the agent to run again what failed before it returns', () => {
        assert.match(repairMessage(['`lando test` exited 1'], 1), /Before you return, run again what failed and see it pass/);
    });
});

describe('a question and a remediation in the result', () => {
    it('refuses a recommended index that names no option', () => {
        const result = { status: 'needs_input', questions: [{ question: 'Keep or drop?', options: ['keep', 'drop'], recommendation: 'Keep.', recommended: 2 }] };

        assert.deepEqual(taskResultProblems({ ...baseResult(), ...result }), ['result.questions[0].recommended: must be the index of one of its options, from 0, or null']);
        assert.deepEqual(taskResultProblems({ ...baseResult(), ...result, questions: [{ ...result.questions[0], recommended: 1 }] }), []);
    });

    it("needs one status for each of the audit's findings, and a fixed one listed in findings", () => {
        const fixed = { id: 'A-1', fixed: true } as ReviewFinding;

        assert.deepEqual(findingReviewProblems(['A-1', 'A-2'], [{ finding: 'A-1', status: 'fixed', evidence: 'c1' }, { finding: 'A-2', status: 'disputed', evidence: 'test' }], [fixed]), []);
        assert.deepEqual(findingReviewProblems(['A-1', 'A-2'], [{ finding: 'A-1', status: 'fixed', evidence: 'c1' }, { finding: 'A-9', status: 'open', evidence: '' }], []), [
            'these findings of the audit have no status in findingReview: A-2; give each one fixed, disputed, or open, with the evidence',
            'findingReview names A-9, which the audit did not list; use the IDs under "The audit\'s findings", and list a new defect in findings only',
            "findingReview marks A-1 fixed, but findings doesn't list it with fixed true; list each fixed finding there, with the same id and its proofTest",
        ]);
        assert.deepEqual(findingReviewProblems(['A-1'], [{ finding: 'A-1', status: 'open', evidence: 'later' }], [fixed]), [
            "findings marks A-1 fixed, but findingReview doesn't; give it the status fixed there",
        ]);
    });
});

function baseResult(): TaskResult {
    return {
        status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [], dependenciesAdded: [], commitMessage: null, commits: [],
        decisions: [], domainChecks: [], noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [], story: [], requirementReview: [], walk: [{ step: 'The operator does the work.', verdict: 'holds', evidence: 'app/Work.php:1 does it.', finding: null }], handoff: null,
    };
}
