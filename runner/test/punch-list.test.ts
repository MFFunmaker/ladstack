import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { domainWords, mentionedDomains } from '../src/guidance.ts';
import { branchName, closingReviewId, effectiveAfter, isRunnable, reviewSteps, sameVendorReview, tailIds, taskGoal, validatePunchListText } from '../src/punch-list.ts';
import type { PunchList, ValidationReport } from '../src/punch-list.ts';

const fixtureDirectory = new URL('../../fixtures/punchlists/examples/', import.meta.url);
const runnablePunchLists = [
    new URL('../../fixtures/runner/', import.meta.url),
    new URL('../../templates/', import.meta.url),
];

function minimalPunchList(): PunchList {
    return {
        schemaVersion: 1,
        id: 'blog-posting',
        kind: 'feature',
        title: 'Blog posting',
        goal: 'Authors can publish posts.',
        authority: [{ path: 'docs/specs/blog.md', governs: 'blog behavior' }],
        tasks: [
            {
                id: 'post-aggregate',
                title: 'Post aggregate',
                mode: 'FEATURE_IMPLEMENTATION',
                goal: 'Posts can be stored and read back.',
                allowed: 'code',
                steps: ['Add the Post aggregate and its repository.'],
                outcomes: ['A post round-trips through its repository.'],
                checks: ['php artisan test --compact'],
            },
            {
                id: 'review',
                title: 'Review the branch',
                mode: 'REVIEW_AND_FIX',
                profile: 'openai-gpt-6-astra',
                goal: 'A second vendor has reviewed the branch and fixed what it confirmed.',
                allowed: 'code',
                steps: ['Review the branch and fix confirmed findings.'],
                outcomes: ['Every confirmed finding is fixed or noted.'],
                checks: ['php artisan test --compact'],
            },
        ],
        done: ['Authors can publish posts.'],
    };
}

function validate(document: unknown, repositoryRoot?: string): ValidationReport {
    return validatePunchListText(JSON.stringify(document), repositoryRoot === undefined ? {} : { repositoryRoot });
}

function errorsOf(report: ValidationReport): string[] {
    return report.findings.filter((finding) => finding.severity === 'error').map((finding) => `${finding.where}: ${finding.message}`);
}

describe('fixtures', () => {
    for (const directory of [fixtureDirectory, ...runnablePunchLists]) {
        for (const file of readdirSync(directory).filter((name) => name.endsWith('.json'))) {
            it(`${file} is valid and ready to run`, () => {
                const report = validatePunchListText(readFileSync(new URL(file, directory), 'utf8'));

                // These punch lists were written before tasks named domains, so the domain warnings are expected.
                assert.deepEqual(report.findings.filter((finding) => !finding.where.endsWith('.domains')), []);
                assert.equal(isRunnable(report), true);
            });
        }
    }
});

describe('domains', () => {
    const warnings = (report: ValidationReport): string[] => report.findings.filter((finding) => finding.where.endsWith('.domains')).map((finding) => `${finding.where}: ${finding.message}`);

    it('reads the trigger words of each domain from its file', () => {
        const words = domainWords();

        assert.deepEqual(Object.keys(words).sort(), ['ACCESS', 'MONEY', 'PERSONAL_DATA', 'TIME']);
        assert.ok(words['TIME']?.includes('time zone'));
        assert.ok(words['MONEY']?.includes('payroll'));
    });

    it('finds a domain by a whole word, in any case, and a phrase across a line break', () => {
        const words = { TIME: ['time zone', 'DST'], MONEY: ['pay'] };

        assert.deepEqual(mentionedDomains('Store each shift in the area’s Time\nZone.', words), [{ domain: 'TIME', word: 'time zone' }]);
        assert.deepEqual(mentionedDomains('Pay the overtime.', words), [{ domain: 'MONEY', word: 'pay' }]);
        assert.deepEqual(mentionedDomains('Read the payload and the DSTORE flag.', words), []);
    });

    it('warns when a task without domains mentions a domain word', () => {
        const document = minimalPunchList();
        document.tasks[0]!.steps = ['Count overtime after 40 hours in the workweek, and show it on the payroll export.'];

        assert.deepEqual(warnings(validate(document)), [
            'tasks[0] (post-aggregate).domains: the task mentions "payroll", so the MONEY domain may apply; list the domains that apply in domains, or [] when the task computes and stores no money or paid time',
            'tasks[0] (post-aggregate).domains: the task mentions "export", so the PERSONAL_DATA domain may apply; list the domains that apply in domains, or [] when the task collects, stores, shows, sends, and deletes no data about a person',
            'tasks[0] (post-aggregate).domains: the task mentions "workweek", so the TIME domain may apply; list the domains that apply in domains, or [] when the task computes and stores no time',
        ]);
        assert.equal(isRunnable(validate(document)), true, 'a warning never stops a run');
    });

    it('trusts a task that names its domains, even none', () => {
        const document = minimalPunchList();
        document.tasks[0]!.steps = ['Count overtime after 40 hours in the workweek.'];
        document.tasks[0]!.domains = ['TIME'];

        assert.deepEqual(warnings(validate(document)), []);

        document.tasks[0]!.domains = [];
        assert.deepEqual(warnings(validate(document)), []);
    });

    it('accepts only the domains that guidance has', () => {
        const document = minimalPunchList() as unknown as { tasks: Record<string, unknown>[] };
        document.tasks[0]!['domains'] = ['WEATHER'];

        assert.match(errorsOf(validate(document)).join('\n'), /domains\[0\]: must be one of TIME, MONEY, ACCESS, PERSONAL_DATA/);
    });
});

