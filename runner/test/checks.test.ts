import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { findingCommitProblem, findingIdsIn, isPathPattern, matchesPathPattern, proofError, proofOutcome, requirementCommand, untaggedRequirements, verifyTask } from '../src/checks.ts';
import { proofText } from '../src/report.ts';
import { commitStyleProblem } from '../src/commits.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { criticalComposerAdvisories } from '../src/dependencies.ts';
import { codexCommand, parseFinalMessage, unwrapShell } from '../src/drivers/codex.ts';
import type { TurnRequest } from '../src/drivers/driver.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { effortProblem, findProfile, profileIds, unrunnableReason } from '../src/profiles.ts';
import { defaultRiskBar } from '../src/risk.ts';
import type { PunchList, Task } from '../src/punch-list.ts';
import type { TaskResult } from '../src/result.ts';
import type { TaskRun } from '../src/state.ts';

describe('commit style', () => {
    it('accepts a gitmoji shortcode and a capitalized sentence', () => {
        assert.equal(commitStyleProblem(':sparkles: Add the invoice void form', ''), null);
    });

    it('names what is wrong', () => {
        assert.equal(commitStyleProblem('Add the form', ''), 'the subject must be a gitmoji shortcode, one space, then a sentence');
        assert.equal(commitStyleProblem(':sparkle: Add the form', ''), ':sparkle: is not a gitmoji shortcode');
        assert.equal(commitStyleProblem(':sparkles: add the form', ''), 'the sentence after the shortcode must start with a capital letter');
        assert.equal(commitStyleProblem(':sparkles: Add the form.', ''), 'the subject must not end with a period');
        assert.equal(commitStyleProblem(':sparkles: Add the form', 'Co-Authored-By: Someone <a@b.c>'), 'the message carries an attribution trailer');
    });
});

describe('scope', () => {
    it('matches directories, exact paths, and globs', () => {
        assert.ok(matchesPathPattern('app/Domain/Billing', 'app/Domain/Billing/Invoice.php'));
        assert.ok(matchesPathPattern('app/Domain/Billing/', 'app/Domain/Billing/Invoice.php'));
        assert.ok(!matchesPathPattern('app/Domain/Billing', 'app/Domain/BillingExtra/Invoice.php'));
        assert.ok(matchesPathPattern('tests/**/*Test.php', 'tests/Feature/Billing/InvoiceTest.php'));
        assert.ok(matchesPathPattern('resources/views/*.blade.php', 'resources/views/welcome.blade.php'));
        assert.ok(!matchesPathPattern('resources/views/*.blade.php', 'resources/views/livewire/shift.blade.php'));
    });
});

describe('requirement tags', () => {
    it('finds the requirements no test is tagged with', () => {
        const root = mkdtempSync(join(tmpdir(), 'ladstack-tags-'));
        mkdirSync(join(root, 'tests/Feature'), { recursive: true });
        writeFileSync(join(root, 'tests/Feature/InvoiceTest.php'), "<?php\n\ntest('voids an invoice', function () {})->group('R-1', 'R-12');\n");

        const settings = { paths: ['tests'], tag: 'group\\([^)]*[\'"]{id}[\'"]', run: 'php artisan test --group={ids}' };

        assert.deepEqual(untaggedRequirements(root, ['R-1', 'R-12', 'R-2'], settings), ['R-2']);
    });
});

describe('scope entries', () => {
    it('are paths when they look like one or name something in the repository, and text otherwise', () => {
        const root = mkdtempSync(join(tmpdir(), 'ladstack-scope-'));

        mkdirSync(join(root, 'app'));
        writeFileSync(join(root, 'Makefile'), '');

        // A top-level directory with no slash: read as text, it would drop out of the scope and make the scope narrower.
        assert.equal(isPathPattern('app', root), true);
        assert.equal(isPathPattern('Makefile', root), true);
        assert.equal(isPathPattern('tests/', root), true);
        assert.equal(isPathPattern('README.md', root), true);
        assert.equal(isPathPattern('src/**/*.php', root), true);
        assert.equal(isPathPattern('billing', root), false);
        assert.equal(isPathPattern('the checkout page', root), false);
    });
});

describe('profiles', () => {
    it('can run every profile that has a model ID and a driver', () => {
        const runnable = profileIds().filter((id) => unrunnableReason(findProfile(id)!) === null);

        assert.deepEqual(runnable, [
            'anthropic-opus-5.5', 'anthropic-fable-5.1', 'anthropic-fable-5.2', 'openai-gpt-6-astra', 'openai-gpt-6.2-astra', 'openai-gpt-6.2-sol',
            'google-gemini-4-hydrogen', 'google-gemini-4-neon', 'google-gemini-4-carbon',
        ]);
        assert.deepEqual(findProfile('anthropic-fable-5.2'), { id: 'anthropic-fable-5.2', vendor: 'anthropic', runtime: 'claude', model: 'claude-fable-5-2', effort: 'high', efforts: ['high', 'xhigh', 'max'] });
        assert.equal(findProfile('openai-gpt-6.2-astra')?.model, 'gpt-6.2-astra');
        assert.equal(findProfile('openai-gpt-6.2-sol')?.model, 'gpt-6.2-sol');
    });
});

