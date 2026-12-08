import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadRepositoryConfig } from '../src/config.ts';
import { guidanceDirectory } from '../src/guidance.ts';
import { findProfile } from '../src/profiles.ts';
import { taskChecks } from '../src/prompt.ts';
import { validatePunchListText } from '../src/punch-list.ts';
import type { PunchList } from '../src/punch-list.ts';
import { startCommand } from '../src/start-command.ts';
import { discardStart, planStart, slug, startView, writeStart } from '../src/start.ts';
import type { StartInput, StartPlan } from '../src/start.ts';
import { repositoryStateDirectory } from '../src/state.ts';
import { startStatus, startWork } from '../src/watch.ts';

// Each test file runs in its own process, so the runs and the plans of these tests stay out of the user's state directory.
process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-start-state-'));

const now = new Date('2026-01-05T09:00:00Z');

function git(root: string, ...args: string[]): string {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });

    assert.equal(result.status, 0, result.stderr);

    return result.stdout.trim();
}

/** A repository with a spec and one file of code, on develop. */
function repository(config: Record<string, unknown> = {}): string {
    const root = mkdtempSync(join(tmpdir(), 'lad-start-'));

    git(root, 'init', '--quiet', '--initial-branch=main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['test -f ladstack.json'], defaultProfile: 'anthropic-opus-5.5', ...config }));
    mkdirSync(join(root, 'docs/specs'), { recursive: true });
    writeFileSync(join(root, 'docs/specs/invoice-void.md'), '# Invoice void\n\nR-1 A clerk can void an issued invoice.\n');
    mkdirSync(join(root, 'app/Billing'), { recursive: true });
    writeFileSync(join(root, 'app/Billing/Invoice.php'), '<?php\n');
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Start the repository');
    git(root, 'switch', '--quiet', '--create', 'develop');

    return root;
}

const requirementTests = { requirementTests: { paths: ['tests'], tag: '\\[{id}\\]', run: 'true {ids}' } };

/** The plan of a request that has no problem. */
function planned(root: string, input: StartInput): StartPlan {
    const { plan, problems } = planStart(root, input, now);

    assert.deepEqual(problems, []);
    assert.ok(plan);

    return plan;
}

const vendors = (plan: StartPlan): (string | undefined)[] => plan.tasks.map((task) => findProfile(task.profile)?.vendor);

const requests: StartInput[] = [
    { kind: 'spec', subject: 'A clerk can void an issued invoice.', brief: 'Clerks and managers use it.', paths: ['docs/specs/invoice-void.md'] },
    { kind: 'punch-list', spec: 'docs/specs/invoice-void.md', brief: 'Plan the void first.' },
    { kind: 'feature', subject: 'A clerk can void an issued invoice', brief: 'Only an issued invoice.', paths: ['app/Billing'] },
    { kind: 'bug-fix', subject: 'A void cancels each queued notice of the invoice.', brief: 'After a void, the notice still goes out.' },
    { kind: 'hardening', subject: 'Invoice void' },
    { kind: 'schema-change', subject: 'Invoices get a nullable voided_at column', brief: 'The void needs its time.' },
    { kind: 'schema-change', subject: 'Invoices get a nullable voided_at column', brief: 'The void needs its time.', output: 'plan' },
    { kind: 'audit', subject: 'The invoice void flow', lenses: ['SECURITY', 'TEST_PROOF'], paths: ['app/Billing'] },
    { kind: 'audit', subject: 'The invoice void flow', lenses: ['SECURITY'], output: 'report' },
];

describe('work that starts with no punch list', () => {
    it('plans a punch list that lad validate accepts for each kind of work, and writes nothing until it is asked', () => {
        const root = repository(requirementTests);
        const config = loadRepositoryConfig(root);

        for (const request of requests) {
            const plan = planned(root, request);

            assert.equal(existsSync(plan.directory), false, `${request.kind}: a plan writes nothing`);

            const file = writeStart(plan);
            const report = validatePunchListText(readFileSync(file, 'utf8'), { repositoryRoot: root, defaultProfile: config.defaultProfile, repository: config.settings });

            assert.deepEqual(report.findings.filter((finding) => finding.severity !== 'warning'), [], `${request.kind} ${request.output ?? ''}`);
            assert.match(readFileSync(plan.requestFile, 'utf8'), /^Kind of work: /);
            assert.equal(plan.punchList.authority[0]?.path, plan.requestFile);
            discardStart(plan);
            assert.equal(existsSync(plan.directory), false);
        }
    });

    it('names the branch and the file from the request', () => {
        const root = repository();
        const facts = (input: StartInput): (string | null)[] => {
            const plan = planned(root, input);

            return [plan.id, plan.branch, plan.output, plan.after];
        };

        assert.deepEqual(facts(requests[0]!), ['spec-clerk-can-void-an-issued-invoice', 'chore/spec-clerk-can-void-an-issued-invoice', 'docs/specs/clerk-can-void-an-issued-invoice.md', 'hold']);
        assert.deepEqual(facts(requests[1]!), ['plan-invoice-void', 'chore/plan-invoice-void', 'docs/punchlists/invoice-void.json', 'hold']);
        assert.deepEqual(facts(requests[2]!), ['clerk-can-void-an-issued-invoice', 'feature/clerk-can-void-an-issued-invoice', null, 'hold']);
        assert.deepEqual(facts({ ...requests[3]!, after: 'merge' }), ['void-cancels-each-queued-notice-of-the', 'bugfix/void-cancels-each-queued-notice-of-the', null, 'merge']);
        assert.deepEqual(facts(requests[4]!), ['harden-invoice-void', 'chore/harden-invoice-void', null, 'hold']);
        assert.deepEqual(facts(requests[6]!), ['schema-invoices-get-a-nullable-voided-at-column', 'chore/schema-invoices-get-a-nullable-voided-at-column', 'docs/specs/schema-invoices-get-a-nullable-voided-at-column.md', 'hold']);
        // An audit that only reports findings changes no file, so it has no branch and nothing to merge.
        assert.deepEqual(facts(requests[7]!), ['audit-invoice-void-flow', null, null, null]);
        assert.deepEqual(facts(requests[8]!), ['audit-invoice-void-flow', 'chore/audit-invoice-void-flow', 'docs/audits/invoice-void-flow.md', 'hold']);
        assert.equal(slug('The  Invoice-void flow: step 2!'), 'invoice-void-flow-step-2');
        assert.equal(slug('a'), 'a');
        assert.ok(slug('word '.repeat(40)).length <= 44);
    });

    it('ends a run that changes code with an audit and a remediation, each from another vendor than the work it checks', () => {
        const root = repository();
        const fix = planned(root, requests[3]!);

        assert.deepEqual(fix.tasks.map((task) => [task.id, task.mode, task.allowed, task.role]), [
            ['fix', 'BUG_FIX', 'code', 'main'], ['closing-audit', 'CLOSING_AUDIT', 'read-only', 'audit'], ['remediation', 'REMEDIATION', 'code', 'remediation'],
        ]);
        assert.deepEqual(vendors(fix), ['anthropic', 'openai', 'google']);
        assert.deepEqual(fix.punchList.tasks.map((task) => task.profile), fix.tasks.map((task) => task.profile));

        // A builder from the auditor's usual vendor gets an auditor from another one.
        const other = planned(root, { ...requests[3]!, profile: 'openai-gpt-6.2-astra' });

        assert.notEqual(vendors(other)[1], 'openai');
        assert.notEqual(vendors(other)[2], vendors(other)[1]);

        // Work that plans or only reads has no audit after it.
        for (const request of [requests[0]!, requests[1]!, requests[6]!, requests[7]!]) assert.equal(planned(root, request).tasks.length, 1, request.kind);
    });

    it('adds a second audit and remediation when the work names a domain', () => {
        const root = repository();
        const plan = planned(root, { ...requests[2]!, domains: ['MONEY'] });

        assert.deepEqual(plan.tasks.map((task) => task.id), ['build', 'closing-audit', 'remediation', 'second-audit', 'second-remediation']);
        assert.deepEqual(plan.punchList.tasks[0]?.domains, ['MONEY']);
        assert.notEqual(plan.tasks[4]?.profile, plan.tasks[2]?.profile);
        assert.notEqual(vendors(plan)[3], vendors(plan)[2]);
        assert.notEqual(vendors(plan)[4], vendors(plan)[3]);
        // With no domain named, the task says so, and lad validate has no warning to give.
        assert.deepEqual(planned(root, requests[2]!).punchList.tasks[0]?.domains, []);
    });

    it('makes a bug fix prove its requirement first only when the repository can run tagged tests', () => {
        const plain = planned(repository(), requests[3]!).punchList;
        const proving = planned(repository(requirementTests), requests[3]!).punchList;

        assert.equal(plain.requirements, undefined);
        assert.equal(plain.tasks[0]?.covers, undefined);
        assert.deepEqual(proving.requirements, [{ id: 'R-1', status: 'covered', summary: 'A void cancels each queued notice of the invoice.' }]);
        assert.deepEqual(proving.tasks[0]?.covers, ['R-1']);
    });

    it('limits a task to the paths the operator names, and a planning task to the file it writes', () => {
        const root = repository();

        assert.deepEqual(planned(root, requests[2]!).punchList.tasks[0]?.inScope, ['app/Billing']);
        assert.equal(planned(root, requests[3]!).punchList.tasks[0]?.inScope, undefined);
        assert.deepEqual(planned(root, requests[0]!).punchList.tasks[0]?.inScope, ['docs/specs/clerk-can-void-an-issued-invoice.md']);
        assert.deepEqual(planned(root, requests[0]!).punchList.readFirst, [{ path: 'docs/specs/invoice-void.md', role: 'reference' }]);
        assert.deepEqual(planned(root, requests[8]!).punchList.tasks[0]?.inScope, ['docs/audits/invoice-void-flow.md']);
        assert.equal(planned(root, requests[7]!).punchList.tasks[0]?.allowed, 'read-only');
        // The spec to plan is read first and is not an authority: its requirement IDs are not this punch list's.
        assert.deepEqual(planned(root, requests[1]!).punchList.readFirst, [{ path: 'docs/specs/invoice-void.md', role: 'authoritative', note: 'The spec to plan.' }]);
    });

    it('records that the operator approved a schema change, and asks before a change to stored data', () => {
        const root = repository();
        const change = planned(root, requests[5]!).punchList;

        assert.deepEqual(change.decisions, [{ id: 'D-1', decision: 'The operator approved this schema change: Invoices get a nullable voided_at column.', basis: 'owner', date: '2026-01-05' }]);
        assert.equal(change.tasks[0]?.askBefore?.length, 2);
        assert.deepEqual(change.tasks[0]?.lenses, ['SCHEMA_MIGRATION']);
        assert.equal(planned(root, requests[6]!).punchList.tasks[0]?.allowed, 'planning');
    });

    it('says what the operator must correct, and plans nothing then', () => {
        const root = repository();
        const problems = (input: StartInput): string[] => {
            const made = planStart(root, input, now);

            assert.equal(made.plan, null);

            return made.problems;
        };

        assert.deepEqual(problems({ kind: 'bug-fix' }), ['Fill in "What should happen".', 'Fill in "What happens now".']);
        assert.deepEqual(problems({ kind: 'punch-list' }), ['Choose the spec.']);
        assert.deepEqual(problems({ kind: 'audit', subject: 'The invoice void flow' }), ['Choose at least one lens.']);
        assert.match(problems({ kind: 'audit', subject: 'The invoice void flow', lenses: ['SPEED'] })[0] ?? '', /^Unknown lens SPEED; the lenses are ARCHITECTURE, /);
        assert.deepEqual(problems({ ...requests[2]!, paths: ['../outside', 'app/Ordering'] }), ['"../outside" must be a path inside the repository, from its root.', '"app/Ordering" does not exist in the repository.']);
        assert.match(problems({ ...requests[2]!, domains: ['WEATHER'] })[0] ?? '', /^Unknown domain WEATHER; the domains are ACCESS, MONEY, PERSONAL_DATA, TIME\.$/);
        assert.match(problems({ ...requests[2]!, profile: 'nobody-1' })[0] ?? '', /^Unknown profile "nobody-1"/);
        assert.match(problems({ ...requests[2]!, effort: 'ultra' })[0] ?? '', /^anthropic-opus-5\.5 takes the efforts high, xhigh, max, not "ultra"\.$/);
        assert.match(problems({ ...requests[5]!, output: 'both' })[0] ?? '', /^"The run" takes change or plan\.$/);
        assert.match(problems({ ...requests[2]!, after: 'never' })[0] ?? '', /takes merge, pause, or hold/);
        assert.match(problems({ kind: 'feature', subject: '!!!' })[0] ?? '', /needs a letter or a digit/);
        assert.match(problems({ kind: 'poem' })[0] ?? '', /^Unknown kind of work "poem"; the kinds are spec, punch-list, feature, bug-fix, hardening, schema-change, audit\.$/);
        // The vendor that built the work does not audit it: the punch list's own rule refuses the operator's choice.
        assert.match(problems({ ...requests[2]!, auditProfile: 'anthropic-fable-5.2' }).join('\n'), /closing-audit.*which is from anthropic/);
        // Each refusal still gives the tasks, so the page keeps its list of them.
        assert.equal(planStart(root, { kind: 'bug-fix' }, now).tasks.length, 3);
    });

    it('accepts requirement IDs in the operator\'s words', () => {
        const root = repository();
        const plan = planned(root, { ...requests[3]!, brief: 'R-12 and R-40 of the billing spec say that no notice goes out after a void.' });

        writeStart(plan);
        assert.deepEqual(validatePunchListText(JSON.stringify(plan.punchList), { repositoryRoot: root }).findings.filter((finding) => finding.severity === 'error'), []);
        assert.match(readFileSync(plan.requestFile, 'utf8'), /\nWhat happens now:\n\nR-12 and R-40 /);
    });

    it('gives a request a new name when a plan, a branch, or a file has its name', () => {
        const root = repository();
        const first = planned(root, requests[3]!);

        writeStart(first);
        assert.equal(planned(root, requests[3]!).id, `${first.id}-2`);
        discardStart(first);
        assert.equal(planned(root, requests[3]!).id, first.id);

        git(root, 'branch', first.branch!);
        assert.equal(planned(root, requests[3]!).branch, `${first.branch}-2`);

        mkdirSync(join(root, 'docs/punchlists'), { recursive: true });
        writeFileSync(join(root, 'docs/punchlists/invoice-void.json'), '{}');
        assert.equal(planned(root, requests[1]!).output, 'docs/punchlists/invoice-void-2.json');
    });

    it('lets a planning task write under a frozen directory', () => {
        const root = repository({ frozen: ['docs/specs/**'] });

        assert.deepEqual(planned(root, requests[0]!).punchList.tasks[0]?.unfreeze, ['docs/specs']);
        assert.equal(planned(root, requests[2]!).punchList.tasks[0]?.unfreeze, undefined);
    });
});

describe('the page\'s start of work', () => {
    it('shows each kind of work with the words of its playbook, and the playbooks that only check', () => {
        const root = repository();
        const view = startView(root) as {
            base: string; specs: string[]; lenses: { id: string; name: string; applies: string }[]; domains: { id: string }[];
            kinds: { id: string; mode: string; group: string; does: string; fields: { id: string }[]; tasks: { role: string }[]; warning: string | null }[];
            elsewhere: { id: string; where: string }[]; checks: { mode: string; does: string }[];
        };
        const applies = (mode: string): string => /^applies:\s*(.+)$/m.exec(readFileSync(`${guidanceDirectory}modes/${mode}.md`, 'utf8'))![1]!.trim();

        assert.equal(view.base, 'develop');
        assert.deepEqual(view.specs, ['docs/specs/invoice-void.md']);
        assert.deepEqual(view.kinds.map((kind) => [kind.id, kind.group]), [['spec', 'plan'], ['punch-list', 'plan'], ['feature', 'build'], ['bug-fix', 'build'], ['hardening', 'build'], ['schema-change', 'build'], ['audit', 'check']]);

        for (const kind of view.kinds) assert.equal(kind.does, applies(kind.mode));

        assert.deepEqual(view.checks.map((check) => check.mode), ['AUDIT_BRIEF', 'CLOSING_AUDIT', 'REMEDIATION', 'REVIEW_AND_FIX', 'POST_REVIEW']);
        assert.deepEqual(view.elsewhere.map((entry) => [entry.id, entry.where]), [['notes-plan', 'ledger'], ['run', 'punchlists'], ['notes-review', 'ledger']]);
        assert.deepEqual(view.kinds.find((kind) => kind.id === 'bug-fix')?.tasks.map((task) => task.role), ['main', 'audit', 'remediation']);
        assert.equal(view.lenses.find((lens) => lens.id === 'TEST_PROOF')?.name, 'Test proof');
        assert.equal(view.lenses.find((lens) => lens.id === 'DDD')?.name, 'DDD');
        assert.deepEqual(view.domains.map((domain) => domain.id), ['ACCESS', 'MONEY', 'PERSONAL_DATA', 'TIME']);
        // Every playbook is on the page: as a kind, as a kind of the notes ledger, or as a check.
        assert.equal(new Set([...view.kinds.map((kind) => kind.mode), 'NOTES_TO_PUNCHLIST', 'NOTES_REVIEW', ...view.checks.map((check) => check.mode)]).size, 14);
        // A remediation can't prove its fix without the adapter, so the page says so before a run that changes code.
        assert.match(view.kinds.find((kind) => kind.id === 'feature')?.warning ?? '', /requirementTests/);
        assert.equal(view.kinds.find((kind) => kind.id === 'spec')?.warning, null);
        assert.equal((startView(repository(requirementTests)) as typeof view).kinds.find((kind) => kind.id === 'feature')?.warning, null);
    });

    it('previews a run and writes nothing, then starts it, and leaves nothing when the run can\'t start', () => {
        const root = repository();
        const started: string[][] = [];
        const start = (_: string, args: string[]): number => { started.push(args); return process.pid; };
        let refusals: string[] = [];
        const check = (): string[] => refusals;
        const plans = join(repositoryStateDirectory(root), 'plans');
        const body = { kind: 'bug-fix', subject: 'A void cancels each queued notice of the invoice.', brief: 'After a void, the notice still goes out.' };

        const preview = startWork(root, { ...body, preview: true }, start, check);

        assert.equal(preview.ok, true);
        assert.deepEqual(preview.plan, { id: 'void-cancels-each-queued-notice-of-the', title: 'A void cancels each queued notice of the invoice', branch: 'bugfix/void-cancels-each-queued-notice-of-the', base: 'develop', output: null, after: 'hold' });
        assert.equal(preview.tasks.length, 3);
        assert.equal(existsSync(plans), false);

        const empty = startWork(root, { kind: 'bug-fix', preview: true }, start, check);

        assert.deepEqual([empty.ok, empty.plan, empty.lines.length, empty.tasks.length], [false, null, 2, 3]);

        refusals = ['develop doesn\'t exist; create it from main first'];
        const refused = startWork(root, body, start, check);

        assert.equal(refused.ok, false);
        assert.deepEqual(refused.lines, ['The run of void-cancels-each-queued-notice-of-the can\'t start, and nothing changed:', '- develop doesn\'t exist; create it from main first']);
        assert.equal(existsSync(join(plans, 'void-cancels-each-queued-notice-of-the')), false);
        assert.deepEqual(started, []);

        refusals = [];
        writeFileSync(join(root, 'draft.txt'), 'not committed');
        assert.match(startWork(root, body, start, check).lines[0] ?? '', /^The run can't start now, because the working tree has changes that are not committed: draft\.txt/);
        assert.equal(existsSync(join(plans, 'void-cancels-each-queued-notice-of-the')), false);
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':memo: Add a draft');

        const done = startWork(root, body, start, check);
        const file = join(plans, 'void-cancels-each-queued-notice-of-the', 'void-cancels-each-queued-notice-of-the.json');

        assert.deepEqual([done.ok, done.lines], [true, ['The run of void-cancels-each-queued-notice-of-the is starting; the page shows it when its first task begins.']]);
        assert.deepEqual(started, [['run', file]]);
        assert.equal((JSON.parse(readFileSync(file, 'utf8')) as PunchList).tasks[0]?.mode, 'BUG_FIX');
        assert.deepEqual([startStatus(root)?.status, startStatus(root)?.plan], ['starting', 'void-cancels-each-queued-notice-of-the']);
        assert.equal(startWork(root, { kind: 'bug-fix' }, start, check).ok, false);
    });
});

describe('lad start', () => {
    async function lad(root: string, ...args: string[]): Promise<{ code: number; out: string; error: string; ran: string[][] }> {
        const out: string[] = [];
        const error: string[] = [];
        const ran: string[][] = [];
        const code = await startCommand([...args, '--repo', root], (text) => out.push(text), (runArgs) => { ran.push(runArgs); return 0; }, (text) => error.push(text));

        return { code, out: out.join(''), error: error.join(''), ran };
    }

    it('lists the kinds of work when it gets none', async () => {
        const listed = await lad(repository());

        assert.equal(listed.code, 0);
        assert.match(listed.out, /^The kinds of work that lad start writes a punch list for:\n {2}spec {11}Write a spec\. /);
        assert.match(listed.out, /\n {2}bug-fix {8}Fix a bug\. Give what should happen, and what happens now\.\n/);
        assert.match(listed.out, /--output takes change or plan for schema-change, and findings or report for audit/);
    });

    it('writes the punch list and starts nothing with --no-run', async () => {
        const root = repository();
        const made = await lad(root, 'audit', 'The', 'invoice', 'void', 'flow', '--lens', 'security', '--lens', 'test-proof', '--path', 'app/Billing', '--brief', 'Each void needs a manager.', '--no-run');

        assert.equal(made.code, 0);
        assert.deepEqual(made.ran, []);
        assert.match(made.out, /^Audit The invoice void flow\n {2}No branch: the run changes no file, so it works on develop\.\n {2}1\. Audit the surface {2}AUDIT, openai-gpt-6\.2-astra at high\nWrote .*\/plans\/audit-invoice-void-flow\/audit-invoice-void-flow\.json\.\nRun it with: lad run /);

        const file = join(repositoryStateDirectory(root), 'plans/audit-invoice-void-flow/audit-invoice-void-flow.json');

        assert.deepEqual((JSON.parse(readFileSync(file, 'utf8')) as PunchList).tasks[0]?.lenses, ['SECURITY', 'TEST_PROOF']);
    });

    it('refuses a request with a problem, and changes nothing', async () => {
        const root = repository();
        const unknown = await lad(root, 'poem', 'A sonnet');
        const empty = await lad(root, 'bug-fix', 'A void cancels each queued notice');
        const both = await lad(root, 'bug-fix', 'x', '--brief', 'a', '--brief-file', 'b');

        assert.equal(unknown.code, 1);
        assert.match(unknown.error, /^Unknown kind of work "poem"/);
        assert.equal(empty.code, 1);
        assert.match(empty.error, /^lad start can't write the punch list, and nothing changed:\n- Fill in "What happens now"\.\n$/);
        assert.match(both.error, /^Give --brief or --brief-file, not both\./);
        assert.equal(existsSync(join(repositoryStateDirectory(root), 'plans')), false);
    });
});

describe('a task\'s checks', () => {
    it('run a command one time when a check repeats a command of the done gate', () => {
        const root = repository({ gate: ['npm test', 'npm run check'] });
        const config = loadRepositoryConfig(root);
        const plan = planned(root, requests[3]!);

        assert.deepEqual(plan.punchList.tasks[0]?.checks, ['npm test', 'npm run check']);
        assert.deepEqual(taskChecks(plan.punchList, plan.punchList.tasks[0]!, config), ['npm test', 'npm run check']);
        assert.deepEqual(taskChecks(plan.punchList, { ...plan.punchList.tasks[0]!, checks: ['npm test', 'npm run lint'] }, config), ['npm test', 'npm run check', 'npm run lint']);
    });
});