describe('schema', () => {
    it('accepts a minimal punch list', () => {
        assert.deepEqual(validate(minimalPunchList()).findings, []);
    });

    it('rejects text that is not JSON', () => {
        const report = validatePunchListText('{ "id": ');

        assert.equal(report.punchList, null);
        assert.match(errorsOf(report)[0] ?? '', /not valid JSON/);
    });

    it('rejects unknown fields and names the task they are in', () => {
        const document = minimalPunchList() as unknown as { tasks: Record<string, unknown>[] };
        (document.tasks[0] as Record<string, unknown>)['priority'] = 'high';

        assert.deepEqual(errorsOf(validate(document)), ['tasks[0] (post-aggregate): unknown field "priority"']);
    });

    it('rejects an unknown mode and lists the allowed ones', () => {
        const document = minimalPunchList() as unknown as { tasks: Record<string, unknown>[] };
        (document.tasks[0] as Record<string, unknown>)['mode'] = 'IMPLEMENT';

        const [error] = errorsOf(validate(document));

        assert.match(error ?? '', /^tasks\[0\] \(post-aggregate\)\.mode: must be one of FEATURE_IMPLEMENTATION, /);
    });

    it('accepts up to three sieves on a task and rejects an unknown or a fourth one', () => {
        const withSieves = (sieves: string[]): string[] => {
            const document = minimalPunchList() as unknown as { tasks: Record<string, unknown>[] };
            (document.tasks[1] as Record<string, unknown>)['sieves'] = sieves;

            return errorsOf(validate(document));
        };

        assert.deepEqual(withSieves(['IMPLICIT_TRANSACTIONS', 'LOST_UPDATES', 'RETRY_SAFETY']), []);
        assert.match(withSieves(['UNICORNS'])[0] ?? '', /^tasks\[1\] \(review\)\.sieves\[0\]: must be one of IMPLICIT_INVARIANTS, /);
        assert.notDeepEqual(withSieves(['IMPLICIT_TRANSACTIONS', 'LOST_UPDATES', 'RETRY_SAFETY', 'CLOCK_READS']), []);
    });

    it('lets an audit task name only one sieve', () => {
        const withSieves = (sieves: string[]): string[] => {
            const document = minimalPunchList() as unknown as { tasks: Record<string, unknown>[] };
            Object.assign(document.tasks[0] as Record<string, unknown>, { mode: 'AUDIT', allowed: 'read-only', sieves });

            return errorsOf(validate(document));
        };

        assert.deepEqual(withSieves(['TEMPORAL_COUPLING']), []);
        assert.notDeepEqual(withSieves(['TEMPORAL_COUPLING', 'RETRY_SAFETY']), []);
    });

    it('rejects an ID that is not a valid branch description', () => {
        for (const id of ['Blog-Posting', 'blog--posting', 'blog_posting', '-blog', 'blog.']) {
            assert.notDeepEqual(errorsOf(validate({ ...minimalPunchList(), id })), [], id);
        }
    });

    it('requires a goal', () => {
        const { goal: _goal, ...document } = minimalPunchList();

        assert.deepEqual(errorsOf(validate(document)), ['punch list: missing required field "goal"']);
    });

    it('rejects blank text', () => {
        assert.notDeepEqual(errorsOf(validate({ ...minimalPunchList(), goal: '   ' })), []);
    });

    it('requires a hotfix to hold', () => {
        assert.deepEqual(errorsOf(validate({ ...minimalPunchList(), kind: 'hotfix', after: 'merge' })), ['after: must be "hold"']);
        assert.deepEqual(errorsOf(validate({ ...minimalPunchList(), kind: 'hotfix', after: 'hold' })), []);
        assert.deepEqual(errorsOf(validate({ ...minimalPunchList(), kind: 'hotfix' })), []);
    });

    it('lets a punch list leave out its completion definition', () => {
        const { done: _done, ...document } = minimalPunchList();

        assert.deepEqual(errorsOf(validate(document)), []);
    });

    it('accepts a step with one level of sub-items and rejects an empty one', () => {
        const document = minimalPunchList();
        document.tasks[0]!.steps = ['Add the aggregate.', { text: 'Test:', items: ['a draft post;', 'a published post.'] }];

        assert.deepEqual(errorsOf(validate(document)), []);

        document.tasks[0]!.steps = [{ text: 'Test:', items: [] }];
        assert.notDeepEqual(errorsOf(validate(document)), []);
    });

    it('accepts audit severities and rejects unknown ones', () => {
        const document = minimalPunchList();
        document.requirements = [{ id: 'F-1', severity: 'high', status: 'covered' }];
        document.tasks[0]!.covers = ['F-1'];

        assert.deepEqual(errorsOf(validate(document)), []);
        assert.match(errorsOf(validate({ ...document, requirements: [{ id: 'F-1', severity: 'blocker', status: 'covered' }] }))[0] ?? '', /severity: must be one of critical, high, medium, low/);
    });

    it('records how a decision was made', () => {
        const document = minimalPunchList();
        document.decisions = [
            { id: 'D1', title: 'Retention', decision: 'Keep 24 hours.', details: [{ text: 'Retire:', items: ['superseded datasets;'] }], rationale: 'PII.', basis: 'default', date: '2026-08-04' },
        ];

        assert.deepEqual(errorsOf(validate(document)), []);
        assert.deepEqual(errorsOf(validate({ ...document, decisions: [{ id: 'D1', decision: 'Keep 24 hours.', date: 'August 4' }] })), [
            'decisions[0] (D1).date: must match pattern "^\\d{4}-\\d{2}-\\d{2}$"',
        ]);
    });

    it('requires a reason for a deferred or rejected requirement', () => {
        const document = { ...minimalPunchList(), requirements: [{ id: 'R-1', status: 'deferred' }] };

        assert.deepEqual(errorsOf(validate(document)), ['requirements[0] (R-1): missing required field "reason"']);
    });
});

