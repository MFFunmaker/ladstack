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
    const clubs = fixture('reading-clubs.json');
    const rendered = renderPunchList(clubs);

    it('opens with the title, branch, and goal', () => {
        assert.ok(rendered.startsWith('# Reading clubs\n\nBranch `feature/reading-clubs` · after: merge\n\n**Goal:** A reader can enter a club'));
    });

    it('lists authority in precedence order', () => {
        assert.match(rendered, /1\. `docs\/specs\/reading-clubs\.md` \(draft v2, [^)]+\): reading club behavior\.\n2\. `docs\/specs\/membership-checkout\.md`/);
    });

    it('renders every task with its mode, scope, and steps', () => {
        clubs.tasks.forEach((task, index) => {
            assert.ok(rendered.includes(`## Task ${index + 1}: ${task.title} (\`${task.id}\`)`), task.id);
            assert.ok(rendered.includes(`mode ${task.mode} · allowed: ${task.allowed}`), task.id);

            for (const step of task.steps) {
                const text = typeof step === 'string' ? step : step.text;
                assert.ok(rendered.includes(`- ${text}`), `${task.id}: ${text.slice(0, 40)}`);
            }
        });
    });

    it('shows a frozen default and that the question blocks nothing', () => {
        assert.match(rendered, /- \*\*OD-2:\*\* .+ Frozen default: Nothing beyond the club contact card ships.+ Blocks nothing\./);
    });

    it('maps each requirement to the tasks that cover it', () => {
        assert.ok(rendered.includes('| §8 | covered | roster-linking, discussion-rounds | Notifications and side effects. |'));
        assert.ok(rendered.includes('| §2 | rejected |  | Retired concepts. Spec non-goals.'));
    });

    it('includes the why paragraph when a punch list has one', () => {
        assert.match(renderPunchList(fixture('verification-sample.json')), /\*\*Why:\*\* The seasonal pass spec is an inheritance spec\./);
    });

    describe('an audit remediation punch list', () => {
        const audit = renderPunchList(fixture('audit-remediation-sample.json'));

        it('adds a severity column to the requirements', () => {
            assert.ok(audit.includes('| ID | Severity | Status | Covered by | Summary |'));
            assert.ok(audit.includes('| F-5 | medium | covered | dataset-lifecycle | Superseded and abandoned datasets retain PII indefinitely. |'));
            assert.match(audit, /\| F-11 \| {2}\| rejected \| {2}\| Hypothesis: inline duplicate-ID correction/);
        });

        it('renders decisions with their basis, date, nested details, and rationale', () => {
            assert.ok(audit.includes('- **D3 Snapshot retention policy** (default adopted 2026-08-04): Apply the default retention policy'));
            assert.ok(audit.includes('  - Retention:\n    - superseded published datasets are retired after a 24-hour reader-safe grace period;'));
            assert.ok(audit.includes('  - Rationale: snapshot_audit_changes remains an immutable change log'));
        });

        it('nests sub-items under their step', () => {
            assert.ok(audit.includes('- Add unit and PostgreSQL feature tests for:\n  - consumed replay;\n  - grace-token replay after the grant is later removed;'));
        });

        it('renders a completion definition with several items as a list', () => {
            assert.ok(audit.includes('## Done when\n\n- Every High finding is fixed and proven.\n- Every Medium finding is fixed'));
        });
    });

    it('renders blindspots', () => {
        assert.match(renderPunchList(fixture('component-library-sample.json')), /## Blindspots\n\n- No privacy, billing, moderation/);
    });

    it('says what done means when a punch list leaves it out, and omits an inherited task goal', () => {
        const rendered = renderPunchList(fixture('landing-page-sample.json'));

        assert.ok(rendered.includes("## Done when\n\n- Every task's outcomes hold."));
        assert.ok(rendered.includes('## Task 1: Rebuild / (`rebuild-home`)\n\nmode FEATURE_IMPLEMENTATION · allowed: code · lenses: INTERFACE_USABILITY\n\n**Steps:**'));
    });
});