describe('effort', () => {
    it('is never below high, and never left to the default of the runtime', () => {
        for (const id of profileIds()) {
            assert.equal(effortProblem(findProfile(id)?.effort), null, id);
        }

        assert.equal(effortProblem('high'), null);
        assert.equal(effortProblem('xhigh'), null);
        assert.equal(effortProblem('medium'), 'has effort "medium"; no profile runs below high');
        assert.equal(effortProblem('low'), 'has effort "low"; no profile runs below high');
        assert.equal(effortProblem(null), 'must name its effort; the runtime default can be below high');
    });
});

describe('codex output', () => {
    it('shows the command inside the login shell', () => {
        assert.equal(unwrapShell("/bin/bash -lc 'php artisan test'"), 'php artisan test');
        assert.equal(unwrapShell('git status'), 'git status');
    });

    it('reads the final message as the structured result', () => {
        assert.deepEqual(parseFinalMessage('{"status":"done"}'), { status: 'done' });
        assert.deepEqual(parseFinalMessage('```json\n{"status":"done"}\n```'), { status: 'done' });
        assert.equal(parseFinalMessage('Done!'), null);
    });
});

describe('writable roots', () => {
    const repository = (config: Record<string, unknown>): string => {
        const root = mkdtempSync(join(tmpdir(), 'ladstack-config-'));
        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['lando gate'], defaultProfile: 'anthropic-opus-5.5', ...config }));

        return root;
    };

    it('expands ~/ to the home directory', () => {
        assert.deepEqual(loadRepositoryConfig(repository({ writableRoots: ['~/.lando', '/srv/cache'] })).writableRoots, [join(homedir(), '.lando'), '/srv/cache']);
        assert.deepEqual(loadRepositoryConfig(repository({})).writableRoots, []);
    });

    it('refuses relative paths', () => {
        assert.throws(() => loadRepositoryConfig(repository({ writableRoots: ['.lando'] })), /writableRoots must be a list of absolute paths/);
    });

    it('reach the Codex sandbox', () => {
        const request = (writableDirectories: string[]): TurnRequest => ({
            cwd: '/repo', message: '', sessionId: null, profile: findProfile('openai-gpt-6-astra')!, effort: 'xhigh', subagentModel: 'gpt-6.2-sol', subagentEffort: 'high', schema: {}, readDirectories: [],
            writableDirectories, caps: { memoryMax: '24G', cpuQuota: '1600%' }, feed: () => {}, transcript: () => {},
        });

        assert.ok(codexCommand(request(['/home/me/.lando']), '/tmp/result.schema.json').includes('sandbox_workspace_write.writable_roots=["/repo/.git","/home/me/.lando"]'));
        assert.ok(codexCommand(request([]), '/tmp/result.schema.json').includes('sandbox_workspace_write.writable_roots=["/repo/.git"]'));
    });
});

describe('one commit per fixed finding', () => {
    const finding = (id: string, fixed = true) => ({
        id, proofTest: null, lens: 'EXECUTION_PATH' as const, severity: 'low' as const, confidence: 'confirmed' as const, title: id, location: 'a.ts:1', fixed,
    });
    const commit = (subject: string, body = '') => ({ sha: 'abcdef1234567890', subject, body });

    it('finds an ID only as a whole word', () => {
        assert.deepEqual(findingIdsIn('Fix F-1, and see F-10', ['F-1', 'F-10', 'F-2']), ['F-1', 'F-10']);
        assert.deepEqual(findingIdsIn('Fix XF-1 and F-12', ['F-1']), []);
        assert.deepEqual(findingIdsIn('Fix AU-R2 (AU-R2a is later)', ['AU-R2']), ['AU-R2']);
        assert.deepEqual(findingIdsIn('Fix F-1-extra only', ['F-1', 'F-1-extra']), ['F-1-extra'], 'trailing hyphen must not let F-1 match F-1-extra (AU-44)');
        assert.deepEqual(findingIdsIn('Fix F-1.extra only', ['F-1', 'F-1.extra']), ['F-1.extra'], 'dotted suffix must not let F-1 match F-1.extra (AU-44)');
        assert.deepEqual(findingIdsIn('Fix F-1.extra only', ['F-1']), [], 'F-1 must not match inside F-1.extra even when F-1.extra is absent from ids');
        assert.deepEqual(findingIdsIn('Fixes F-1. And see F-2.', ['F-1', 'F-2']), ['F-1', 'F-2'], 'sentence-ending period still matches standalone F-1 and F-2');
        assert.deepEqual(findingIdsIn('Fix F-1 and F-1.extra', ['F-1', 'F-1.extra']), ['F-1', 'F-1.extra'], 'combined mention of both F-1 and F-1.extra matches both');
    });

    it('accepts one commit for each fixed finding, plus commits that name none', () => {
        assert.equal(findingCommitProblem([finding('F-1'), finding('F-2'), finding('F-3', false)], [commit(':bug: Fix F-1'), commit(':bug: Fix the count', 'Fixes F-2.'), commit(':memo: Note the rest, F-3')], 'start'), null);
        assert.equal(findingCommitProblem([finding('F-1', false)], [commit(':bug: Fix everything')], 'start'), null);
        assert.equal(findingCommitProblem([finding('F-1'), finding('F-1-extra')], [commit(':bug: Fix F-1'), commit(':bug: Fix F-1-extra')], 'start'), null);
        assert.equal(findingCommitProblem([finding('F-1'), finding('F-1.extra')], [commit(':bug: Fix F-1'), commit(':bug: Fix F-1.extra')], 'start'), null, 'valid singleton commits for F-1 and F-1.extra must pass (AU-44)');
        assert.match(findingCommitProblem([finding('F-1'), finding('F-1.extra')], [commit(':bug: Fix F-1 and F-1.extra')], 'start') ?? '', /names F-1, F-1\.extra/, 'combined commit naming both F-1 and F-1.extra must fail');
        assert.match(findingCommitProblem([finding('')], [commit(':bug: Fix unnamed')], 'start') ?? '', /nonblank canonical ID/i, 'empty fixed finding ID must be rejected (AU-44)');
    });

    it('names a combined commit and each fixed finding with no commit of its own, and says how to split them', () => {
        const problem = findingCommitProblem([finding('F-1'), finding('F-2'), finding('F-3')], [commit(':bug: Fix guest book findings F-1 through F-2'), commit(':bug: Fix F-3')], '522fe79905b1db0b2e2a');

        assert.match(problem ?? '', /commit abcdef12 ":bug: Fix guest book findings F-1 through F-2" names F-1, F-2; F-1, F-2 have no commit of their own/);
        assert.match(problem ?? '', /run `git reset --soft 522fe79905b1`/);
        assert.match(findingCommitProblem([finding('F-1')], [commit(':bug: Fix the greeting')], 'start') ?? '', /F-1 has no commit of its own/);
    });
});