describe('cross-references', () => {
    it('rejects duplicate task IDs', () => {
        const document = minimalPunchList();
        document.tasks.splice(1, 0, { ...structuredClone(document.tasks[0]!), title: 'Again' });

        assert.deepEqual(errorsOf(validate(document)), ['tasks: ID "post-aggregate" appears more than once']);
    });

    it('rejects a dependency on an unknown or later task', () => {
        const document = minimalPunchList();
        const first = document.tasks[0]!;
        document.tasks.splice(1, 0, { ...structuredClone(first), id: 'post-page', dependsOn: ['post-aggregate'] });
        first.dependsOn = ['post-page', 'comments'];

        assert.deepEqual(errorsOf(validate(document)), [
            'tasks[0] (post-aggregate).dependsOn: names "post-page", which does not come before it; tasks run in order',
            'tasks[0] (post-aggregate).dependsOn: names unknown task "comments"',
        ]);
    });

    it('requires checks for a task that changes code or tests', () => {
        const document = minimalPunchList();
        delete document.tasks[0]!.checks;

        assert.deepEqual(errorsOf(validate(document)), [
            'tasks[0] (post-aggregate).checks: a task allowed to change code needs checks, here or in defaults.checks',
        ]);

        document.defaults = { checks: ['php artisan test --compact'] };
        assert.deepEqual(errorsOf(validate(document)), []);
    });

    it('lets the only task besides the closing review take the punch list goal, but requires a goal on each of several', () => {
        const document = minimalPunchList();
        delete document.tasks[0]!.goal;

        assert.deepEqual(errorsOf(validate(document)), []);
        assert.equal(taskGoal(document, document.tasks[0]!), 'Authors can publish posts.');

        document.tasks.splice(1, 0, { ...structuredClone(document.tasks[0]!), id: 'post-page', goal: 'Readers can open a post.' });
        assert.deepEqual(errorsOf(validate(document)), [
            "tasks[0] (post-aggregate).goal: is required unless this is the punch list's only task besides the closing review",
        ]);
    });

    it('lets a read-only task run without checks', () => {
        const document = minimalPunchList();
        delete document.tasks[0]!.checks;
        document.tasks[0]!.allowed = 'read-only';

        assert.deepEqual(errorsOf(validate(document)), []);
    });

    it('ties requirements to the tasks that cover them', () => {
        const document = minimalPunchList();
        document.requirements = [
            { id: 'R-1', status: 'covered' },
            { id: 'R-2', status: 'covered' },
            { id: 'R-3', status: 'deferred', reason: 'Later punch list.' },
        ];
        document.tasks[0]!.covers = ['R-1', 'R-3', 'R-9'];

        assert.deepEqual(errorsOf(validate(document)), [
            'tasks[0] (post-aggregate).covers: names "R-3", which requirements mark deferred',
            'tasks[0] (post-aggregate).covers: names "R-9", which is not in requirements',
            'requirements[1] (R-2): is marked covered, but no task covers it',
        ]);
    });

    it('reports a blocking open question as a blocker, not an error', () => {
        const document = minimalPunchList();
        document.openQuestions = [{ id: 'OD-1', question: 'Who may publish?', blocks: ['post-aggregate'] }];

        const report = validate(document);

        assert.deepEqual(errorsOf(report), []);
        assert.deepEqual(report.findings.map((finding) => finding.severity), ['blocker']);
        assert.equal(isRunnable(report), false);
    });

    it('lets an open question with a frozen default block nothing', () => {
        const document = minimalPunchList();
        document.openQuestions = [{ id: 'OD-1', question: 'Messaging depth?', default: 'No messaging.' }];

        assert.equal(isRunnable(validate(document)), true);
    });

    it('rejects an open question that blocks an unknown task', () => {
        const document = minimalPunchList();
        document.openQuestions = [{ id: 'OD-1', question: 'Who may publish?', blocks: ['comments'] }];

        assert.deepEqual(errorsOf(validate(document)), ['openQuestions[0] (OD-1).blocks: names unknown task "comments"']);
    });
});

