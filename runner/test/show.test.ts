import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { validatePunchListText } from '../src/punch-list.ts';
import type { PunchList } from '../src/punch-list.ts';
import { renderPunchList } from '../src/show.ts';

function fixture(name: string): PunchList {
    const report = validatePunchListText(readFileSync(new URL(`../../fixtures/punchlists/examples/${name}`, import.meta.url), 'utf8'));
    assert.ok(report.punchList, `${name} must be valid`);

    return report.punchList;
}

describe('show', () => {
    const reminders = fixture('invoice-reminders.json');
    const rendered = renderPunchList(reminders);

    it('opens with the title, branch, and goal', () => {
        assert.ok(rendered.startsWith('# Invoice reminders\n\nBranch `feature/invoice-reminders` · after: merge\n\n**Goal:** A billing clerk can schedule reminders'));
    });

    it('lists authority in precedence order', () => {
        assert.match(rendered, /1\. `docs\/specs\/invoice-reminders\.md` \(revision 3, [^)]+\): reminder behavior\.\n2\. `docs\/specs\/billing-notifications\.md`/);
    });

    it('renders every task with its mode, scope, and steps', () => {
        reminders.tasks.forEach((task, index) => {
            assert.ok(rendered.includes(`## Task ${index + 1}: ${task.title} (\`${task.id}\`)`), task.id);
            assert.ok(rendered.includes(`mode ${task.mode} · allowed: ${task.allowed}`), task.id);

            for (const step of task.steps) {
                const text = typeof step === 'string' ? step : step.text;
                assert.ok(rendered.includes(`- ${text}`), `${task.id}: ${text.slice(0, 40)}`);
            }
        });
    });

    it('shows a frozen default and that the question blocks nothing', () => {
        assert.match(rendered, /- \*\*Q-1:\*\* .+ Frozen default: A reminder goes to the billing contact.+ Blocks nothing\./);
    });

    it('maps each requirement to the tasks that cover it', () => {
        assert.ok(rendered.includes('| REM-1 | covered | schedule-reminders, send-reminders | The customer gets each reminder once. |'));
        assert.ok(rendered.includes('| REM-4 | rejected |  | Reminders by text message. The specification lists this as a non-goal.'));
    });

    it('includes the why paragraph when a punch list has one', () => {
        assert.match(renderPunchList(fixture('verification-sample.json')), /\*\*Why:\*\* A credit note uses the invoice rules again\./);
    });

    describe('an audit remediation punch list', () => {
        const audit = renderPunchList(fixture('audit-remediation-sample.json'));

        it('adds a severity column to the requirements', () => {
            assert.ok(audit.includes('| ID | Severity | Status | Covered by | Summary |'));
            assert.ok(audit.includes('| A-2 | medium | covered | cancel-queued-notices | A voided invoice keeps its customer notice in the queue. |'));
            assert.match(audit, /\| A-7 \| {2}\| rejected \| {2}\| Hypothesis: two clerks can void one invoice/);
        });

        it('renders decisions with their basis, date, nested details, and rationale', () => {
            assert.ok(audit.includes('- **D-1 Notices of a voided invoice** (default adopted 2026-02-10): Cancel each queued notice'));
            assert.ok(audit.includes('  - Scope:\n    - a notice that was sent stays in the record;'));
            assert.ok(audit.includes('  - Rationale: The outbox table is the record'));
        });

        it('nests sub-items under their step', () => {
            assert.ok(audit.includes('- Add unit and feature tests for:\n  - a void with one queued notice;\n  - a void while the sender holds the notice;'));
        });

        it('renders a completion definition with several items as a list', () => {
            assert.ok(audit.includes('## Done when\n\n- Each High finding has a fix and a proof.\n- Each Medium finding has a fix'));
        });
    });

    it('renders blindspots', () => {
        assert.match(renderPunchList(fixture('status-badge-sample.json')), /## Blindspots\n\n- The badge reads no data/);
    });

    it('says what done means when a punch list leaves it out, and omits an inherited task goal', () => {
        const rendered = renderPunchList(fixture('invoice-list-sample.json'));

        assert.ok(rendered.includes("## Done when\n\n- Every task's outcomes hold."));
        assert.ok(rendered.includes('## Task 1: Build the invoice list (`build-invoice-list`)\n\nmode FEATURE_IMPLEMENTATION · allowed: code · lenses: INTERFACE_USABILITY\n\n**Steps:**'));
    });
});