describe('frozen paths and proof tests', () => {
    const repository = (config: Record<string, unknown>): string => {
        const root = mkdtempSync(join(tmpdir(), 'ladstack-config-'));
        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['lando gate'], defaultProfile: 'anthropic-opus-5.5', ...config }));

        return root;
    };
    const requirementTests = { paths: ['tests'], tag: '{id}', run: 'lando artisan test --group={ids}' };

    it('always freezes ladstack.json, which names the checks', () => {
        assert.deepEqual(loadRepositoryConfig(repository({})).frozen, ['ladstack.json']);
        assert.deepEqual(loadRepositoryConfig(repository({ frozen: ['phpunit.xml', 'ladstack.json'] })).frozen, ['ladstack.json', 'phpunit.xml']);
        assert.throws(() => loadRepositoryConfig(repository({ frozen: 'phpunit.xml' })), /frozen must be a list of path patterns/);
    });

    it('needs {test} in the command that runs one test', () => {
        assert.throws(() => loadRepositoryConfig(repository({ requirementTests: { ...requirementTests, runOne: 'lando artisan test' } })), /runOne must contain \{test\}/);
        assert.equal(loadRepositoryConfig(repository({ requirementTests: { ...requirementTests, runOne: 'lando artisan test --filter={test}' } })).requirementTests?.runOne, 'lando artisan test --filter={test}');
    });

    it('names the requirement IDs in the way the test runner reads them', () => {
        assert.equal(requirementCommand('lando test --group={ids}', ['R-1', 'R-2']), 'lando test --group=R-1,R-2');
        assert.equal(requirementCommand('node --test --test-name-pattern="{idsPattern}"', ['R-1', 'R-2']), 'node --test --test-name-pattern="R-1|R-2"');
        assert.equal(requirementCommand('lando test {ids:--group=} --compact', ['AU-H1', 'AU-H2']), "lando test --group='AU-H1' --group='AU-H2' --compact");
    });

    it('reads a test run as failed, error, passed, or unclear', () => {
        const failed = '<testsuite><testcase name="it refuses a blank name"><failure type="AssertionFailedError">Failed asserting that two strings are equal.</failure></testcase></testsuite>';
        const stopped = '<testsuite errors="1" failures="0"><testcase name="it refuses a blank name"><error type="Error">Class "App\\Guestbook" not found</error></testcase></testsuite>';

        assert.equal(proofOutcome(0, failed), 'passed');
        assert.equal(proofOutcome(1, failed), 'failed');
        assert.equal(proofOutcome(2, stopped), 'error');
        assert.equal(proofOutcome(255, ''), 'error');
        assert.equal(proofOutcome(1, null), 'unclear');
    });

    describe('an error on the start commit', () => {
        /** A PHPUnit report: the exception's class in type, and the test's name followed by the message in the text. */
        const phpunit = (type: string, message: string): string => {
            const name = 'it continues the run when one series fails';

            return `<testsuite errors="1"><testcase name="${name}" file="tests/Feature/InvoiceNumberTest.php"><error type="${type}">${name}${message}\n\n/app/tests/Feature/InvoiceNumberTest.php:42</error></testcase></testsuite>`;
        };

        it('is missing code when the test calls a class, method, or function that did not exist yet', () => {
            assert.deepEqual(proofError(phpunit('Error', 'Class &quot;App\\Guestbook&quot; not found')), { kind: 'missing-code', message: 'Error: Class "App\\Guestbook" not found' });
            assert.equal(proofError(phpunit('Error', 'Call to undefined method App\\Domain\\Shift::resolvedOn()'))?.kind, 'missing-code');
            assert.equal(proofError(phpunit('Error', 'Unknown named parameter $heldBack'))?.kind, 'missing-code');
            assert.equal(proofError(phpunit('ArgumentCountError', 'Too few arguments to function App\\InvoiceNumber::__construct(), 3 passed'))?.kind, 'missing-code');
            assert.equal(proofError(phpunit('Illuminate\\Database\\QueryException', 'SQLSTATE[HY000]: General error: 1 no such column: voided_at'))?.kind, 'missing-code');
        });

        // Review tests have stopped this way, and the exception was the defect itself.
        it('is raised when the code under test threw', () => {
            assert.deepEqual(proofError(phpunit('RuntimeException', 'The invoice total is negative.')), { kind: 'raised', message: 'RuntimeException: The invoice total is negative.' });
            assert.equal(proofError(phpunit('InvalidArgumentException', 'The local time 02:30 does not exist on 2027-03-14 in America/Denver.'))?.kind, 'raised');
        });

        it('reads a message attribute and a self-closing error, and is null when no test has an error', () => {
            assert.deepEqual(proofError('<testcase name="t"><error message="TypeError: x.total is not a function" type="TypeError"/></testcase>'), { kind: 'missing-code', message: 'TypeError: TypeError: x.total is not a function' });
            assert.equal(proofError('<testcase name="t"><failure type="AssertionError">no</failure></testcase>'), null);
            assert.equal(proofError(''), null);
        });

        it('is explained in the scorecard', () => {
            assert.match(proofText({ subject: 'requirement', id: 'AU-R10', onStartCommit: 'error', error: { kind: 'raised', message: 'RuntimeException: The invoice total is negative.' } }), /exception from the code under test \(RuntimeException: The invoice total is negative\.\); this shows the defect only if/);
            assert.match(proofText({ subject: 'requirement', id: 'AU-L16', onStartCommit: 'error', error: { kind: 'missing-code', message: 'Error: Class "X" not found' } }), /did not exist yet .* shows nothing either way/);
            assert.equal(proofText({ subject: 'requirement', id: 'R-1', onStartCommit: 'error' }), 'stopped with an error, so the test shows nothing either way');
        });
    });
});