describe('closing review', () => {
    it('requires a list that changes code to end with a review', () => {
        const document = minimalPunchList();
        document.tasks.pop();

        assert.deepEqual(errorsOf(validate(document)), [
            'tasks[0] (post-aggregate): the punch list changes code, so it ends with its reviews: a CLOSING_AUDIT task and a REMEDIATION task, or two such pairs, the first audit on a vendor that built no task; or a REVIEW_AND_FIX task, which a POST_REVIEW task may follow',
        ]);
    });

    it('needs no review when no task changes code or tests', () => {
        const document = minimalPunchList();
        document.tasks.pop();
        document.tasks[0]!.allowed = 'planning';

        assert.deepEqual(errorsOf(validate(document)), []);
    });

    it('requires the review to name its profile', () => {
        const document = minimalPunchList();
        delete document.tasks[1]!.profile;

        assert.deepEqual(errorsOf(validate(document)), [
            'tasks[1] (review).profile: the closing review must name a profile, from a different vendor than the tasks that build',
        ]);
    });

    it('rejects a reviewer from the same vendor as a builder, including the repository default', () => {
        const document = minimalPunchList();
        document.tasks[1]!.profile = 'anthropic-fable-5.1';
        const sameVendor = "tasks[1] (review).profile: the closing review, review, would run on anthropic-fable-5.1, which is from anthropic, like post-aggregate's anthropic-opus-5.5; a second vendor reviews the work";

        assert.deepEqual(errorsOf(validatePunchListText(JSON.stringify(document), { defaultProfile: 'anthropic-opus-5.5' })), [sameVendor]);

        document.defaults = { profile: 'anthropic-opus-5.5' };
        assert.deepEqual(errorsOf(validate(document)), [sameVendor]);
    });

    it('needs covers for a task whose tests must fail first, and reports a task that may change a frozen path', () => {
        const document = minimalPunchList();
        document.tasks[0]!.proveFirst = true;
        document.tasks[0]!.unfreeze = ['phpunit.xml'];
        const report = validate(document);

        assert.deepEqual(errorsOf(report), ['tasks[0] (post-aggregate).proveFirst: needs covers: the runner runs the tests tagged with those requirement IDs on the start commit']);
        assert.deepEqual(report.findings.filter((finding) => finding.severity === 'warning').map((finding) => `${finding.where}: ${finding.message}`), [
            'tasks[0] (post-aggregate).unfreeze: lets the task change "phpunit.xml", which is frozen for every other task',
        ]);
    });

    it('rejects an unknown profile', () => {
        const document = minimalPunchList();
        document.tasks[0]!.profile = 'anthropic-opus-9';

        assert.match(errorsOf(validate(document))[0] ?? '', /^tasks\[0\] \(post-aggregate\)\.profile: names unknown profile "anthropic-opus-9"; the profiles are anthropic-opus-5\.5, /);
    });
});

describe('post-review', () => {
    /** The minimal punch list with a post-review after its Codex closing review. */
    function withPostReview(profile: string | null = 'google-gemini-4-neon'): PunchList {
        const document = minimalPunchList();

        document.tasks.push({
            id: 'post-review',
            title: 'Review the closing review',
            mode: 'POST_REVIEW',
            ...(profile === null ? {} : { profile }),
            goal: "A third vendor checked the closing review's fixes.",
            allowed: 'code',
            steps: ["Review the closing review's commits."],
            outcomes: ['Each fix is complete, or its gap is fixed or noted.'],
            checks: ['php artisan test --compact'],
        });

        return document;
    }

    it('may follow the closing review, on a vendor other than the closing reviewer\'s', () => {
        const document = withPostReview();

        assert.deepEqual(errorsOf(validate(document)), []);
        assert.equal(closingReviewId(document), 'review');
        assert.deepEqual(tailIds(document), ['review', 'post-review']);
    });

    it('may run on the builders\' vendor, because it reviews only the closing review\'s fixes', () => {
        assert.deepEqual(errorsOf(validate(withPostReview('anthropic-fable-5.2'))), []);
    });

    it('rejects a post-reviewer from the closing reviewer\'s vendor, and one with no profile', () => {
        assert.deepEqual(errorsOf(validate(withPostReview('openai-gpt-6.2-astra'))), [
            "tasks[2] (post-review).profile: the post-review, post-review, would run on openai-gpt-6.2-astra, which is from openai, like the closing review's openai-gpt-6-astra; another vendor reviews the closing review's fixes",
        ]);
        assert.deepEqual(errorsOf(validate(withPostReview(null))), [
            "tasks[2] (post-review).profile: the post-review must name a profile, from a vendor other than the closing reviewer's, such as google-gemini-4-neon",
        ]);
    });

    it('must be the last task, right after the closing review', () => {
        const document = withPostReview();
        const [build, review, post] = document.tasks;

        document.tasks = [build!, post!, review!];
        assert.deepEqual(errorsOf(validate(document)), ['tasks[1] (post-review): a POST_REVIEW task is the last task, right after the closing REVIEW_AND_FIX task']);
        assert.deepEqual(tailIds(document), ['review'], 'the closing review is last, so it is the whole tail');
    });

    // Defects have been found in code that only the closing review's fixes touched last.
    it('is required when a task names a domain, and not when every task names none', () => {
        const document = minimalPunchList();

        document.tasks[0]!.domains = ['MONEY', 'TIME'];
        assert.deepEqual(errorsOf(validate(document)), [
            'tasks[1] (review): post-aggregate names the MONEY and TIME domain, so a POST_REVIEW task must follow the closing review, on a vendor other than openai, such as google-gemini-4-neon',
        ]);

        document.tasks[0]!.domains = [];
        assert.deepEqual(errorsOf(validate(document)), []);

        const withPost = withPostReview();

        withPost.tasks[0]!.domains = ['TIME'];
        assert.deepEqual(errorsOf(validate(withPost)), []);
    });

    it('keeps another vendor than the closing reviewer\'s when settings change during a run', () => {
        const document = withPostReview();
        const profiles: Record<string, string> = { 'post-aggregate': 'anthropic-opus-5.5', review: 'openai-gpt-6-astra', 'post-review': 'openai-gpt-6.2-sol' };

        assert.equal(sameVendorReview(document, (task) => profiles[task.id]),
            'the post-review, post-review, would run on openai-gpt-6.2-sol, which is from openai, like the closing review\'s openai-gpt-6-astra; another vendor reviews the closing review\'s fixes');
        profiles['post-review'] = 'google-gemini-4-carbon';
        assert.equal(sameVendorReview(document, (task) => profiles[task.id]), null);
    });
});