describe('audits', () => {
    it('reads critical advisories from composer audit, after any wrapper noise', () => {
        const output = 'Lando says hi\n{"advisories":{"acme/lib":[{"severity":"critical","title":"RCE"},{"severity":"low","title":"Minor"}]}}';

        assert.deepEqual(criticalComposerAdvisories(output), ['acme/lib: RCE']);
    });

    it('distinguishes audit failure from clean Composer output [pl-0:R-5]', async () => {
        // Legacy criticalComposerAdvisories fails closed on malformed, truncated, or invalid output (AU-30).
        assert.throws(() => criticalComposerAdvisories('{"advisories":'), /malformed JSON/);
        assert.throws(() => criticalComposerAdvisories('no json at all'), /did not contain a JSON object/);
        assert.throws(() => criticalComposerAdvisories('{"error":"network timeout"}'), /missing required "advisories"/);
        assert.throws(() => criticalComposerAdvisories('{"advisories":{"acme/lib":[{"severity":"urgent","title":"Unknown"}]}}'), /unrecognized severity/);

        // Live verifyTask Composer audit handling: clean & advisory pass, critical fails, and outages return unavailableHold (AU-30).
        const execGit = (cwd: string, ...args: string[]): string => {
            const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
            assert.equal(res.status, 0, res.stderr);

            return res.stdout.trim();
        };
        const root = mkdtempSync(join(tmpdir(), 'ladstack-r5-composer-'));

        execGit(root, 'init', '--quiet', '--initial-branch=feature/composer');
        execGit(root, 'config', 'user.email', 'test@example.com');
        execGit(root, 'config', 'user.name', 'Test');
        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
        writeFileSync(join(root, 'composer.lock'), '{"packages":[]}\n');
        execGit(root, 'add', '--all');
        execGit(root, 'commit', '--quiet', '-m', ':tada: Base');

        const startCommit = execGit(root, 'rev-parse', 'HEAD');

        writeFileSync(join(root, 'composer.lock'), '{"packages":[{"name":"acme/lib"}]}\n');
        execGit(root, 'add', '--all');
        execGit(root, 'commit', '--quiet', '-m', ':package: Update composer lock');

        const task: Task = {
            id: 'deps', title: 'Deps', mode: 'FEATURE_IMPLEMENTATION', goal: 'Updated.', allowed: 'code',
            steps: ['Update.'], outcomes: ['Updated.'], checks: ['true'],
        };
        const list: PunchList = { schemaVersion: 1, id: 'p', kind: 'feature', title: 'P', goal: 'G', authority: [], tasks: [task] };
        const baseResult: TaskResult = {
            status: 'done', summary: 'Updated.', questions: [], guidanceUsed: [],
            steps: Array.from({ length: playbookStepCount('FEATURE_IMPLEMENTATION') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'ok' })),
            findings: [], notes: [], dependenciesAdded: [], commitMessage: null, noChange: null,
        };
        const baseConfig = {
            base: 'develop', wrapper: null, ownerAnswers: 'docs/owner-answers.md', gate: ['true'], defaultProfile: 'anthropic-opus-5.5', frozen: ['ladstack.json'],
            requirementTests: null, audits: { composer: 'composer audit --format=json', npm: null }, writableRoots: [], caps: { memoryMax: '4G', cpuQuota: '400%' },
            punchListDirectory: 'docs/punchlists', specDirectory: 'docs/specs', auditDirectory: 'docs/audits', settings: {}, risk: defaultRiskBar,
        };
        const runAuditCase = (outcome: { exitCode: number; stdout: string; stderr?: string; truncated?: boolean; timedOut?: boolean }) => verifyTask({
            git: new Git(root), root, config: baseConfig, punchList: list, task,
            run: { id: 'deps', startCommit, approvedPackages: [] } as unknown as TaskRun,
            result: baseResult, log: () => {},
            runCommand: async (command) => (command.startsWith('composer audit')
                ? { exitCode: outcome.exitCode, output: `${outcome.stderr ?? ''}${outcome.stdout}`, stdout: outcome.stdout, stderr: outcome.stderr ?? '', truncated: outcome.truncated ?? false, signal: null, timedOut: outcome.timedOut ?? false, invocationId: 'audit-1' }
                : { exitCode: 0, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'check-1' }),
        });

        // Clean + noisy wrapper stderr -> passes.
        const cleanVerdict = await runAuditCase({ exitCode: 0, stdout: '{"advisories":{},"abandoned":{}}', stderr: 'Lando says hi!\n' });

        assert.deepEqual(cleanVerdict.failures, []);
        assert.equal(cleanVerdict.unavailableHold, undefined);

        // Low advisory (exit 1) -> passes (logged as advisory, not blocked).
        const lowVerdict = await runAuditCase({ exitCode: 1, stdout: '{"advisories":{"acme/lib":[{"severity":"low","title":"Minor"}]}}' });

        assert.deepEqual(lowVerdict.failures, []);
        assert.equal(lowVerdict.unavailableHold, undefined);

        // Abandoned (exit 2) -> passes as advisory.
        const abandonedVerdict = await runAuditCase({ exitCode: 2, stdout: '{"advisories":{},"abandoned":{"old/pkg":"new/pkg"}}' });

        assert.deepEqual(abandonedVerdict.failures, []);
        assert.equal(abandonedVerdict.unavailableHold, undefined);

        // Critical advisory (exit 1) -> blocked (verification failure).
        const critVerdict = await runAuditCase({ exitCode: 1, stdout: '{"advisories":{"acme/lib":[{"severity":"critical","title":"RCE"}]}}' });

        assert.ok(critVerdict.failures.some((f) => f.includes('acme/lib: RCE')));
        assert.equal(critVerdict.unavailableHold, undefined);

        // Outages (malformed JSON, truncated stdout, invalid severity, contradictory exit, timeout) -> typed unavailableHold with 0 failures!
        for (const [label, outage] of [
            ['malformed JSON', { exitCode: 0, stdout: '{"advisories":' }],
            ['truncated stdout', { exitCode: 0, stdout: '{"advisories":{}}', truncated: true }],
            ['invalid severity', { exitCode: 1, stdout: '{"advisories":{"acme/lib":[{"severity":"urgent","title":"x"}]}}' }],
            ['contradictory exit', { exitCode: 0, stdout: '{"advisories":{"a/b":[{"severity":"low","title":"x"}]}}' }],
            ['timeout', { exitCode: 124, stdout: '', timedOut: true }],
        ] as const) {
            const verdict = await runAuditCase(outage);

            assert.deepEqual(verdict.failures, [], `${label} must not be converted into an agent repair failure`);
            assert.match(verdict.unavailableHold ?? '', /audit unavailable/, `${label} must return a typed unavailableHold`);
        }
    });

    it('rejects cheap failures before approval or full gate [pl-0:R-5]', async () => {
        const execGit = (cwd: string, ...args: string[]): string => {
            const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
            assert.equal(res.status, 0, res.stderr);

            return res.stdout.trim();
        };
        const makeRepo = (mutate: (root: string) => {
            task?: Partial<Task>;
            result?: Partial<TaskResult>;
            openNotes?: { id: string; text: string; status: 'open' }[];
            addUnplanned?: boolean;
            commitMsg?: string;
            leaveDirty?: boolean;
            skipCommit?: boolean;
            extraCommits?: { file: string; content: string; msg: string }[];
            renameFrozen?: boolean;
            requirementTests?: { paths: string[]; tag: string; run: string; runOne?: string; report?: string } | null;
        }) => {
            const root = mkdtempSync(join(tmpdir(), 'ladstack-r5-fastfail-'));

            execGit(root, 'init', '--quiet', '--initial-branch=feature/test');
            execGit(root, 'config', 'user.email', 'test@example.com');
            execGit(root, 'config', 'user.name', 'Test');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['expensive-gate'], defaultProfile: 'anthropic-opus-5.5' }));
            writeFileSync(join(root, '.gitignore'), 'report.xml\n');
            writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', dependencies: {} }));
            mkdirSync(join(root, 'src'), { recursive: true });
            mkdirSync(join(root, 'test'), { recursive: true });
            writeFileSync(join(root, 'src', 'app.ts'), 'export const x = 1;\n');
            writeFileSync(join(root, 'test', 'app.test.ts'), '// [R-1]\n');
            execGit(root, 'add', '--all');
            execGit(root, 'commit', '--quiet', '-m', ':tada: Base');

            const startCommit = execGit(root, 'rev-parse', 'HEAD');
            const cfg = mutate(root);

            if (cfg.addUnplanned !== false) {
                writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { 'unplanned-pkg': '1.0.0' } }));
            }

            if (cfg.renameFrozen === true) {
                execGit(root, 'mv', 'ladstack.json', 'ladstack-moved.json');
                execGit(root, 'add', '--all');
                execGit(root, 'commit', '--quiet', '-m', ':truck: Move frozen config');
            } else if (cfg.extraCommits !== undefined) {
                for (const c of cfg.extraCommits) {
                    writeFileSync(join(root, c.file), c.content);
                    execGit(root, 'add', '--all');
                    execGit(root, 'commit', '--quiet', '-m', c.msg);
                }
            } else if (cfg.skipCommit === true) {
                // No commits added (e.g. noChange / read-only).
            } else if (!cfg.leaveDirty) {
                writeFileSync(join(root, 'src', 'app.ts'), 'export const x = 2;\n');
                execGit(root, 'add', '--all');
                execGit(root, 'commit', '--quiet', '-m', cfg.commitMsg ?? ':sparkles: Update app');
            } else {
                writeFileSync(join(root, 'src', 'dirty.ts'), 'dirty\n');
            }

            const mode = cfg.task?.mode ?? 'FEATURE_IMPLEMENTATION';
            const stepCount = playbookStepCount(mode);
            const task: Task = {
                id: 'work', title: 'Work', mode, goal: 'Done.', allowed: 'code',
                steps: ['Work.'], outcomes: ['Done.'], checks: ['focused-check'],
                ...cfg.task,
            };
            const list: PunchList = {
                schemaVersion: 1, id: 'p', kind: 'feature', title: 'P', goal: 'G', authority: [], tasks: [task],
            };
            const baseResult: TaskResult = {
                status: 'done',
                summary: 'Done.',
                questions: [],
                guidanceUsed: [{ file: 'principles/01-test.md', why: 'Followed rule.' }],
                steps: Array.from({ length: stepCount }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'ok' })),
                findings: [],
                notes: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: null,
                ...cfg.result,
            };
            const spyCommands: string[] = [];
            const defaultReqTests = cfg.task?.covers
                ? { paths: ['test'], tag: '\\[{id}\\]', run: 'run-req-{ids}', runOne: 'node --test --test-name-pattern={test}', report: 'report.xml' }
                : null;
            const config = {
                base: 'develop', wrapper: null, ownerAnswers: 'docs/owner-answers.md', gate: ['expensive-gate'], defaultProfile: 'anthropic-opus-5.5', frozen: ['ladstack.json'],
                requirementTests: cfg.requirementTests !== undefined ? cfg.requirementTests : defaultReqTests,
                audits: { composer: null, npm: null }, writableRoots: [], caps: { memoryMax: '4G', cpuQuota: '400%' },
                punchListDirectory: 'docs/punchlists', specDirectory: 'docs/specs', auditDirectory: 'docs/audits', settings: {}, risk: defaultRiskBar,
            };

            return {
                root,
                spyCommands,
                run: (customCmd?: (command: string, cwd: string) => { exitCode: number; output?: string }) => verifyTask({
                    git: new Git(root), root, config, punchList: list, task,
                    run: { id: 'work', startCommit, approvedPackages: [] } as unknown as TaskRun,
                    result: baseResult,
                    log: () => {},
                    openNotes: cfg.openNotes?.map((n) => ({
                        id: n.id, text: n.text, status: 'open' as const, at: '2026-01-01T00:00:00Z',
                        agent: 'main', type: 'question' as const, file: null, line: null, reason: null, closedAt: null,
                    })),
                    runCommand: async (command, cwd) => {
                        spyCommands.push(command);
                        const custom = customCmd?.(command, cwd);

                        return {
                            exitCode: custom?.exitCode ?? 0,
                            output: custom?.output ?? '',
                            stdout: custom?.output ?? '',
                            stderr: '',
                            truncated: false,
                            signal: null,
                            timedOut: false,
                            invocationId: 'spy',
                        };
                    },
                }),
            };
        };

        // Combined finding commit MUST be rejected even when each finding also has a singleton commit!
        const combinedWithSingletons = findingCommitProblem(
            [
                { id: 'F-1', proofTest: null, lens: 'EXECUTION_PATH', severity: 'low', confidence: 'confirmed', title: 'F-1', location: 'a.ts:1', fixed: true },
                { id: 'F-2', proofTest: null, lens: 'EXECUTION_PATH', severity: 'low', confidence: 'confirmed', title: 'F-2', location: 'b.ts:1', fixed: true },
            ],
            [
                { sha: '111111111111', subject: ':bug: Fix F-1 and F-2 together', body: '' },
                { sha: '222222222222', subject: ':bug: Fix F-1', body: '' },
                { sha: '333333333333', subject: ':bug: Fix F-2', body: '' },
            ],
            'aaaaaaaaaaaa',
        );

        assert.match(combinedWithSingletons ?? '', /names F-1, F-2/, 'combined commit must be rejected even when singletons exist');

        // Parameterized cheap failures — every one MUST return failures with ZERO approval prompts and ZERO gate/check calls!
        const cases: [string, RegExp, Parameters<typeof makeRepo>[0]][] = [
            ['malformed steps', /result\.steps/, () => ({ result: { steps: [] } })],
            ['open note', /still open/, () => ({ openNotes: [{ id: 'n1', text: 'open question', status: 'open' }] })],
            ['untagged requirement', /no test is tagged/, () => ({ task: { covers: ['R-99'] } })],
            ['out-of-scope file', /outside inScope/, () => ({ task: { inScope: ['docs/'] } })],
            ['frozen file', /frozen: ladstack\.json/, (root) => { writeFileSync(join(root, 'ladstack.json'), '{"gate":["true"],"defaultProfile":"anthropic-opus-5.5"}\n'); return {}; }],
            ['renamed frozen file (AU-32)', /frozen: ladstack\.json/, () => ({ renameFrozen: true })],
            ['bad commit style', /gitmoji/, () => ({ commitMsg: 'bad commit message without gitmoji.' })],
            ['combined finding commit with singletons', /names F-1, F-2/, () => ({
                task: { mode: 'REVIEW_AND_FIX' },
                result: {
                    findings: [
                        { id: 'F-1', proofTest: 'f1', lens: 'EXECUTION_PATH', severity: 'low', confidence: 'confirmed', title: 'F-1', location: 'src/app.ts:1', fixed: true },
                        { id: 'F-2', proofTest: 'f2', lens: 'EXECUTION_PATH', severity: 'low', confidence: 'confirmed', title: 'F-2', location: 'src/app.ts:2', fixed: true },
                    ],
                },
                requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'run-req-{ids}', runOne: 'node --test --test-name-pattern={test}', report: 'report.xml' },
                extraCommits: [
                    { file: 'src/app.ts', content: 'export const x = 2;\n', msg: ':bug: Fix F-1 and F-2' },
                    { file: 'src/app.ts', content: 'export const x = 3;\n', msg: ':bug: Fix F-1' },
                    { file: 'src/app.ts', content: 'export const x = 4;\n', msg: ':bug: Fix F-2' },
                ],
            })],
            ['dirty worktree', /uncommitted changes/, () => ({ leaveDirty: true })],
            ['invalid regex proofTest selector before approval (AU-31)', /not a valid regular expression/, () => ({
                task: { mode: 'REVIEW_AND_FIX' },
                requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'run-req-{ids}', runOne: 'node --test --test-name-pattern={test}', report: 'report.xml' },
                result: {
                    findings: [{ id: 'F-1', proofTest: '[unclosed', lens: 'EXECUTION_PATH', severity: 'low', confidence: 'confirmed', title: 'F-1', location: 'src/app.ts:1', fixed: true }],
                },
                commitMsg: ':bug: Fix F-1',
            })],
            ['empty finding ID on fixed finding (AU-44)', /nonblank canonical ID/i, () => ({
                task: { mode: 'REVIEW_AND_FIX' },
                requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'run-req-{ids}', runOne: 'node --test --test-name-pattern={test}', report: 'report.xml' },
                result: {
                    findings: [{ id: '', proofTest: 'f1', lens: 'EXECUTION_PATH', severity: 'low', confidence: 'confirmed', title: 'Unnamed', location: 'src/app.ts:1', fixed: true }],
                },
            })],
            ['fixed finding without requirementTests adapter (AU-14)', /no requirementTests adapter/, () => ({
                task: { mode: 'REVIEW_AND_FIX' },
                requirementTests: null,
                result: {
                    findings: [{ id: 'F-1', proofTest: 'f1', lens: 'EXECUTION_PATH', severity: 'low', confidence: 'confirmed', title: 'F-1', location: 'src/app.ts:1', fixed: true }],
                },
                commitMsg: ':bug: Fix F-1',
            })],
            ['read-only non-audit claiming fixed (AU-14)', /read-only and fixes nothing/, () => ({
                task: { mode: 'AUDIT', allowed: 'read-only' },
                skipCommit: true,
                addUnplanned: false,
                result: {
                    noChange: 'Audited.',
                    findings: [{ id: 'F-1', proofTest: 'f1', lens: 'EXECUTION_PATH', severity: 'low', confidence: 'confirmed', title: 'F-1', location: 'src/app.ts:1', fixed: true }],
                },
            })],
            ['noChange skipping proveFirst requirement proof (AU-14)', /noChange cannot skip required requirement witnesses/, () => ({
                task: { mode: 'BUG_FIX', covers: ['R-1'] },
                skipCommit: true,
                addUnplanned: false,
                result: { noChange: 'Claimed no change.' },
            })],
            ['read-only task with proveFirst and covers (AU-14)', /read-only yet covers R-1 with proveFirst/, () => ({
                task: { mode: 'AUDIT', allowed: 'read-only', proveFirst: true, covers: ['R-1'] },
                skipCommit: true,
                addUnplanned: false,
                result: { noChange: 'Audited without proof.' },
            })],
        ];

        for (const [label, expectedError, mutate] of cases) {
            const harness = makeRepo(mutate);
            const verdict = await harness.run();

            assert.ok(verdict.failures.length > 0, `${label}: expected failures`);
            assert.match(verdict.failures.join('\n'), expectedError, `${label}: failure must match specific reason`);
            assert.deepEqual(verdict.questions, [], `${label}: must not prompt for dependency approval on cheap failure`);
            assert.deepEqual(verdict.approvals, [], `${label}: must not request approvals on cheap failure`);
            assert.deepEqual(harness.spyCommands, [], `${label}: must not execute focused checks or expensive gate on cheap failure`);
        }

        // AU-31: Focused baseline proof MUST run and fail BEFORE expensive-gate executes!
        const nonDiscriminating = makeRepo(() => ({
            addUnplanned: false,
            task: { mode: 'BUG_FIX', covers: ['R-1'] },
        }));
        const nonDiscVerdict = await nonDiscriminating.run((command, cwd) => {
            if (command.startsWith('run-req-')) {
                writeFileSync(join(cwd, 'report.xml'), '<testsuite tests="1" failures="0"><testcase name="r1-case"/></testsuite>');
            }

            return { exitCode: 0 };
        });

        assert.match(nonDiscVerdict.failures.join('\n'), /pass on the task's start commit/);
        assert.equal(nonDiscriminating.spyCommands.includes('expensive-gate'), false, 'expensive-gate must NEVER run when focused start-commit proof fails (AU-31)');

        // AU-12 & AU-13 through live verifyTask: CDATA/logged XML, misnested XML, contradictory exit 0 + <failure>,
        // and unrelated baseline failure case vs different passing candidate case ALL earn ZERO credit!
        const xmlAttackCases: [string, { baselineExit: number; baselineXml: string }][] = [
            ['logged XML inside CDATA (AU-13)', {
                baselineExit: 1,
                baselineXml: '<testsuite tests="0"><system-out><![CDATA[<testcase name="r1-case"><failure>spoof</failure></testcase>]]></system-out></testsuite>',
            }],
            ['misnested XML with matching tag counts (AU-13)', {
                baselineExit: 1,
                baselineXml: '<testsuite><testcase name="r1-case"><failure>boom</failure></testsuite></testcase>',
            }],
            ['contradictory exit 0 with failure (AU-12)', {
                baselineExit: 0,
                baselineXml: '<testsuite tests="1" failures="1"><testcase name="r1-case"><failure type="AssertionError">boom</failure></testcase></testsuite>',
            }],
            ['unrelated failing baseline case vs different candidate case (AU-12)', {
                baselineExit: 1,
                baselineXml: '<testsuite tests="1" failures="1"><testcase name="unrelated-case"><failure type="AssertionError">boom</failure></testcase></testsuite>',
            }],
        ];

        for (const [label, attack] of xmlAttackCases) {
            const harness = makeRepo(() => ({
                addUnplanned: false,
                task: { mode: 'BUG_FIX', covers: ['R-1'] },
            }));
            let reqCalls = 0;
            const verdict = await harness.run((command, cwd) => {
                if (command.startsWith('run-req-')) {
                    reqCalls += 1;

                    if (reqCalls <= 2) {
                        // Focused check + candidate proof on HEAD: passes r1-case.
                        writeFileSync(join(cwd, 'report.xml'), '<testsuite tests="1" failures="0"><testcase name="r1-case"/></testsuite>');

                        return { exitCode: 0 };
                    }

                    // Baseline proof on start commit: return spoofed/mismatched XML.
                    writeFileSync(join(cwd, 'report.xml'), attack.baselineXml);

                    return { exitCode: attack.baselineExit };
                }

                return { exitCode: 0 };
            });

            assert.ok(verdict.failures.length > 0, `${label}: must fail verification with zero credit`);
            assert.equal(harness.spyCommands.includes('expensive-gate'), false, `${label}: must fail before expensive-gate`);
        }

        // Eligible control: clean change with no unplanned dep reaches focused check AND expensive gate in order!
        const control = makeRepo(() => ({ addUnplanned: false, task: { covers: ['R-1'] } }));
        const controlVerdict = await control.run();

        assert.deepEqual(controlVerdict.failures, []);
        assert.deepEqual(controlVerdict.questions, []);
        assert.deepEqual(control.spyCommands, ['focused-check', 'run-req-R-1', 'expensive-gate']);
    });
});