describe('paths', () => {
    it('requires every requirement ID the authoritative spec gives', () => {
        const root = mkdtempSync(join(tmpdir(), 'ladstack-spec-'));
        mkdirSync(join(root, 'docs/specs'), { recursive: true });
        writeFileSync(join(root, 'docs/specs/blog.md'), '# Blog\n\n- R-1: Authors draft posts.\n- R-2: Editors publish them.\n');

        const document = minimalPunchList();
        document.requirements = [{ id: 'R-1', status: 'covered' }];
        document.tasks[0]!.covers = ['R-1'];

        assert.deepEqual(errorsOf(validate(document, root)), ['requirements: "R-2" appears in docs/specs/blog.md but not in requirements']);
    });

    it('checks every named path against the repository when one is given', () => {
        const root = mkdtempSync(join(tmpdir(), 'ladstack-paths-'));
        mkdirSync(join(root, 'docs/specs'), { recursive: true });
        writeFileSync(join(root, 'docs/specs/blog.md'), '# Blog\n');

        const document = minimalPunchList();
        document.readFirst = [{ path: 'docs/specs/missing.md', role: 'reference' }];

        assert.deepEqual(errorsOf(validate(document, root)), [`readFirst[0].path: "docs/specs/missing.md" does not exist in ${root}`]);
        assert.deepEqual(errorsOf(validate(document)), []);
    });
});

describe('branches', () => {
    it('derives the branch from kind and ID', () => {
        assert.equal(branchName({ kind: 'bugfix', id: 'fix-blog-posting' }), 'bugfix/fix-blog-posting');
    });

    it('defaults to merge and always holds a hotfix', () => {
        assert.equal(effectiveAfter({ kind: 'feature' }), 'merge');
        assert.equal(effectiveAfter({ kind: 'feature', after: 'pause' }), 'pause');
        assert.equal(effectiveAfter({ kind: 'hotfix' }), 'hold');
    });
});

describe('closing audit and remediation', () => {
    /** The blog punch list ending in one or two pairs of an audit on GPT-6.2 Astra and a remediation. */
    function withAudits(remediators: string[] = ['google-gemini-4-neon']): PunchList {
        const document = minimalPunchList();
        const build = document.tasks[0]!;

        build.profile = 'anthropic-opus-5.5';
        document.tasks = [build];
        remediators.forEach((profile, index) => {
            document.tasks.push(
                {
                    id: `audit-${index + 1}`, title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh',
                    goal: 'Another vendor audited the work.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Each finding is listed.'],
                },
                {
                    id: `remediate-${index + 1}`, title: 'Remediate', mode: 'REMEDIATION', profile, effort: 'xhigh',
                    goal: 'Each confirmed finding is fixed.', allowed: 'code', steps: ['Confirm and fix.'], outcomes: ['Each finding is settled.'], checks: ['php artisan test --compact'],
                },
            );
        });

        return document;
    }

    it('accepts one or two pairs, with Neon or Opus remediating, and names each step and what it checks', () => {
        assert.deepEqual(errorsOf(validate(withAudits())), []);
        assert.deepEqual(errorsOf(validate(withAudits(['google-gemini-4-neon', 'anthropic-opus-5.5']))), []);
        assert.deepEqual(errorsOf(validate(withAudits(['anthropic-opus-5.5', 'google-gemini-4-neon']))), []);

        const document = withAudits(['google-gemini-4-neon', 'anthropic-opus-5.5']);

        assert.deepEqual(reviewSteps(document).map((step) => [step.id, step.role, step.of]), [
            ['audit-1', 'audit', null],
            ['remediate-1', 'remediation', 'audit-1'],
            ['audit-2', 'audit', 'remediate-1'],
            ['remediate-2', 'remediation', 'audit-2'],
        ]);
        assert.equal(closingReviewId(document), 'audit-1');
        assert.deepEqual(tailIds(document), ['audit-1', 'remediate-1', 'audit-2', 'remediate-2']);
    });

    it("refuses a remediation on the audit's vendor, and a second audit on the first remediation's vendor", () => {
        assert.deepEqual(errorsOf(validate(withAudits(['openai-gpt-6.2-sol']))), [
            "tasks[2] (remediate-1).profile: the remediation, remediate-1, would run on openai-gpt-6.2-sol, which is from openai, like the closing audit's openai-gpt-6.2-astra; the vendor that finds the defects does not fix them",
        ]);

        const document = withAudits(['google-gemini-4-neon', 'anthropic-opus-5.5']);

        document.tasks[3]!.profile = 'google-gemini-4-carbon';
        document.tasks[3]!.effort = 'high';
        assert.deepEqual(errorsOf(validate(document)), [
            "tasks[3] (audit-2).profile: the closing audit, audit-2, would run on google-gemini-4-carbon, which is from google, like the remediation's google-gemini-4-neon; another vendor audits the remediation's fixes",
        ]);
    });

    it('refuses an audit that may change code, a remediation that may not, a pair out of place, and an unnamed profile', () => {
        const document = withAudits();

        document.tasks[1]!.allowed = 'code';
        document.tasks[2]!.allowed = 'tests';
        assert.deepEqual(errorsOf(validate(document)), [
            'tasks[1] (audit-1).checks: a task allowed to change code needs checks, here or in defaults.checks',
            'tasks[1] (audit-1).allowed: a closing audit changes no code, so allowed is read-only',
            'tasks[2] (remediate-1).allowed: a remediation fixes code and adds tests, so allowed is code',
        ]);

        const misplaced = withAudits();

        misplaced.tasks = [misplaced.tasks[1]!, misplaced.tasks[0]!, misplaced.tasks[2]!];
        assert.match(errorsOf(validate(misplaced)).join('\n'), /tasks\[0\] \(audit-1\): CLOSING_AUDIT and REMEDIATION tasks end the punch list in pairs/);

        const unnamed = withAudits();

        delete unnamed.tasks[2]!.profile;
        assert.deepEqual(errorsOf(validate(unnamed)), [
            "tasks[2] (remediate-1).profile: the remediation must name a profile, from a vendor other than its audit's, such as google-gemini-4-neon or anthropic-opus-5.5 at xhigh",
        ]);
    });

    it('requires a second pair when a task names a domain', () => {
        const document = withAudits();

        document.tasks[0]!.domains = ['MONEY'];
        assert.deepEqual(errorsOf(validate(document)), [
            "tasks[1] (audit-1): post-aggregate names the MONEY domain, so a second pair must follow the first: a CLOSING_AUDIT task that audits the remediation's fixes, and a REMEDIATION task for what it finds",
        ]);

        const two = withAudits(['google-gemini-4-neon', 'anthropic-opus-5.5']);

        two.tasks[0]!.domains = ['MONEY'];
        assert.deepEqual(errorsOf(validate(two)), []);
    });

    it("may follow a closing review and its post-review, and then audits the post-review's fixes on another vendor", () => {
        const document = withAudits(['anthropic-opus-5.5', 'google-gemini-4-neon']);
        const [build, ...audits] = document.tasks;

        document.tasks = [
            build!,
            { id: 'review', title: 'Review', mode: 'REVIEW_AND_FIX', profile: 'openai-gpt-6.2-astra', goal: 'Reviewed.', allowed: 'code', steps: ['Review.'], outcomes: ['Fixed.'], checks: ['php artisan test --compact'] },
            { id: 'post-review', title: 'Post-review', mode: 'POST_REVIEW', profile: 'google-gemini-4-neon', goal: 'Checked.', allowed: 'code', steps: ['Check.'], outcomes: ['Fixed.'], checks: ['php artisan test --compact'] },
            ...audits,
        ];
        assert.deepEqual(errorsOf(validate(document)), []);
        assert.deepEqual(reviewSteps(document).map((step) => [step.id, step.role, step.of]), [
            ['review', 'review', null],
            ['post-review', 'post-review', 'review'],
            ['audit-1', 'audit', 'post-review'],
            ['remediate-1', 'remediation', 'audit-1'],
            ['audit-2', 'audit', 'remediate-1'],
            ['remediate-2', 'remediation', 'audit-2'],
        ]);

        document.tasks[3]!.profile = 'google-gemini-4-hydrogen';
        document.tasks[3]!.effort = 'high';
        assert.match(errorsOf(validate(document)).join('\n'), /the closing audit, audit-1, would run on google-gemini-4-hydrogen, which is from google, like the post-review's google-gemini-4-neon; another vendor audits the post-review's fixes/);
    });

    it('keeps another vendor than the audit for the remediation when settings change during a run', () => {
        const document = withAudits();
        const profiles: Record<string, string> = { 'post-aggregate': 'anthropic-opus-5.5', 'audit-1': 'openai-gpt-6.2-astra', 'remediate-1': 'openai-gpt-6.2-sol' };

        assert.match(sameVendorReview(document, (task) => profiles[task.id]) ?? '', /the vendor that finds the defects does not fix them/);
    });

    it('checks tail-only independence and pair cap [pl-0:R-6]', () => {
        // 3 audit/remediation pairs are valid.
        const threePairs = withAudits(['google-gemini-4-neon', 'anthropic-opus-5.5', 'google-gemini-4-neon']);

        assert.deepEqual(errorsOf(validate(threePairs)), []);

        // 4 audit/remediation pairs exceed the hard cap of 3 and are rejected.
        const fourPairs = withAudits(['google-gemini-4-neon', 'anthropic-opus-5.5', 'google-gemini-4-neon', 'anthropic-opus-5.5']);

        assert.match(errorsOf(validate(fourPairs)).join('\n'), /at most 3 CLOSING_AUDIT\/REMEDIATION pairs are allowed \(found 4\)/);

        // Domain follow-up punch list stays valid with 1 audit pair, while non-follow-up domain still requires 2 pairs.
        const domainFollowUp = withAudits(['google-gemini-4-neon']);

        domainFollowUp.followUp = true;
        domainFollowUp.tasks[0]!.domains = ['MONEY'];
        assert.deepEqual(errorsOf(validate(domainFollowUp)), []);

        // Tail-only punch list (no build tasks!) MUST STILL enforce explicit profiles, adjacent vendor independence, and AUDIT_BRIEF independence!
        const tailOnlyValid: PunchList = {
            schemaVersion: 1,
            id: 'tail-only',
            kind: 'chore',
            title: 'Tail-only review',
            goal: 'Verify tail independence without build tasks.',
            authority: [{ path: 'docs/specs/blog.md', governs: 'spec' }],
            tasks: [
                { id: 'brief', title: 'Brief', mode: 'AUDIT_BRIEF', profile: 'google-gemini-4-neon', effort: 'xhigh', goal: 'Briefed.', allowed: 'read-only', steps: ['Brief.'], outcomes: ['Briefed.'] },
                { id: 'audit-1', title: 'Audit 1', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh', goal: 'Audited.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Audited.'] },
                { id: 'remediate-1', title: 'Remediate 1', mode: 'REMEDIATION', profile: 'anthropic-opus-5.5', effort: 'xhigh', goal: 'Fixed.', allowed: 'code', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
            ],
        };

        assert.deepEqual(errorsOf(validate(tailOnlyValid)), []);

        // Tail-only same-vendor remediation is rejected even with zero build tasks!
        const tailOnlySameRemediator = structuredClone(tailOnlyValid);

        tailOnlySameRemediator.tasks[2]!.profile = 'openai-gpt-6.2-sol';
        assert.match(errorsOf(validate(tailOnlySameRemediator)).join('\n'), /the vendor that finds the defects does not fix them/);

        // Tail-only AUDIT_BRIEF on the audit's vendor is rejected even with zero build tasks!
        const tailOnlySameBrief = structuredClone(tailOnlyValid);

        tailOnlySameBrief.tasks[0]!.profile = 'openai-gpt-6.2-sol';
        assert.match(errorsOf(validate(tailOnlySameBrief)).join('\n'), /a second vendor writes the questions that the auditor answers/);

        // Tail-only missing profile on audit is rejected even with zero build tasks!
        const tailOnlyUnnamed = structuredClone(tailOnlyValid);

        delete tailOnlyUnnamed.tasks[1]!.profile;
        assert.match(errorsOf(validate(tailOnlyUnnamed)).join('\n'), /the closing audit must name a profile/);
    });
});
