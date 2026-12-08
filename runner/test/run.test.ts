import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { briefSubjects, requirementsToJudge, sealStorySteps } from '../src/audit.ts';
import { turnProblems } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { agySettings } from '../src/drivers/agy.ts';
import { codexCommand } from '../src/drivers/codex.ts';
import type { Driver, TurnRequest } from '../src/drivers/driver.ts';
import { Git } from '../src/git.ts';
import { readLedger } from '../src/ledger.ts';
import { noteCommand, readNotes } from '../src/notes.ts';
import { findProfile } from '../src/profiles.ts';
import { buildScorecard } from '../src/report.ts';
import type { NoteLine } from '../src/notes.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { answerMessage } from '../src/prompt.ts';
import { buildTasks } from '../src/punch-list.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { TaskResult } from '../src/result.ts';
import { extendRun } from '../src/extend.ts';
import { drive } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState, TaskRun } from '../src/state.ts';

function git(root: string, ...args: string[]): string {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);

    return result.stdout.trim();
}

/** A repository with main and develop, a ladstack.json, and nothing else. */
function repository(packageJson?: Record<string, unknown>): string {
    const root = mkdtempSync(join(tmpdir(), 'ladstack-run-'));
    git(root, 'init', '--quiet', '--initial-branch=main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['test -f ladstack.json'], defaultProfile: 'anthropic-opus-5.5' }));

    if (packageJson !== undefined) {
        writeFileSync(join(root, 'package.json'), JSON.stringify(packageJson));
    }

    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Start the repository');
    git(root, 'branch', 'develop');
    git(root, 'switch', '--quiet', 'develop');

    return root;
}

/**
 * Names the requirement tests in ladstack.json, on develop. The tests tagged with a
 * requirement are the file test/<id>.mjs, and the test with a name is the file test/<name>.mjs.
 */
function withRequirementTests(root: string, report?: string): void {
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
        gate: ['test -f ladstack.json'],
        defaultProfile: 'anthropic-opus-5.5',
        requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'node test/{ids}.mjs', runOne: 'node test/{test}.mjs', ...(report === undefined ? {} : { report }) },
    }));

    if (report !== undefined) {
        writeFileSync(join(root, '.gitignore'), `${report}\n`);
    }

    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':wrench: Name the requirement tests');
}

function punchList(): PunchList {
    return {
        schemaVersion: 1,
        id: 'greeting',
        kind: 'feature',
        title: 'Greeting',
        goal: 'The repository greets its readers.',
        authority: [{ path: 'ladstack.json', governs: 'everything' }],
        tasks: [
            {
                id: 'write-greeting',
                title: 'Write the greeting',
                mode: 'FEATURE_IMPLEMENTATION',
                goal: 'hello.txt says hello.',
                allowed: 'code',
                steps: ['Write hello.txt.'],
                outcomes: ['hello.txt exists.'],
                checks: ['grep -q hello hello.txt'],
            },
            {
                id: 'review',
                title: 'Review',
                mode: 'REVIEW_AND_FIX',
                profile: 'openai-gpt-6-astra',
                goal: 'A second vendor reviewed the branch.',
                allowed: 'code',
                steps: ['Review and fix.'],
                outcomes: ['Findings are fixed or noted.'],
                checks: ['grep -q hello hello.txt'],
            },
        ],
    };
}

/** The files these tests write, each covered, so that a scripted review passes the runner's coverage check. */
const testCoverage = ['hello.txt', 'bye.txt', 'GREETING.md', 'hello.test.txt', 'signed.txt', 'ladstack.json', 'package.json', 'test/R-1.mjs', 'test/names-the-reader.mjs', 'test/R-2.mjs', 'test/F-1.mjs'].map((path) => ({ path, units: ['the whole file'], checks: 'read it', result: 'clean' as const }));

/** A review, a post-review, and an audit list what they checked in each changed file; other tasks list nothing. */
const coverageFor = (mode: string): TaskResult['coverage'] => (mode === 'REVIEW_AND_FIX' || mode === 'POST_REVIEW' || mode === 'CLOSING_AUDIT' ? testCoverage : []);

function result(mode: string, overrides: Partial<TaskResult> = {}): TaskResult {
    return {
        status: 'done',
        summary: 'Did the task.',
        questions: [],
        guidanceUsed: [],
        steps: Array.from({ length: playbookStepCount(mode) }, (_, index) => ({ step: index + 1, status: 'done', evidence: 'Shown by the test.' })),
        findings: [],
        dependenciesAdded: [],
        commitMessage: null,
        commits: [],
        decisions: [],
        domainChecks: [],
        noteReview: [], findingReview: [], coverage: coverageFor(mode), brief: [], story: [], requirementReview: [], walk: [{ step: 'The operator does the work.', verdict: 'holds', evidence: 'app/Work.php:1 does it.', finding: null }],
        noChange: null,
        notes: [],
        handoff: null,
        ...overrides,
    };
}

/** A driver that plays scripted turns and records the messages it was sent. */
function scripted(turns: ((request: TurnRequest) => unknown)[]): Driver & { messages: string[] } {
    const messages: string[] = [];

    return {
        canEnforceReadOnly: true,
        messages,
        async turn(request) {
            messages.push(request.message);
            const next = turns.shift();
            assert.ok(next !== undefined, `the runner asked for more turns than the script has; its last message: ${request.message.slice(0, 600)}`);

            return { sessionId: 'session-1', output: next(request), error: null };
        },
    };
}

function taskRun(id: string, profile: string): TaskRun {
    return {
        id, profile, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
    };
}

function start(root: string, document: PunchList, drivers: RunContext['drivers']): { state: RunState; context: RunContext } {
    const file = join(mkdtempSync(join(tmpdir(), 'ladstack-list-')), 'greeting.json');
    const text = JSON.stringify(document);
    writeFileSync(file, text);

    const run: PunchListRun = {
        file, digest: createHash('sha256').update(text).digest('hex'), id: document.id, branch: `feature/${document.id}`, base: 'develop', after: 'merge', status: 'pending',
        tasks: document.tasks.map((task) => taskRun(task.id, task.profile ?? 'anthropic-opus-5.5')),
    };
    const store = new RunStore(root, `test-${Date.now()}`);
    const state: RunState = { runId: 'test', repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, punchLists: [run] };
    const lines: string[] = [];

    return { state, context: { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: (line) => lines.push(line), interrupted: false, drivers } };
}

const writeAndCommit = (request: TurnRequest, subject = ':sparkles: Greet the reader'): void => {
    writeFileSync(join(request.cwd, 'hello.txt'), 'hello\n');
    git(request.cwd, 'add', 'hello.txt');
    git(request.cwd, 'commit', '--quiet', '-m', subject);
};

describe('paths from git', () => {
    it('are the names on disk, also when a name has a character outside ASCII', () => {
        const root = repository();
        const start = new Git(root).head();

        // Git prints such a name in quotes with escape codes unless it is asked not to; that text matches no scope entry.
        mkdirSync(join(root, 'resources/views'), { recursive: true });
        writeFileSync(join(root, 'resources/views/⚡invoices.blade.php'), '<div></div>\n');
        writeFileSync(join(root, 'plain.txt'), 'x\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':sparkles: Add a page');

        assert.deepEqual(new Git(root).changedPaths(start).sort(), ['plain.txt', 'resources/views/⚡invoices.blade.php']);
        assert.deepEqual(new Git(root).keptPaths(start).sort(), ['plain.txt', 'resources/views/⚡invoices.blade.php']);

        writeFileSync(join(root, 'resources/views/⚡new.blade.php'), '');
        assert.deepEqual(new Git(root).dirtyPaths(), ['?? resources/views/⚡new.blade.php']);
    });
});

describe('the task loop', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'ladstack-state-'));
    });

    it('runs each task, repairs a failed check, and merges the branch into develop', async () => {
        const root = repository();
        const claude = scripted([
            () => result('FEATURE_IMPLEMENTATION'),
            (request) => {
                writeAndCommit(request);

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'The review confirmed nothing to fix: hello.txt says hello.' })]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.match(claude.messages[0] ?? '', /ENTRYPOINT\.md/);
        assert.match(claude.messages[1] ?? '', /there is no new commit/);
        assert.equal(state.punchLists[0]?.tasks[0]?.rounds, 1);
        assert.equal(git(root, 'branch', '--show-current'), 'develop');
        assert.equal(git(root, 'log', '-1', '--format=%s'), ':twisted_rightwards_arrows: Merge feature/greeting: The repository greets its readers');
        assert.equal(git(root, 'show', 'develop:hello.txt'), 'hello');
    });

    // Without a notes file from the runner, few tasks kept notes, and those kept them in /tmp, where neither the runner nor the operator could see them.
    // Follow-ups that later tasks had already fixed stayed in the scorecard.
    it("has the closing review check the run's offered notes, sends back a note with no status, and drops a resolved one from the follow-ups", async () => {
        const root = repository();
        const claude = scripted([(request) => {
            const notes = request.environment?.['LAD_NOTES'] ?? '';

            noteCommand(['The greeting has no punctuation.', '--type', 'out-of-scope', '--file', 'hello.txt:1'], { LAD_NOTES: notes }, () => undefined);
            noteCommand(['--close', 'N-1', '--how', 'moved', '--reason', 'Outside this task.'], { LAD_NOTES: notes }, () => undefined);
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION', { notes: ['The greeting has no punctuation.'] });
        }]);
        let handle = '';
        const codex = scripted([
            (request) => {
                handle = /^- ([0-9a-f]{8}) \[out-of-scope\] The greeting has no punctuation\. \(hello\.txt:1\) — write-greeting, run /m.exec(request.message)?.[1] ?? '';
                assert.notEqual(handle, '', request.message);

                return result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' });
            },
            () => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.', noteReview: [{ note: handle, status: 'resolved', evidence: 'The spec asks for no punctuation.' }] }),
        ]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.match(codex.messages[1] ?? '', new RegExp(`have no status in noteReview: ${handle}`));
        assert.deepEqual(readLedger(root).map((entry) => [entry.handle, entry.status]), [[handle, 'resolved']]);
        assert.deepEqual(buildScorecard(state, context.store.events(), ['test -f ladstack.json'], false).followUps, []);
    });

    it('gives each task a notes file, copies its notes to the events, and refuses done while a note is open', async () => {
        const root = repository();
        const quiet = (): void => {};
        let notes = '';
        const claude = scripted([
            (request) => {
                notes = request.environment?.['LAD_NOTES'] ?? '';
                assert.match(notes, /notes\/occ-0\/greeting\.[\w-]+\.jsonl$/);
                assert.ok(request.writableDirectories.includes(dirname(notes)), 'a sandboxed runtime may write the notes directory');
                assert.match(request.message, /## Notes\n\nKeep notes as \S+keep-a-notes-file\.md says, with the `lad note` command/);
                assert.ok(request.message.includes(`Your notes file is ${notes}`));
                assert.equal(noteCommand(['The greeting has no test', '--type', 'candidate', '--file', 'hello.txt:1'], request.environment, quiet), 0);
                assert.equal(noteCommand(['The README says nothing', '--type', 'out-of-scope', '--agent', 'reader'], request.environment, quiet), 0);
                assert.equal(noteCommand(['--close', 'N-2', '--how', 'moved', '--reason', 'Listed in notes.'], request.environment, quiet), 0);
                writeAndCommit(request);

                return result('FEATURE_IMPLEMENTATION');
            },
            (request) => {
                assert.match(request.message, /a note is still open: N-1 open candidate hello\.txt:1: The greeting has no test\. Close each before you return done/);
                assert.equal(noteCommand(['--close', 'N-1', '--how', 'retracted', '--reason', 'The gate tests the file.'], request.environment, quiet), 0);

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const codex = scripted([(request) => {
            const handle = /^- ([0-9a-f]{8}) \[out-of-scope\] The README says nothing/m.exec(request.message)?.[1] ?? '';

            return result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.', noteReview: [{ note: handle, status: 'open', evidence: 'README.md is still empty.' }] });
        }]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.deepEqual(readNotes(notes).map((note) => [note.id, note.agent, note.status]), [['N-1', 'main', 'retracted'], ['N-2', 'reader', 'moved']]);
        assert.deepEqual(readLedger(root).map((entry) => [entry.id, entry.status, entry.history.at(-1)?.kind]), [['N-1', 'closed', undefined], ['N-2', 'offered', 'confirmed']]);
        assert.deepEqual(context.store.events().filter((event) => event['type'] === 'note').map((event) => [event['task'], (event['note'] as NoteLine).kind, (event['note'] as NoteLine).id]), [
            [state.punchLists[0]!.tasks[0]!.id, 'note', 'N-1'],
            [state.punchLists[0]!.tasks[0]!.id, 'note', 'N-2'],
            [state.punchLists[0]!.tasks[0]!.id, 'close', 'N-2'],
            [state.punchLists[0]!.tasks[0]!.id, 'close', 'N-1'],
        ]);
    });

    // An operator merged a held branch, deleted it, and lad resume still said it was held.
    it('continues after a held branch was merged and deleted, and stays held when the deleted branch was never merged', async () => {
        const run = async (merge: boolean): Promise<{ state: RunState; root: string }> => {
            const root = repository();
            const claude = scripted([(request) => {
                writeAndCommit(request);

                return result('FEATURE_IMPLEMENTATION');
            }]);
            const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
            const { state, context } = start(root, punchList(), { claude, codex });

            state.punchLists[0]!.after = 'hold';
            await drive(state, context);
            assert.equal(state.status, 'held', state.reason ?? '');

            git(root, 'switch', '--quiet', 'develop');
            if (merge) git(root, 'merge', '--quiet', '--ff-only', 'feature/greeting');
            git(root, 'branch', '--quiet', '-D', 'feature/greeting');
            await drive(state, context);

            return { state, root };
        };

        const merged = await run(true);

        assert.equal(merged.state.status, 'done', merged.state.reason ?? '');
        assert.equal(merged.state.punchLists[0]?.status, 'merged');

        const lost = await run(false);

        assert.equal(lost.state.status, 'held');
        assert.match(lost.state.reason ?? '', /^feature\/greeting no longer exists, and develop doesn't contain its last commit, [0-9a-f]{8}\./);
    });

    const termsFinding = (likelihood: 'uncommon' | 'rare') => ({
        id: 'F-1', proofTest: null, lens: 'SECURITY' as const, severity: 'critical' as const, conditions: 'An old browser, in the minutes after a deployment.', likelihood,
        confidence: 'confirmed' as const, title: 'A guest reaches the greeting without accepting the terms.',
        affects: 'A guest can read the greeting before accepting the terms.', trigger: '1. A guest opens the page in an old browser. 2. A deployment ran in the last ten minutes.', location: 'hello.txt:1', fixed: false,
    });

    it('holds a branch when the review leaves open a critical finding that the risk bar sends to a fix', async () => {
        const root = repository();
        const claude = scripted([(request) => {
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'The fix needs a decision about the terms.', findings: [termsFinding('uncommon')] })]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'held');
        assert.match(state.reason ?? '', /left a critical finding open, so the runner did not merge it:\n- A guest reaches the greeting without accepting the terms\. \(hello\.txt:1\)/);
        assert.equal(git(root, 'log', '-1', '--format=%s', 'develop'), ':tada: Start the repository');
    });

    // Policy migration (D-1 / PL-0 R-3): rare Critical findings never trigger auto-remediation and never stall
    // active feature/remediation work, wait in the ledger under judge, and hold publication of candidate C on one
    // grouped Accept/Fix decision screen so develop stays at B until explicitly decided.
    it('defers rare Critical repair and holds the completed candidate for one decision [pl-0:R-3]', async () => {
        const root = repository();
        withRequirementTests(root, 'report.xml');
        const baseBefore = git(root, 'rev-parse', 'develop');
        const document: PunchList = {
            schemaVersion: 1,
            id: 'greeting-rare',
            kind: 'feature',
            title: 'Greeting with rare Critical and later work',
            goal: 'Feature work completes without stalling on rare Critical, and merge holds for one decision.',
            authority: [{ path: 'ladstack.json', governs: 'everything' }],
            tasks: [
                { id: 'write-greeting', title: 'Write greeting', mode: 'FEATURE_IMPLEMENTATION', goal: 'hello.txt exists.', allowed: 'code', steps: ['Write hello.txt.'], outcomes: ['hello.txt exists.'], checks: ['grep -q hello hello.txt'] },
                { id: 'write-bye', title: 'Write farewell', mode: 'FEATURE_IMPLEMENTATION', goal: 'bye.txt exists.', allowed: 'code', steps: ['Write bye.txt.'], outcomes: ['bye.txt exists.'], checks: ['grep -q bye bye.txt'] },
                { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh', goal: 'Audited.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Findings listed.'] },
                { id: 'remediate', title: 'Remediate', mode: 'REMEDIATION', profile: 'google-gemini-4-neon', effort: 'xhigh', goal: 'Ordinary defects fixed.', allowed: 'code', steps: ['Fix ordinary defects.'], outcomes: ['Ordinary defects fixed.'], checks: ['grep -q hello hello.txt'] },
            ],
        };
        const ordinaryHigh = {
            id: 'H-1', proofTest: null, lens: 'EXECUTION_PATH' as const, severity: 'high' as const, conditions: 'Empty greeting.', likelihood: 'routine' as const,
            confidence: 'confirmed' as const, title: 'Greeting missing newline.', affects: 'Every caller reads a malformed line without a trailing newline.',
            trigger: '1. Run the greeting helper with default settings.', location: 'hello.txt:1', fixed: false,
        };
        let rareDiscoveredAt = 0;
        let laterFeatureRanAt = 0;
        let stepCounter = 0;
        const claude = scripted([
            // Turn 1 of write-greeting: discovers rare Critical F-1 and asks a rare-Critical-only question.
            // Runner MUST park the question (no needs_input stall) and request continuation!
            (request) => {
                stepCounter += 1;
                rareDiscoveredAt = stepCounter;
                writeAndCommit(request);

                return result('FEATURE_IMPLEMENTATION', {
                    status: 'needs_input',
                    findings: [termsFinding('rare')],
                    questions: [{
                        question: 'Should we approve accepting rare edge case F-1?',
                        options: ['Accept', 'Fix'],
                        recommendation: 'Accept for now.',
                        recommended: 0,
                        findingRefs: ['F-1'],
                    }],
                });
            },
            // Turn 2 (continuation): returns done with findings: [] — AU-7 ensures F-1 is NOT lost!
            () => result('FEATURE_IMPLEMENTATION', { findings: [] }),
            // Later feature task write-bye MUST run strictly AFTER rare Critical F-1 was discovered (Matrix Row 7).
            (request) => {
                stepCounter += 1;
                laterFeatureRanAt = stepCounter;
                writeFileSync(join(request.cwd, 'bye.txt'), 'bye\n');
                git(request.cwd, 'add', 'bye.txt');
                git(request.cwd, 'commit', '--quiet', '-m', ':sparkles: Add farewell');

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const codex = scripted([() => result('CLOSING_AUDIT', { findings: [ordinaryHigh] })]);
        let remediationPrompt = '';
        const agy = scripted([(request) => {
            remediationPrompt = request.message;
            mkdirSync(join(request.cwd, 'test'), { recursive: true });
            writeFileSync(join(request.cwd, 'test', 'H1.mjs'), [
                "import { readFileSync, writeFileSync } from 'node:fs';",
                "if (!readFileSync('hello.txt', 'utf8').includes('!')) {",
                "    writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"1\"><testcase name=\"H1\"><failure type=\"AssertionError\">missing !</failure></testcase></testsuite>');",
                '    process.exit(1);',
                '}',
                "writeFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"H1\"/></testsuite>');",
                '',
            ].join('\n'));
            writeFileSync(join(request.cwd, 'hello.txt'), 'hello!\n');
            git(request.cwd, 'add', '--all');
            git(request.cwd, 'commit', '--quiet', '-m', ':bug: Fix H-1 newline');

            return result('REMEDIATION', {
                findings: [{ ...ordinaryHigh, fixed: true, proofTest: 'H1' }],
                findingReview: [{ finding: 'H-1', status: 'fixed', evidence: 'Fixed H-1.' }],
            });
        }]);
        const { state, context } = start(root, document, { claude, codex, agy });

        await drive(state, context);

        assert.ok(rareDiscoveredAt > 0 && laterFeatureRanAt > rareDiscoveredAt, 'later feature work must run AFTER rare Critical discovery without stalling');
        assert.doesNotMatch(remediationPrompt, /- F-1 /, 'rare Critical must receive zero automatic repairs');
        assert.match(remediationPrompt, /- H-1 /, 'ordinary non-rare High still goes to remediation');
        assert.equal(state.status, 'held', 'completed candidate must hold for one grouped operator decision');
        assert.equal(git(root, 'rev-parse', 'develop'), baseBefore, 'develop must stay at B until operator decides');

        const pending = state.punchLists[0]?.pendingCritical;

        assert.ok(pending !== undefined && pending !== null, 'one grouped candidate-bound screen must be recorded');
        assert.equal(pending.subjects.length, 1);
        assert.equal(pending.subjects[0]?.findingId, 'F-1');
        assert.equal(pending.subjects[0]?.task, 'write-greeting', 'parked Critical from turn 1 must survive continuation turn 2 (AU-7)');

        const judged = readLedger(root).filter((note) => note.source === 'finding');

        assert.deepEqual(judged.map((note) => [note.status, note.id, note.task, note.finding?.severity, note.finding?.likelihood]), [['judge', 'F-1', 'write-greeting', 'critical', 'rare']]);
        assert.equal(judged[0]?.finding?.trigger, '1. A guest opens the page in an old browser. 2. A deployment ran in the last ten minutes.');
    });

    it('parks a Critical decision hold and continues subsequent independent queued punch lists [pl-0:R-3]', async () => {
        const root = repository();

        git(root, 'branch', 'release', 'develop');

        const listA: PunchList = {
            schemaVersion: 1, id: 'feat-a', kind: 'feature', after: 'merge', title: 'Feature A', goal: 'A exists.',
            authority: [{ path: 'ladstack.json', governs: 'everything' }],
            tasks: [
                { id: 'build-a', title: 'Build A', mode: 'FEATURE_IMPLEMENTATION', goal: 'a.txt exists.', allowed: 'code', steps: ['Write a.txt.'], outcomes: ['a.txt exists.'], checks: ['test -f a.txt'] },
                { id: 'review-a', title: 'Review A', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', goal: 'Audited.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Audited.'] },
            ],
        };
        const listB: PunchList = {
            schemaVersion: 1, id: 'feat-b', kind: 'feature', after: 'merge', title: 'Feature B', goal: 'B exists.',
            authority: [{ path: 'ladstack.json', governs: 'everything' }],
            tasks: [
                { id: 'build-b', title: 'Build B', mode: 'FEATURE_IMPLEMENTATION', goal: 'b.txt exists.', allowed: 'code', steps: ['Write b.txt.'], outcomes: ['b.txt exists.'], checks: ['test -f b.txt'] },
            ],
        };
        const dir = mkdtempSync(join(tmpdir(), 'lad-r3-queue-'));
        const fileA = join(dir, 'a.json');
        const fileB = join(dir, 'b.json');
        const textA = JSON.stringify(listA);
        const textB = JSON.stringify(listB);

        writeFileSync(fileA, textA);
        writeFileSync(fileB, textB);

        let listBRan = false;
        const claude = scripted([
            (request) => {
                writeFileSync(join(request.cwd, 'a.txt'), 'a\n');
                git(request.cwd, 'add', 'a.txt');
                git(request.cwd, 'commit', '--quiet', '-m', ':sparkles: Add a');

                return result('FEATURE_IMPLEMENTATION');
            },
            (request) => {
                listBRan = true;
                writeFileSync(join(request.cwd, 'b.txt'), 'b\n');
                git(request.cwd, 'add', 'b.txt');
                git(request.cwd, 'commit', '--quiet', '-m', ':sparkles: Add b');

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const codex = scripted([() => result('CLOSING_AUDIT', { findings: [termsFinding('rare')] })]);
        const store = new RunStore(root, '20261126-r3-queue');
        const state: RunState = {
            runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1,
            punchLists: [
                {
                    file: fileA, digest: createHash('sha256').update(textA).digest('hex'), id: 'feat-a', occurrence: 0,
                    branch: 'feature/feat-a', base: 'develop', after: 'merge', status: 'pending',
                    tasks: [
                        { id: 'build-a', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 'review-a', profile: 'openai-gpt-6.2-astra', status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                    ],
                },
                {
                    file: fileB, digest: createHash('sha256').update(textB).digest('hex'), id: 'feat-b', occurrence: 1,
                    branch: 'feature/feat-b', base: 'release', after: 'merge', status: 'pending',
                    tasks: [
                        { id: 'build-b', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                    ],
                },
            ],
        };
        const context: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, drivers: { claude, codex } };

        await drive(state, context);

        assert.equal(listBRan, true, 'independent queued punch list B must continue while list A is parked on Critical decision');
        assert.equal(state.punchLists[0]?.status, 'held');
        assert.equal(state.punchLists[1]?.status, 'merged');
        assert.equal(state.status, 'held');
    });

    it('routes real lad answer to a later occurrence waiting in needs_input behind a parked Critical predecessor (AU-52)', async () => {
        const root = repository();

        git(root, 'branch', 'release', 'develop');

        const listA = {
            ...punchList(),
            id: 'parked-a',
            branch: undefined,
            tasks: [
                { id: 'build-a', title: 'Build A', mode: 'FEATURE_IMPLEMENTATION', goal: 'A built.', allowed: 'code', steps: ['Build A.'], outcomes: ['A built.'], checks: ['true'] },
                { id: 'review-a', title: 'Review A', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', goal: 'A reviewed.', allowed: 'read-only', steps: ['Review A.'], outcomes: ['A reviewed.'] },
            ],
        };
        const listB = {
            ...punchList(),
            id: 'ask-b',
            tasks: [
                { id: 'build-b', title: 'Build B', mode: 'FEATURE_IMPLEMENTATION', goal: 'B built.', allowed: 'code', steps: ['Build B.'], outcomes: ['B built.'], checks: ['true'] },
            ],
        };
        const dir = mkdtempSync(join(tmpdir(), 'lad-au52-'));
        const fileA = join(dir, 'a.json');
        const fileB = join(dir, 'b.json');
        const textA = JSON.stringify(listA);
        const textB = JSON.stringify(listB);

        writeFileSync(fileA, textA);
        writeFileSync(fileB, textB);

        // Set up real branches and commits: list A is parked `held` with pendingCritical; list B is waiting in `needs_input` for package approval (`reverify`).
        const B = git(root, 'rev-parse', 'develop');

        git(root, 'switch', '--quiet', '--create', 'feature/parked-a', 'develop');
        writeFileSync(join(root, 'a.txt'), 'a\n');
        git(root, 'add', 'a.txt');
        git(root, 'commit', '--quiet', '-m', ':sparkles: Add a');
        const HA = git(root, 'rev-parse', 'feature/parked-a');

        git(root, 'switch', '--quiet', '--create', 'feature/ask-b', 'release');
        writeFileSync(join(root, 'b.txt'), 'b\n');
        git(root, 'add', 'b.txt');
        git(root, 'commit', '--quiet', '-m', ':sparkles: Add b');
        const HB = git(root, 'rev-parse', 'feature/ask-b');

        const fakeDcg = join(dir, 'fake-dcg.sh');

        writeFileSync(fakeDcg, '#!/bin/sh\necho "Checking Claude Code settings... OK"\necho "Checking hook wiring... OK"\n', { mode: 0o755 });

        const store = RunStore.reserve(root);
        const state: RunState = {
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'needs_input',
            reason: 'build-b needs your approval',
            revision: 2,
            programs: { claude: process.execPath, codex: process.execPath, dcg: fakeDcg },
            punchLists: [
                {
                    file: fileA, digest: createHash('sha256').update(textA).digest('hex'), id: 'parked-a', occurrence: 0,
                    branch: 'feature/parked-a', base: 'develop', after: 'merge', status: 'held',
                    pendingCritical: {
                        run: store.runId, occurrence: 0, revision: 2, B, H: HA, C: HA, group: 'grp-a',
                        controls: { list: 'd', authority: 'a', policy: 'p', deployment: 'd', inventory: 'i', registry: 'r', environment: 'e', generation: 1 },
                        subjects: [],
                    },
                    tasks: [
                        { id: 'build-a', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 'sa1', startCommit: B, endCommit: HA, rounds: 0, turns: 1, result: result('FEATURE_IMPLEMENTATION'), questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                        { id: 'review-a', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 'sa2', startCommit: HA, endCommit: HA, rounds: 0, turns: 1, result: result('CLOSING_AUDIT', { findings: [termsFinding('rare')] }), questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                    ],
                },
                {
                    file: fileB, digest: createHash('sha256').update(textB).digest('hex'), id: 'ask-b', occurrence: 1,
                    branch: 'feature/ask-b', base: 'release', after: 'merge', status: 'running',
                    tasks: [
                        {
                            id: 'build-b', profile: 'anthropic-opus-5.5', status: 'needs_input', sessionId: 'sb1', startCommit: B, endCommit: null,
                            rounds: 0, turns: 1, result: result('FEATURE_IMPLEMENTATION'),
                            questions: [{ question: 'Approve package demo-pkg?', options: ['approve', 'reject'], recommendation: 'approve', recommended: 0 }],
                            runnerQuestion: true, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: ['demo-pkg'], reverify: false,
                        },
                    ],
                },
            ],
        };

        store.save(state);
        const { runCommand } = await import('../src/commands.ts');
        const code = await runCommand('answer', ['--repo', root, 'approve']);
        const after = store.load();
        const answeredEvents = store.events().filter((event) => event['type'] === 'answered');

        assert.equal(code, 2, 'list B finishes and merges while parked list A keeps overall run held (exit 2, not exit 1)');
        assert.equal(answeredEvents.length, 1);
        assert.equal(answeredEvents[0]?.['punchList'], 'ask-b', 'answer must route to occurrence 1 (ask-b)');
        assert.equal(answeredEvents[0]?.['occurrence'], 1);
        assert.equal(after.punchLists[0]?.status, 'held', 'parked predecessor list A must remain held');
        assert.equal(after.punchLists[1]?.status, 'merged', 'independent list B must complete and merge after lad answer');
        assert.equal(after.punchLists[1]?.tasks[0]?.endCommit, HB);
    });

    it('keeps parked list A held and dependent list C pending while independent list B asks, receives an answer, and merges (AU-24)', async () => {
        const root = repository();

        git(root, 'branch', 'release', 'develop');
        const listA = {
            ...punchList(), id: 'park-a',
            tasks: [
                { id: 'build-a', title: 'Build A', mode: 'FEATURE_IMPLEMENTATION', goal: 'A.', allowed: 'code', steps: ['A.'], outcomes: ['A.'], checks: ['true'] },
                { id: 'review-a', title: 'Review A', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', goal: 'Review A.', allowed: 'read-only', steps: ['Review.'], outcomes: ['Reviewed.'] },
            ],
        };
        const listB = {
            ...punchList(), id: 'indep-b',
            tasks: [{ id: 'build-b', title: 'Build B', mode: 'FEATURE_IMPLEMENTATION', goal: 'B.', allowed: 'code', steps: ['B.'], outcomes: ['B.'], checks: ['true'] }],
        };
        const listC = {
            ...punchList(), id: 'dep-c',
            tasks: [{ id: 'build-c', title: 'Build C', mode: 'FEATURE_IMPLEMENTATION', goal: 'C.', allowed: 'code', steps: ['C.'], outcomes: ['C.'], checks: ['true'] }],
        };
        const dir = mkdtempSync(join(tmpdir(), 'lad-au24-'));
        const fileA = join(dir, 'a.json');
        const fileB = join(dir, 'b.json');
        const fileC = join(dir, 'c.json');
        const textA = JSON.stringify(listA);
        const textB = JSON.stringify(listB);
        const textC = JSON.stringify(listC);

        writeFileSync(fileA, textA);
        writeFileSync(fileB, textB);
        writeFileSync(fileC, textC);

        let bTurns = 0;
        let cRan = false;
        const claude = scripted([
            (request) => {
                writeFileSync(join(request.cwd, 'a.txt'), 'a\n');
                git(request.cwd, 'add', 'a.txt');
                git(request.cwd, 'commit', '--quiet', '-m', ':sparkles: Add a');

                return result('FEATURE_IMPLEMENTATION');
            },
            () => {
                bTurns += 1;

                return result('FEATURE_IMPLEMENTATION', {
                    status: 'needs_input',
                    questions: [{ question: 'Which region should B default to?', options: ['US', 'EU'], recommendation: 'US', recommended: 0 }],
                });
            },
            (request) => {
                bTurns += 1;
                writeFileSync(join(request.cwd, 'b.txt'), 'b\n');
                git(request.cwd, 'add', 'b.txt');
                git(request.cwd, 'commit', '--quiet', '-m', ':sparkles: Add b');

                return result('FEATURE_IMPLEMENTATION');
            },
            () => {
                cRan = true;

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const codex = scripted([() => result('CLOSING_AUDIT', { findings: [termsFinding('rare')] })]);
        const store = RunStore.reserve(root);
        const blankTask = (id: string, profile = 'anthropic-opus-5.5') => ({
            id, profile, status: 'pending' as const, sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
            questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
        });
        const state: RunState = {
            runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1,
            punchLists: [
                { file: fileA, digest: createHash('sha256').update(textA).digest('hex'), id: 'park-a', occurrence: 0, branch: 'feature/park-a', base: 'develop', after: 'merge', status: 'pending', tasks: [blankTask('build-a'), blankTask('review-a', 'openai-gpt-6.2-astra')] },
                { file: fileB, digest: createHash('sha256').update(textB).digest('hex'), id: 'indep-b', occurrence: 1, branch: 'feature/indep-b', base: 'release', after: 'merge', status: 'pending', tasks: [blankTask('build-b')] },
                { file: fileC, digest: createHash('sha256').update(textC).digest('hex'), id: 'dep-c', occurrence: 2, branch: 'feature/dep-c', base: 'develop', after: 'merge', status: 'pending', tasks: [blankTask('build-c')] },
            ],
        };
        const context: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, drivers: { claude, codex } };

        // Step 1: A parks on Critical decision; independent B starts and pauses for blocking question; dependent C stays pending.
        await drive(state, context);
        assert.equal(state.status, 'needs_input');
        assert.equal(state.punchLists[0]?.status, 'held');
        assert.ok(state.punchLists[0]?.pendingCritical != null);
        assert.equal(state.punchLists[1]?.tasks[0]?.status, 'needs_input');
        assert.equal(state.punchLists[2]?.status, 'pending');
        assert.equal(cRan, false);

        // Step 2: Answer B's question and resume `drive`: B finishes and merges cleanly, C remains pending behind parked A, and A stays held!
        const taskB = state.punchLists[1]!.tasks[0]!;

        taskB.nextMessage = 'Operator answered: US';
        taskB.questions = [];
        taskB.status = 'running';
        store.save(state);

        await drive(state, context);
        assert.equal(bTurns, 2);
        assert.equal(state.punchLists[1]?.status, 'merged', 'independent list B must complete and merge after answer');
        assert.equal(state.punchLists[0]?.status, 'held', 'parked list A must remain held');
        assert.ok(state.punchLists[0]?.pendingCritical != null, 'parked list A must keep its pendingCritical intact');
        assert.equal(state.punchLists[2]?.status, 'pending', 'dependent list C sharing develop with parked A must wait');
        assert.equal(cRan, false);
        assert.equal(state.status, 'held');
    });

    it('halts cleanly with zero turns and no leaked inbox timer when read-only snapshot preparation fails (AU-56)', async () => {
        const root = repository();
        const roList: PunchList = {
            ...punchList(),
            id: 'ro-prep-fail',
            tasks: [
                { id: 'audit-only', title: 'Audit', mode: 'AUDIT_BRIEF', profile: 'openai-gpt-6.2-astra', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Audited.'] },
            ],
        };
        let launches = 0;
        const codex: Driver = {
            canEnforceReadOnly: true,
            async turn() {
                launches += 1;

                return { sessionId: 's', output: result('AUDIT_BRIEF'), error: null };
            },
        };
        const { state, context } = start(root, roList, { codex });

        // Force read-only snapshot preparation to fail before driver launch by replacing `readonly` with a regular file.
        mkdirSync(context.store.directory, { recursive: true });
        writeFileSync(join(context.store.directory, 'readonly'), 'block-mkdir\n');
        context.inboxIntervalMs = 20;

        await drive(state, context);

        const after = context.store.load();

        assert.equal(launches, 0, 'driver must not launch when read-only snapshot prep fails');
        assert.equal(after.status, 'failed');
        assert.equal(after.punchLists[0]?.tasks[0]?.status, 'failed');
        assert.equal(after.punchLists[0]?.tasks[0]?.turns, 0, 'turns must stay 0 on snapshot prep failure');

        // Send a steer request to the inbox and wait 80ms: if any timer leaked, inboxDone would advance!
        context.store.send({ kind: 'steer', text: 'must not be processed by leaked timer', now: false });
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(context.store.load().inboxDone ?? 0, 0, 'no leaked inbox timer may remain active after snapshot failure');
    });

    it('isolates writable turns in a controller-owned locked worktree so a mid-turn branch switch in root never redirects writes to develop (AU-20)', async () => {
        const root = repository();
        const developBefore = git(root, 'rev-parse', 'develop');
        const list: PunchList = {
            ...punchList(),
            id: 'mid-switch',
            after: 'hold',
            tasks: [
                { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', goal: 'Built.', allowed: 'code', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] },
            ],
        };
        let observedCwd = '';
        let observedBranch = '';
        const claude = scripted([
            (request) => {
                observedCwd = request.cwd;
                observedBranch = git(request.cwd, 'branch', '--show-current');
                // Simulate an operator switching the shared `root` checkout to `develop` MID-TURN!
                git(root, 'switch', '--quiet', 'develop');
                assert.equal(git(root, 'branch', '--show-current'), 'develop');

                // The agent writes and commits inside `request.cwd` (its exclusive locked turn worktree!).
                writeFileSync(join(request.cwd, 'isolated-write.txt'), 'topic-only\n');
                git(request.cwd, 'add', 'isolated-write.txt');
                git(request.cwd, 'commit', '--quiet', '-m', ':sparkles: Isolated topic write');

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const { state, context } = start(root, list, { claude });

        state.punchLists[0]!.after = 'hold';
        await drive(state, context);

        assert.notEqual(observedCwd, root, 'writable turn must run in an exclusive locked worktree, not shared root');
        assert.equal(observedBranch, '', 'writable turn must run on a detached private checkpoint, never advancing the public branch before verification');
        assert.equal(state.status, 'held');
        assert.equal(state.punchLists[0]?.tasks[0]?.status, 'done');
        assert.equal(git(root, 'rev-parse', 'develop'), developBefore, 'mid-turn switch on root must NEVER land agent commits on develop');
        assert.equal(git(root, 'branch', '--show-current'), 'develop', 'intervening operator checkout on develop must be left untouched');
        assert.equal(git(root, 'status', '--porcelain'), '', 'develop checkout must remain completely clean');
        assert.equal(git(root, 'show', 'feature/mid-switch:isolated-write.txt'), 'topic-only');
    });

    it('rejects generated repair and verification tasks sharing a vendor pre-dispatch with zero launches (AU-33)', async () => {
        const root = repository();
        const list: PunchList = {
            ...punchList(),
            id: 'au33-repair-vendor',
            tasks: [
                { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', goal: 'Built.', allowed: 'code', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] },
            ],
        };
        let launches = 0;
        const claude: Driver = {
            canEnforceReadOnly: true,
            async turn() {
                launches += 1;

                return { sessionId: 's', output: result('REMEDIATION'), error: null };
            },
        };
        const { state, context } = start(root, list, { claude });
        const B = git(root, 'rev-parse', 'develop');

        git(root, 'switch', '--quiet', '--create', 'feature/au33-repair-vendor', 'develop');
        writeFileSync(join(root, 'x.txt'), 'x\n');
        git(root, 'add', 'x.txt');
        git(root, 'commit', '--quiet', '-m', ':sparkles: Add x');
        const H = git(root, 'rev-parse', 'feature/au33-repair-vendor');

        state.punchLists[0]!.status = 'running';
        state.punchLists[0]!.tasks[0] = { ...state.punchLists[0]!.tasks[0]!, status: 'done', startCommit: B, endCommit: H, turns: 1, sessionId: 's0', result: result('FEATURE_IMPLEMENTATION') };
        state.punchLists[0]!.tasks.push(
            {
                id: 'repair-job1', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
                questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                repairJobId: 'job1', repairSubjects: [],
            },
            {
                id: 'repair-job1-audit', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
                questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                repairVerifyOf: 'job1',
            },
        );
        context.store.save(state);

        await drive(state, context);

        assert.equal(launches, 0, 'generated repair/verifier sharing a vendor must halt pre-dispatch with 0 launches');
        assert.equal(state.status, 'failed');
        assert.match(state.reason ?? '', /same vendor/i);
    });

    it('sends back a change to a frozen path, and names the frozen paths in the prompt', async () => {
        const root = repository();
        const original = git(root, 'show', 'develop:ladstack.json');
        const claude = scripted([
            (request) => {
                writeFileSync(join(request.cwd, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
                writeFileSync(join(request.cwd, 'hello.txt'), 'hello\n');
                git(request.cwd, 'add', '--all');
                git(request.cwd, 'commit', '--quiet', '-m', ':sparkles: Greet the reader');

                return result('FEATURE_IMPLEMENTATION');
            },
            (request) => {
                writeFileSync(join(request.cwd, 'ladstack.json'), original);
                git(request.cwd, 'commit', '--quiet', '--all', '-m', ':rewind: Restore the done gate');

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.match(claude.messages[0] ?? '', /rejects a change to these frozen paths, .*: ladstack\.json\./);
        assert.match(claude.messages[1] ?? '', /these changed paths are frozen: ladstack\.json;/);
    });

    it('sends back a bug fix whose tagged test passes before the fix', async () => {
        const root = repository();
        withRequirementTests(root, 'report.xml');
        const document = punchList();
        document.requirements = [{ id: 'R-1', status: 'covered' }];
        document.tasks[0] = { ...document.tasks[0]!, mode: 'BUG_FIX', covers: ['R-1'] };
        const claude = scripted([
            (request) => {
                mkdirSync(join(request.cwd, 'test'));
                writeFileSync(join(request.cwd, 'test', 'R-1.mjs'), "// [R-1] The greeting exists.\nimport { writeFileSync } from 'node:fs';\nwriteFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"R-1\"/></testsuite>');\n");
                git(request.cwd, 'add', '--all');
                writeAndCommit(request, ':bug: Greet the reader');

                return result('BUG_FIX');
            },
            (request) => {
                writeFileSync(join(request.cwd, 'test', 'R-1.mjs'), [
                    '// [R-1] The greeting exists.',
                    "import { existsSync, writeFileSync } from 'node:fs';",
                    "if (!existsSync('hello.txt')) {",
                    "    writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"1\"><testcase name=\"R-1\"><failure type=\"AssertionError\">hello.txt missing</failure></testcase></testsuite>');",
                    '    process.exit(1);',
                    '}',
                    "writeFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"R-1\"/></testsuite>');",
                    '',
                ].join('\n'));
                git(request.cwd, 'commit', '--quiet', '--all', '-m', ':white_check_mark: Make the greeting test read the file');

                return result('BUG_FIX');
            },
        ]);
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const { state, context } = start(root, document, { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.match(claude.messages[0] ?? '', /For each requirement, at least one test must fail there\./);
        assert.match(claude.messages[1] ?? '', /the tests tagged R-1 pass on the task's start commit \([0-9a-f]{8}\) with your test files added/);
        assert.deepEqual(state.punchLists[0]?.tasks[0]?.proofs, [{ subject: 'requirement', id: 'R-1', onStartCommit: 'failed' }]);
        assert.equal(git(root, 'status', '--porcelain'), '');
        assert.equal(git(root, 'branch', '--show-current'), 'develop');
    });

    // R-5 migration: an uncaught/setup <error> on the start commit earns zero credit and IS sent back until
    // an executed assertion fails (<failure>) on the start commit and passes on HEAD.
    it('rejects a test that stops with an error on the start commit until an assertion fails [pl-0:R-5]', async () => {
        const root = repository();
        withRequirementTests(root, 'report.xml');
        const document = punchList();
        document.requirements = [{ id: 'R-1', status: 'covered' }];
        document.tasks[0] = { ...document.tasks[0]!, mode: 'BUG_FIX', covers: ['R-1'] };
        const errorTest = [
            '// [R-1] The greeting exists.',
            "import { existsSync, writeFileSync } from 'node:fs';",
            '',
            "if (!existsSync('hello.txt')) {",
            "    writeFileSync('report.xml', '<testsuite errors=\"1\"><testcase name=\"greets\"><error type=\"Error\">No such file.</error></testcase></testsuite>');",
            '    process.exit(2);',
            '}',
            "writeFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"greets\"/></testsuite>');",
            '',
        ].join('\n');
        const assertTest = [
            '// [R-1] The greeting exists.',
            "import { existsSync, writeFileSync } from 'node:fs';",
            '',
            "if (!existsSync('hello.txt')) {",
            "    writeFileSync('report.xml', '<testsuite failures=\"1\"><testcase name=\"greets\"><failure type=\"AssertionError\">Expected hello.txt to exist.</failure></testcase></testsuite>');",
            '    process.exit(1);',
            '}',
            "writeFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"greets\"/></testsuite>');",
            '',
        ].join('\n');
        const claude = scripted([
            (request) => {
                mkdirSync(join(request.cwd, 'test'));
                writeFileSync(join(request.cwd, 'test', 'R-1.mjs'), errorTest);
                git(request.cwd, 'add', '--all');
                writeAndCommit(request, ':bug: Greet the reader');

                return result('BUG_FIX');
            },
            (request) => {
                assert.match(request.message, /stopped with an error instead of an assertion failure/);
                writeFileSync(join(request.cwd, 'test', 'R-1.mjs'), assertTest);
                git(request.cwd, 'commit', '--quiet', '--all', '-m', ':white_check_mark: Assert hello.txt exists instead of throwing');

                return result('BUG_FIX');
            },
        ]);
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const { state, context } = start(root, document, { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.equal(state.punchLists[0]?.tasks[0]?.rounds, 1);
        assert.deepEqual(state.punchLists[0]?.tasks[0]?.proofs, [{ subject: 'requirement', id: 'R-1', onStartCommit: 'failed' }]);
        assert.equal(git(root, 'status', '--porcelain'), '');
    });

    it('holds durably on ProofRestoreError and unavailable Composer audit without spending repair rounds [pl-0:R-5]', async () => {
        // 1. AU-28: ProofRestoreError inside drive() persists a durable recovery hold recording expected vs observed checkout state.
        const rootRestore = repository();
        withRequirementTests(rootRestore, 'report.xml');
        const restoreDoc = punchList();
        restoreDoc.requirements = [{ id: 'R-1', status: 'covered' }];
        restoreDoc.tasks = [{ ...restoreDoc.tasks[0]!, mode: 'BUG_FIX', covers: ['R-1'] }];
        const restoreClaude = scripted([(request) => {
            mkdirSync(join(request.cwd, 'test'), { recursive: true });
            writeFileSync(join(request.cwd, 'test', 'R-1.mjs'), [
                '// [R-1]',
                "import { existsSync, writeFileSync } from 'node:fs';",
                "if (!existsSync('hello.txt')) {",
                "    writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"1\"><testcase name=\"R-1\"><failure type=\"AssertionError\">missing</failure></testcase></testsuite>');",
                '    process.exit(1);',
                '}',
                "writeFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"R-1\"/></testsuite>');",
                '',
            ].join('\n'));
            git(request.cwd, 'add', '--all');
            writeAndCommit(request, ':bug: Greet the reader');

            return result('BUG_FIX');
        }]);
        const { state: sRestore, context: cRestore } = start(rootRestore, restoreDoc, { claude: restoreClaude });
        const realGit = cRestore.git;
        const failingRestoreGit = Object.assign(Object.create(Git.prototype) as Git, realGit, {
            async atCommitWithPaths(start: string): Promise<never> {
                git(rootRestore, 'checkout', '--quiet', '--detach', start);
                throw new Error('simulated switch-back failure');
            },
        });

        let restoreDriveErr: unknown;

        try {
            await drive(sRestore, { ...cRestore, git: failingRestoreGit });
        } catch (error) {
            restoreDriveErr = error;
        }

        assert.equal(restoreDriveErr, undefined, `ProofRestoreError must persist durable recovery hold instead of throwing out of drive(): ${String(restoreDriveErr)}`);

        const savedRestore = cRestore.store.load();
        const recoveryEvents = cRestore.store.events().filter((event) => event['type'] === 'verification.recovery');
        const publicBranchTip = git(rootRestore, 'rev-parse', 'feature/greeting');
        const startCommit = savedRestore.punchLists[0]?.tasks[0]?.startCommit;
        const candidateHead = savedRestore.punchLists[0]?.recoveryHold?.expectedHead;

        assert.equal(publicBranchTip, startCommit, 'public feature branch must stay untouched before proof verification passes (PL-1 R-3)');
        assert.ok(candidateHead && candidateHead !== startCommit, 'candidate private checkpoint must record the new commit before proof replay');
        assert.equal(savedRestore.status, 'held', 'ProofRestoreError must persist durable held state');
        assert.equal(savedRestore.punchLists[0]?.status, 'held');
        assert.match(savedRestore.reason ?? '', /verification checkout restoration failed/);
        assert.equal(savedRestore.punchLists[0]?.recoveryHold?.kind, 'proof-restore', 'must persist typed recoveryHold (AU-28)');
        assert.equal(savedRestore.punchLists[0]?.recoveryHold?.expectedHead, candidateHead, 'recoveryHold.expectedHead must record pre-proof candidate tip, NOT startCommit (AU-28)');
        assert.equal(recoveryEvents.length, 1, 'verification.recovery event must record expected vs observed checkout identity');
        assert.equal(recoveryEvents[0]?.['expectedBranch'], 'feature/greeting');
        assert.equal(recoveryEvents[0]?.['expectedHead'], candidateHead, 'verification.recovery expectedHead must record pre-proof candidate tip, NOT startCommit (AU-28)');
        assert.equal(recoveryEvents[0]?.['observedBranch'], null);

        // 2. AU-30: Unavailable Composer audit holds for verifier retry with 0 repair rounds spent and 0 extra agent turns on resume!
        const rootAudit = repository();
        const flagFile = join(rootAudit, '.audit-healthy');
        const auditScript = join(rootAudit, 'fake-composer-audit.mjs');
        writeFileSync(auditScript, [
            "import { existsSync } from 'node:fs';",
            `if (!existsSync(${JSON.stringify(flagFile)})) { process.stdout.write('{"advisories":'); process.exit(0); }`,
            `process.stdout.write('{"advisories":{},"abandoned":{}}');`,
            '',
        ].join('\n'));
        writeFileSync(join(rootAudit, '.gitignore'), '.audit-healthy\n');
        writeFileSync(join(rootAudit, 'ladstack.json'), JSON.stringify({
            gate: ['test -f ladstack.json'],
            defaultProfile: 'anthropic-opus-5.5',
            audits: { composer: `node ${auditScript}` },
        }));
        writeFileSync(join(rootAudit, 'composer.lock'), '{"packages":[]}\n');
        git(rootAudit, 'add', '--all');
        git(rootAudit, 'commit', '--quiet', '-m', ':wrench: Add composer lock and audit script');

        const auditDoc = punchList();
        auditDoc.tasks = [auditDoc.tasks[0]!];
        let agentTurns = 0;
        const auditClaude = scripted([(request) => {
            agentTurns += 1;
            writeFileSync(join(request.cwd, 'composer.lock'), '{"packages":[{"name":"acme/pkg"}]}\n');
            writeFileSync(join(request.cwd, 'hello.txt'), 'hello\n');
            git(request.cwd, 'add', '--all');
            git(request.cwd, 'commit', '--quiet', '-m', ':sparkles: Add greeting and update lock');

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const { state: sAudit, context: cAudit } = start(rootAudit, auditDoc, { claude: auditClaude });

        await drive(sAudit, cAudit);

        assert.equal(sAudit.status, 'held', 'unavailable Composer audit must hold instead of spending repair rounds');
        assert.match(sAudit.reason ?? '', /audit unavailable/);
        assert.equal(sAudit.punchLists[0]?.tasks[0]?.rounds, 0, 'unavailable Composer audit must spend 0 agent repair rounds');
        assert.equal(sAudit.punchLists[0]?.tasks[0]?.reverify, true, 'task must be marked for direct verifier retry on resume');
        assert.equal(agentTurns, 1);

        // Once the audit service recovers, resuming completes via direct verifier retry with 0 additional agent turns!
        writeFileSync(flagFile, 'ok\n');
        sAudit.status = 'running';
        sAudit.reason = null;
        await drive(sAudit, cAudit);

        assert.equal(sAudit.status, 'done', sAudit.reason ?? '');
        assert.equal(agentTurns, 1, 'verifier retry must not launch an extra agent turn');
    });

    it('sends back a fixed finding whose test passes before the fix', async () => {
        const root = repository();
        withRequirementTests(root, 'report.xml');
        const claude = scripted([(request) => {
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const finding = {
            id: 'F-1', proofTest: 'names-the-reader', lens: 'EXECUTION_PATH' as const, severity: 'high' as const, conditions: 'none', likelihood: 'routine' as const,
            confidence: 'confirmed' as const, title: 'The greeting names nobody, so a reader cannot tell that it is for them.', affects: 'A reader sees the wrong greeting.', trigger: 'A reader opens the page.', location: 'hello.txt:1', fixed: true,
        };
        const codex = scripted([
            (request) => {
                assert.match(request.message, /it runs the finding's `proofTest` at your last commit/);
                mkdirSync(join(request.cwd, 'test'));
                writeFileSync(join(request.cwd, 'test', 'names-the-reader.mjs'), "// The greeting names the reader.\nimport { writeFileSync } from 'node:fs';\nwriteFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"names-the-reader\"/></testsuite>');\n");
                writeFileSync(join(request.cwd, 'hello.txt'), 'hello, reader\n');

                return result('REVIEW_AND_FIX', { findings: [finding], commitMessage: ':bug: Name the reader in the greeting (F-1)' });
            },
            (request) => {
                writeFileSync(join(request.cwd, 'test', 'names-the-reader.mjs'), [
                    "import { readFileSync, writeFileSync } from 'node:fs';",
                    "if (!readFileSync('hello.txt', 'utf8').includes('reader')) {",
                    "    writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"1\"><testcase name=\"names-the-reader\"><failure type=\"AssertionError\">missing reader</failure></testcase></testsuite>');",
                    '    process.exit(1);',
                    '}',
                    "writeFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"names-the-reader\"/></testsuite>');",
                    '',
                ].join('\n'));

                return result('REVIEW_AND_FIX', { findings: [finding], commitMessage: ':white_check_mark: Make the test of F-1 read the greeting' });
            },
        ]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.match(codex.messages[1] ?? '', /finding F-1 is marked fixed, but its test passes on the task's start commit/);
        assert.deepEqual(state.punchLists[0]?.tasks[1]?.proofs, [{ subject: 'finding', id: 'F-1', onStartCommit: 'failed' }]);
        assert.equal(git(root, 'show', 'develop:hello.txt'), 'hello, reader');
    });

    // In the post-review fixture run, Codex returned five fixes in one commit, "Fix guest book findings F-1 through F-5".
    it('sends back a review commit that names two fixed findings, and accepts the split commits', async () => {
        const root = repository();
        withRequirementTests(root, 'report.xml');
        const claude = scripted([(request) => {
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const finding = (id: string, location: string) => ({
            id, proofTest: id, lens: 'EXECUTION_PATH' as const, severity: 'low' as const, conditions: 'none', likelihood: 'routine' as const,
            confidence: 'confirmed' as const, title: `Defect ${id}.`, affects: 'A reader sees the wrong greeting.', trigger: 'A reader opens the page.', location, fixed: true,
        });
        const findings = [finding('F-1', 'hello.txt:1'), finding('F-2', 'bye.txt:1')];
        const codex = scripted([
            (request) => {
                mkdirSync(join(request.cwd, 'test'), { recursive: true });
                writeFileSync(join(request.cwd, 'test', 'F-1.mjs'), [
                    "import { readFileSync, writeFileSync } from 'node:fs';",
                    "if (!readFileSync('hello.txt', 'utf8').includes('reader')) {",
                    "    writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"1\"><testcase name=\"F-1\"><failure type=\"AssertionError\">missing reader</failure></testcase></testsuite>');",
                    '    process.exit(1);',
                    '}',
                    "writeFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"F-1\"/></testsuite>');",
                    '',
                ].join('\n'));
                writeFileSync(join(request.cwd, 'test', 'F-2.mjs'), [
                    "import { existsSync, writeFileSync } from 'node:fs';",
                    "if (!existsSync('bye.txt')) {",
                    "    writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"1\"><testcase name=\"F-2\"><failure type=\"AssertionError\">missing bye</failure></testcase></testsuite>');",
                    '    process.exit(1);',
                    '}',
                    "writeFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"F-2\"/></testsuite>');",
                    '',
                ].join('\n'));
                writeFileSync(join(request.cwd, 'hello.txt'), 'hello, reader\n');
                writeFileSync(join(request.cwd, 'bye.txt'), 'bye\n');
                git(request.cwd, 'add', '--all');
                git(request.cwd, 'commit', '--quiet', '-m', ':bug: Fix F-1 and F-2');

                return result('REVIEW_AND_FIX', { findings });
            },
            (request) => {
                const command = /`(git reset --soft [0-9a-f]+)`/.exec(request.message)?.[1];

                assert.ok(command !== undefined, request.message);
                git(request.cwd, ...command.split(' ').slice(1));
                git(request.cwd, 'commit', '--quiet', '-m', ':bug: Name the reader in the greeting (F-1)', '--', 'hello.txt', 'test/F-1.mjs');
                git(request.cwd, 'commit', '--quiet', '-m', ':bug: Say goodbye (F-2)', '--', 'bye.txt', 'test/F-2.mjs');

                return result('REVIEW_AND_FIX', { findings });
            },
        ]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.match(codex.messages[1] ?? '', /each fixed finding needs its own commit.*commit [0-9a-f]{8} ":bug: Fix F-1 and F-2" names F-1, F-2; F-1, F-2 have no commit of their own/);
        assert.deepEqual(git(root, 'log', '-2', '--reverse', '--format=%s', 'feature/greeting').split('\n'), [':bug: Name the reader in the greeting (F-1)', ':bug: Say goodbye (F-2)']);
    });

    it('sends a commit that breaks the style back to the agent', async () => {
        const root = repository();
        const claude = scripted([
            (request) => {
                writeAndCommit(request, 'add greeting.');

                return result('FEATURE_IMPLEMENTATION');
            },
            (request) => {
                git(request.cwd, 'commit', '--quiet', '--amend', '-m', ':sparkles: Greet the reader');

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.match(claude.messages[1] ?? '', /the subject must be a gitmoji shortcode/);
    });

    // A Windows restart killed a run 3 minutes into a task, and the task's session was lost because it was saved only after the turn.
    it("saves a task's session as soon as the runtime reports it, so a run that dies during the turn resumes that session", async () => {
        const root = repository();
        let saved: (string | null)[] = [];
        const claude: Driver = {
            async turn(request) {
                request.feed({ kind: 'session', sessionId: 'sub-1', agent: 'subagent-call' });
                request.feed({ kind: 'session', sessionId: 'session-7' });
                saved = context.store.load().punchLists[0]!.tasks.map((task) => task.sessionId);
                writeAndCommit(request);

                return { sessionId: 'session-7', output: result('FEATURE_IMPLEMENTATION'), error: null };
            },
        };
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.deepEqual(saved, ['session-7', null]);
    });

    it('pauses for a question and continues the same session with the answer', async () => {
        const root = repository();
        const question = { question: 'Hello or hi?', options: ['hello', 'hi'], recommendation: 'hello', recommended: 0 };
        const claude = scripted([
            () => result('FEATURE_IMPLEMENTATION', { status: 'needs_input', questions: [question] }),
            (request) => {
                writeAndCommit(request);

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'needs_input');
        const task = state.punchLists[0]!.tasks[0]!;
        assert.deepEqual(task.questions, [question]);

        task.nextMessage = answerMessage([question.question], 'hello', false);
        task.questions = [];
        task.status = 'running';
        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.match(claude.messages[1] ?? '', /They answered: hello/);
    });

    it('pauses for approval when a task adds a package the punch list did not plan', async () => {
        const root = repository({ name: 'greeting', dependencies: {} });
        const claude = scripted([
            (request) => {
                writeFileSync(join(request.cwd, 'package.json'), JSON.stringify({ name: 'greeting', dependencies: { 'left-pad': '1.3.0' } }));
                git(request.cwd, 'add', 'package.json');
                writeAndCommit(request);

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const { state, context } = start(root, punchList(), { claude, codex });

        await drive(state, context);

        const task = state.punchLists[0]!.tasks[0]!;
        assert.equal(state.status, 'needs_input');
        assert.equal(task.runnerQuestion, true);
        assert.deepEqual(task.pendingApproval, ['npm left-pad']);

        task.approvedPackages.push(...task.pendingApproval);
        task.reverify = true;
        task.status = 'running';
        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.equal(claude.messages.length, 1, 'approval re-runs the checks without another turn');
    });

    it('commits for a Codex agent that leaves its work in the tree', async () => {
        const root = repository();
        const document = punchList();
        document.tasks[0]!.profile = 'openai-gpt-6-astra';
        document.tasks[1]!.profile = 'anthropic-opus-5.5';
        const codex = scripted([
            (request) => {
                assert.doesNotMatch(request.message, /don't commit/);
                writeFileSync(join(request.cwd, 'hello.txt'), 'hello\n');

                return result('FEATURE_IMPLEMENTATION', { commitMessage: ':sparkles: Greet the reader' });
            },
        ]);
        const claude = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const { state, context } = start(root, document, { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.equal(git(root, 'log', '-1', '--format=%s', 'feature/greeting'), ':sparkles: Greet the reader');
    });

    /** The greeting punch list with a post-review on Gemini 4 Neon after the Codex closing review. */
    function withPostReview(): PunchList {
        const document = punchList();

        document.tasks.push({
            id: 'post-review',
            title: 'Review the closing review',
            mode: 'POST_REVIEW',
            profile: 'google-gemini-4-neon',
            goal: "A third vendor checked the closing review's fixes.",
            allowed: 'code',
            steps: ["Review the closing review's commits."],
            outcomes: ['Each fix is complete, or its gap is fixed or noted.'],
            checks: ['grep -q hello hello.txt'],
        });

        return document;
    }

    it('skips the post-review when the closing review made no commit', async () => {
        const root = repository();
        const claude = scripted([(request) => {
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const agy = scripted([]);
        const { state, context } = start(root, withPostReview(), { claude, codex, agy });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.equal(agy.messages.length, 0);
        assert.equal(state.punchLists[0]?.tasks[2]?.status, 'done');
        assert.match(state.punchLists[0]?.tasks[2]?.skipped ?? '', /the closing review, review, made no commit/);
        assert.equal(git(root, 'show', 'develop:hello.txt'), 'hello');
    });

    // A closing review's own commit can hold incomplete fixes, and before the post-review only the gate read it.
    it("gives the post-review the closing review's commits, findings, and choices, and runs it on another vendor", async () => {
        const root = repository();
        const claude = scripted([(request) => {
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const codex = scripted([(request) => {
            writeFileSync(join(request.cwd, 'hello.txt'), 'hello, reader\n');

            return result('REVIEW_AND_FIX', {
                commitMessage: ':bug: Name the reader in the greeting',
                findings: [{ id: 'F-1', lens: 'TEST_PROOF', severity: 'low', confidence: 'confirmed', title: 'The greeting names no reader', affects: 'A reader sees the wrong greeting.', trigger: 'A reader opens the page.', location: 'hello.txt:1', fixed: false, conditions: 'Every reader.', likelihood: 'routine', proofTest: null }],
                decisions: [{ decision: 'Whom the greeting names.', options: ['the reader', 'nobody'], chose: 'the reader', why: 'The goal says readers.', finding: 'F-1' }],
            });
        }]);
        const agy = scripted([(request) => {
            const review = state.punchLists[0]!.tasks[1]!;

            assert.match(request.message, /## The closing review/);
            assert.ok(request.message.includes(`git diff ${review.startCommit}..${review.endCommit}`));
            assert.match(request.message, /- F-1 \(low, not fixed\): The greeting names no reader at hello\.txt:1/);
            assert.match(request.message, /Whom the greeting names\. Chose: the reader \(for F-1\)/);
            assert.doesNotMatch(request.message, /## What earlier tasks left for you/);

            return result('POST_REVIEW', { noChange: 'The closing review changed one line, and its fix holds.' });
        }]);
        const { state, context } = start(root, withPostReview(), { claude, codex, agy });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.equal(agy.messages.length, 1);
        assert.equal(state.punchLists[0]?.tasks[2]?.skipped, undefined);
        assert.equal(git(root, 'show', 'develop:hello.txt'), 'hello, reader');
    });

    // A Codex closing review once returned 14 fixes as one commit, which no one could review or revert one by one.
    it('commits each fix of a Codex agent on its own, in order, then the rest', async () => {
        const root = repository();
        const document = punchList();
        document.tasks[0]!.profile = 'openai-gpt-6-astra';
        document.tasks[1]!.profile = 'anthropic-opus-5.5';
        const codex = scripted([
            (request) => {
                writeFileSync(join(request.cwd, 'hello.txt'), 'hello\n');
                writeFileSync(join(request.cwd, 'hello.test.txt'), 'expects hello\n');
                writeFileSync(join(request.cwd, 'GREETING.md'), 'Say hello.\n');

                return result('FEATURE_IMPLEMENTATION', {
                    commits: [
                        { message: ':white_check_mark: Expect the greeting', paths: ['hello.test.txt'] },
                        { message: ':sparkles: Greet the reader', paths: ['hello.txt', 'missing.txt'] },
                    ],
                    commitMessage: ':memo: Describe the greeting',
                });
            },
        ]);
        const claude = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const { state, context } = start(root, document, { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.deepEqual(git(root, 'log', '-3', '--reverse', '--format=%s', 'feature/greeting').split('\n'), [':white_check_mark: Expect the greeting', ':sparkles: Greet the reader', ':memo: Describe the greeting']);
        assert.equal(git(root, 'show', '--format=', '--name-only', 'feature/greeting~1'), 'hello.txt');
    });

    it('fails a task after three repair rounds', async () => {
        const root = repository();
        const claude = scripted(Array.from({ length: 4 }, () => () => result('FEATURE_IMPLEMENTATION')));
        const { state, context } = start(root, punchList(), { claude, codex: scripted([]) });

        await drive(state, context);

        assert.equal(state.status, 'failed');
        assert.equal(state.punchLists[0]?.tasks[0]?.status, 'failed');
        assert.equal(claude.messages.length, 4);
        assert.doesNotMatch(claude.messages[1] ?? '', /attack-the-premise/, 'the first failure of a check names no principle');
        assert.match(claude.messages[2] ?? '', /This check also failed in the round before this one: no commit\. Before another fix, read \S+principles\/attack-the-premise\.md/);
    });

    it("gives a later build task the earlier task's handoff, and gives a review neither handoff nor summary", async () => {
        const root = repository();
        const document = punchList();
        document.tasks.splice(1, 0, { ...document.tasks[0]!, id: 'sign-greeting', title: 'Sign the greeting', goal: 'signed.txt names the author.' });
        const claude = scripted([
            (request) => {
                writeAndCommit(request);

                return result('FEATURE_IMPLEMENTATION', { summary: 'Wrote the greeting for the operator.', handoff: 'The greeting is in hello.txt, in lower case.' });
            },
            (request) => {
                writeFileSync(join(request.cwd, 'signed.txt'), 'Ada\n');
                git(request.cwd, 'add', 'signed.txt');
                git(request.cwd, 'commit', '--quiet', '-m', ':sparkles: Sign the greeting');

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const codex = scripted([() => result('REVIEW_AND_FIX', { noChange: 'Nothing to fix.' })]);
        const { state, context } = start(root, document, { claude, codex });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.match(claude.messages[0] ?? '', /The agent of `sign-greeting` will read your `handoff`, not your summary\./);
        assert.match(claude.messages[1] ?? '', /## What earlier tasks left for you\n\n- write-greeting: The greeting is in hello\.txt, in lower case\./);
        assert.doesNotMatch(claude.messages[1] ?? '', /Wrote the greeting for the operator/);
        assert.match(claude.messages[1] ?? '', /No later task receives a handoff from this one/);
        assert.match(codex.messages[0] ?? '', /leaves out what the earlier tasks' agents wrote/);
        assert.doesNotMatch(codex.messages[0] ?? '', /hello\.txt, in lower case|Wrote the greeting for the operator|What earlier tasks left/);
    });
});

describe('the closing audit and the remediation', () => {
    const finding = {
        id: 'A-1', proofTest: null, lens: 'EXECUTION_PATH' as const, severity: 'high' as const, conditions: 'Any reader opens hello.txt.', likelihood: 'routine' as const,
        confidence: 'confirmed' as const, title: 'The greeting names nobody.', affects: 'A reader sees the wrong greeting.', trigger: 'A reader opens the page.', location: 'hello.txt:1', fixed: false,
    };

    /** The greeting punch list ending in pairs of a closing audit on GPT-6.2 Astra and a remediation, on Neon and then on Opus. */
    function withAudits(): PunchList {
        const document = punchList();
        const audit = (id: string): PunchList['tasks'][number] => ({
            id, title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh', goal: 'Another vendor audited the work.',
            // A read-only task doesn't run its checks: this one would fail.
            allowed: 'read-only', steps: ['Audit.'], outcomes: ['Each finding is listed.'], checks: ['false'],
        });
        const remediation = (id: string, profile: string): PunchList['tasks'][number] => ({
            id, title: 'Remediate', mode: 'REMEDIATION', profile, effort: 'xhigh', goal: 'Each confirmed finding is fixed.',
            allowed: 'code', steps: ['Confirm and fix.'], outcomes: ['Each finding is settled.'], checks: ['grep -q hello hello.txt'],
        });

        document.tasks = [document.tasks[0]!, audit('audit'), remediation('remediate', 'google-gemini-4-neon'), audit('audit-fixes'), remediation('remediate-fixes', 'anthropic-opus-5.5')];

        return document;
    }

    it("runs the audit without checks, gives its findings to the remediation, audits the remediation's commits, and skips a remediation with nothing to fix", async () => {
        const root = repository();
        withRequirementTests(root, 'report.xml');
        const claude = scripted([(request) => {
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const codex = scripted([
            (request) => {
                assert.match(request.message, /## What to audit/);
                assert.match(request.message, /It doesn't run the checks again/);

                return result('CLOSING_AUDIT', { findings: [finding] });
            },
            (request) => {
                const remediation = state.punchLists[0]!.tasks[2]!;

                assert.match(request.message, /## The remediation to audit/);
                assert.ok(request.message.includes(`git diff ${remediation.startCommit}..${remediation.endCommit}`));
                assert.match(request.message, /- A-1: fixed\. The commit names the reader\./);

                return result('CLOSING_AUDIT', { noChange: 'The fix of A-1 holds.' });
            },
        ]);
        const agy = scripted([(request) => {
            assert.match(request.message, /## The audit's findings/);
            assert.match(request.message, /- A-1 \(high, routine, EXECUTION_PATH, confirmed\): The greeting names nobody\. At hello\.txt:1\. Needs: Any reader opens hello\.txt\./);
            assert.doesNotMatch(request.message, /## What earlier tasks left for you/);
            mkdirSync(join(request.cwd, 'test'));
            writeFileSync(join(request.cwd, 'test', 'names-the-reader.mjs'), [
                "import { readFileSync, writeFileSync } from 'node:fs';",
                "if (!readFileSync('hello.txt', 'utf8').includes('reader')) {",
                "    writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"1\"><testcase name=\"names-the-reader\"><failure type=\"AssertionError\">missing reader</failure></testcase></testsuite>');",
                '    process.exit(1);',
                '}',
                "writeFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"names-the-reader\"/></testsuite>');",
                '',
            ].join('\n'));
            writeFileSync(join(request.cwd, 'hello.txt'), 'hello, reader\n');
            git(request.cwd, 'add', '--all');
            git(request.cwd, 'commit', '--quiet', '-m', ':bug: Name the reader in the greeting (A-1)');

            return result('REMEDIATION', {
                findings: [{ ...finding, fixed: true, proofTest: 'names-the-reader' }],
                findingReview: [{ finding: 'A-1', status: 'fixed', evidence: 'The commit names the reader.' }],
            });
        }]);
        const { state, context } = start(root, withAudits(), { claude, codex, agy });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.deepEqual([claude.messages.length, codex.messages.length, agy.messages.length], [1, 2, 1]);
        assert.deepEqual(state.punchLists[0]?.tasks.map((task) => task.status), ['done', 'done', 'done', 'done', 'done']);
        assert.match(state.punchLists[0]?.tasks[4]?.skipped ?? '', /the audit, audit-fixes, listed no finding/);
        assert.equal(git(root, 'show', 'develop:hello.txt'), 'hello, reader');
    });

    it('sends back an audit that commits or marks a finding fixed, and a remediation that leaves a finding without a status', async () => {
        const root = repository();
        const claude = scripted([(request) => {
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const codex = scripted([
            (request) => {
                assert.notEqual(request.cwd, root, 'read-only audit must run in an isolated snapshot');
                writeFileSync(join(root, 'hello.txt'), 'hello, reader\n');
                git(root, 'commit', '--quiet', '--all', '-m', ':bug: Name the reader in the greeting (A-1)');

                return result('CLOSING_AUDIT', { findings: [{ ...finding, fixed: true }] });
            },
            (request) => {
                assert.match(request.message, /this task is read-only, but it made 1 commit\(s\); undo them with `git reset --soft [0-9a-f]+`/);
                git(root, 'reset', '--quiet', '--soft', 'HEAD~1');
                git(root, 'stash', 'push', '--quiet', '--include-untracked');

                return result('CLOSING_AUDIT', { findings: [{ ...finding, fixed: true }] });
            },
            (request) => {
                assert.match(request.message, /an audit fixes nothing, but findings marks A-1 fixed/);

                return result('CLOSING_AUDIT', { findings: [finding] });
            },
        ]);
        const agy = scripted([
            () => result('REMEDIATION', { noChange: 'Nothing holds.' }),
            (request) => {
                assert.match(request.message, /these findings of the audit have no status in findingReview: A-1/);

                return result('REMEDIATION', { noChange: 'A-1 does not hold: hello.txt is for every reader.', findingReview: [{ finding: 'A-1', status: 'disputed', evidence: 'The spec greets every reader.' }] });
            },
        ]);
        const document = withAudits();

        document.tasks = document.tasks.slice(0, 3);
        const { state, context } = start(root, document, { claude, codex, agy });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.equal(git(root, 'show', 'develop:hello.txt'), 'hello');
    });

    it('has a second vendor write the brief, gives it to the audit in one four-part message, and sends back a brief or an audit that leaves a requirement out', async () => {
        const root = repository();
        withRequirementTests(root);
        const document = withAudits();
        const entry = {
            subject: 'R-1', claim: 'The repository greets its readers.', loci: ['hello.txt:1 the greeting', 'test/R-1.mjs:1 the test of the greeting'],
            conditions: 'The file holds the one word hello.', questions: ['Does hello.txt:1 greet a reader who is named?', 'Does test/R-1.mjs fail when hello.txt is empty?'],
        };
        const story = ['A reader opens the repository.', 'The reader opens hello.txt.', 'The reader sees hello.'];

        document.requirements = [{ id: 'R-1', summary: 'The repository greets its readers.', severity: 'high', status: 'covered' }];
        document.tasks = [
            { ...document.tasks[0]!, covers: ['R-1'] },
            { id: 'audit-brief', title: 'Write the audit brief', mode: 'AUDIT_BRIEF', profile: 'google-gemini-4-neon', effort: 'xhigh', goal: 'The audit has a brief.', allowed: 'read-only', steps: ['Write the brief.'], outcomes: ['Each requirement has an entry.'] },
            ...document.tasks.slice(1, 3),
        ];

        const listDigest = createHash('sha256').update(JSON.stringify(document)).digest('hex');
        const allSubjects = briefSubjects(document, buildTasks(document), { listDigest });
        const allBriefEntries = allSubjects.map((subject) => (
            subject.id === 'R-1'
                ? entry
                : { ...entry, subject: subject.id, claim: subject.text || entry.claim }
        ));
        const allJudgedIds = requirementsToJudge(document, 'audit', { listDigest });
        const allMetVerdicts = allJudgedIds.map((reqId) => ({
            requirement: reqId,
            verdict: 'met' as const,
            evidence: 'hello.txt:1 holds the greeting, and test/R-1.mjs:4 reads the file.',
            proves: 'The test proves that the file exists, not what it says.',
            finding: null,
        }));

        const claude = scripted([(request) => {
            mkdirSync(join(request.cwd, 'test'));
            writeFileSync(join(request.cwd, 'test', 'R-1.mjs'), "// [R-1] The greeting exists.\nimport { readFileSync } from 'node:fs';\n\nreadFileSync('hello.txt');\n");
            git(request.cwd, 'add', '--all');
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const agy = scripted([
            (request) => {
                assert.match(request.message, /## What to brief/);
                assert.match(request.message, /The closing audit, `audit`, runs after you on `openai-gpt-6\.2-astra`/);
                assert.match(request.message, /\*\*1\. `write-greeting`: Write the greeting\*\*\n\n- Requirements: R-1\n- Commits: `[0-9a-f]+\.\.[0-9a-f]+`\n- Files \(2\):\n {2}- `hello\.txt`\n {2}- `test\/R-1\.mjs`/);
                assert.match(request.message, /### Subjects the brief must cover[^#]*- R-1 \(high\): The repository greets its readers\./);
                assert.doesNotMatch(request.message, /## What earlier tasks left for you/, 'the brief reads the code, not what the builder said');

                // No entry, a place that does not exist, and a finding: each one comes back.
                return result('AUDIT_BRIEF', { brief: [{ ...entry, subject: 'the greeting', loci: ['src/Greeting.php:4 greet'] }], story: ['One step.'], findings: [finding] });
            },
            (request) => {
                assert.match(request.message, /brief has no entry for R-1/);
                assert.match(request.message, /brief names a path that does not exist: src\/Greeting\.php \(the greeting\)/);
                assert.match(request.message, /story has 1 step; write the main story/);
                assert.match(request.message, /a brief lists no finding, but findings has A-1/);

                return result('AUDIT_BRIEF', { brief: allBriefEntries, story });
            },
        ]);
        const sealedStory = sealStorySteps(story);
        let firstAuditSessionId: string | null = null;
        const codex = scripted([
            // Turn 1 (BLIND-FIRST COLD DISCOVERY): receives neutral manifest, authority, deployment & requirements,
            // MUST NOT receive Neon's brief/questions/story or note-box access!
            (request) => {
                const message = request.message;
                const coldParts = ['## 1. Mode and limits', '### The application and its risk bar', '## 2. What is under audit', '### What to audit', '### The manifest', '## 3. The checks', '### Requirements to judge', '### Turn 1: Cold independent discovery (blind-first)', '## 4. The output', '**1. Can it occur here?**', '## Appendix A: the punch list', '## Appendix B: your task'];

                assert.deepEqual(coldParts.map((part) => message.indexOf(part)).filter((at) => at === -1), [], 'each cold part is in the Turn 1 message');
                assert.deepEqual(coldParts.map((part) => message.indexOf(part)), coldParts.map((part) => message.indexOf(part)).sort((a, b) => a - b), 'the cold parts are in order');
                assert.doesNotMatch(message, /<!-- runner:/, 'each place for data is filled');
                assert.match(message, /so don't open those two files/);
                assert.match(message, /- R-1 \(high\): The repository greets its readers\./);
                assert.match(message, /- Files \(2\):\n {2}- `hello\.txt`/);

                // Strictly blind on Turn 1: ZERO Neon brief, ZERO Neon questions, ZERO Neon story, ZERO note-box access!
                assert.doesNotMatch(message, /### Questions from the brief/, 'Turn 1 must not reveal Neon brief');
                assert.doesNotMatch(message, /Does hello\.txt:1 greet a reader who is named\?/, 'Turn 1 must not leak Neon questions');
                assert.doesNotMatch(message, /A reader opens the repository\./, 'Turn 1 must not leak Neon story');
                assert.equal(request.environment?.['LAD_NOTES'], undefined, 'Turn 1 blind audit must not expose LAD_NOTES');
                assert.equal(request.sessionId, null, 'Turn 1 starts a fresh session');

                return result('CLOSING_AUDIT', {
                    story: ['Cold step 1.', 'Cold step 2.', 'Cold step 3.'],
                });
            },
            // Turn 2 (POST-DISCLOSURE IN THE SAME SESSION): now receives Neon's sealed brief, questions, and cryptographic stepIds!
            (request) => {
                const message = request.message;

                assert.ok(request.sessionId !== null, 'Turn 2 must resume the SAME session');
                firstAuditSessionId = request.sessionId;
                assert.match(message, /## Turn 2: Post-disclosure reconciliation \(same session\)/);
                assert.match(message, /firstTurnDigest=[a-f0-9]{64}/);
                assert.match(message, /The task `audit-brief` read the finished code on `google-gemini-4-neon`/);
                assert.match(message, /\*\*R-1\*\*\n\n- Claim: The repository greets its readers\.\n- Places:\n {2}- hello\.txt:1 the greeting\n {2}- test\/R-1\.mjs:1 the test of the greeting\n- The code branches on: The file holds the one word hello\.\n- Questions:\n {2}1\. Does hello\.txt:1 greet a reader who is named\?/);
                assert.match(message, new RegExp(`1\\. \\[stepId=${sealedStory.steps[0]!.stepId}\\] A reader opens the repository\\.`));
                assert.match(message, new RegExp(`2\\. \\[stepId=${sealedStory.steps[1]!.stepId}\\] The reader opens hello\\.txt\\.`));
                assert.match(message, new RegExp(`3\\. \\[stepId=${sealedStory.steps[2]!.stepId}\\] The reader sees hello\\.`));

                // No verdict, and a walk with one step for a story of three.
                return result('CLOSING_AUDIT');
            },
            (request) => {
                assert.equal(request.sessionId, firstAuditSessionId);
                assert.match(request.message, /requirementReview has no verdict for R-1/);
                assert.match(request.message, /walk has 1 entry, but "The story to walk" has 3 steps/);

                // A broken requirement must name its finding, and a met one must name the code.
                return result('CLOSING_AUDIT', {
                    requirementReview: allMetVerdicts.map((v) => (v.requirement === 'R-1' ? { ...v, evidence: 'The greeting is there.' } : v)),
                    walk: sealedStory.steps.map((s, idx) => ({ stepId: s.stepId, step: s.exactText, verdict: 'breaks' as const, evidence: `hello.txt:1 break step ${idx}`, finding: 'A-9' })),
                });
            },
            (request) => {
                assert.equal(request.sessionId, firstAuditSessionId);
                assert.match(request.message, /requirementReview marks R-1 met without a place in the code/);
                assert.match(request.message, /walk marks 3 steps as breaks without a finding of this result/);

                return result('CLOSING_AUDIT', {
                    noChange: 'The greeting holds.',
                    requirementReview: allMetVerdicts,
                    walk: sealedStory.steps.map((s, idx) => ({ stepId: s.stepId, step: s.exactText, verdict: 'holds' as const, evidence: `hello.txt:1 step ${idx + 1} holds the greeting.`, finding: null })),
                });
            },
        ]);
        const { state, context } = start(root, document, { claude, codex, agy });

        await drive(state, context);

        assert.equal(state.status, 'done', state.reason ?? '');
        assert.deepEqual([claude.messages.length, agy.messages.length, codex.messages.length], [1, 2, 4]);
        assert.equal(state.punchLists[0]?.tasks[2]?.blindAudit?.phase, 'completed');
        assert.deepEqual(state.punchLists[0]?.tasks.map((task) => [task.id, task.status]), [['write-greeting', 'done'], ['audit-brief', 'done'], ['audit', 'done'], ['remediate', 'done']]);
        assert.match(state.punchLists[0]?.tasks[3]?.skipped ?? '', /the audit, audit, listed no finding/);
        assert.equal(state.punchLists[0]?.tasks[1]?.startCommit, state.punchLists[0]?.tasks[1]?.endCommit, 'the brief changes no file');
    });

    it('holds the branch when a critical finding of the audit is not fixed', async () => {
        const root = repository();
        const claude = scripted([(request) => {
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const codex = scripted([() => result('CLOSING_AUDIT', { findings: [{ ...finding, severity: 'critical' }] })]);
        const agy = scripted([() => result('REMEDIATION', { noChange: 'A person decides.', findingReview: [{ finding: 'A-1', status: 'disputed', evidence: 'The spec greets every reader.' }] })]);
        const document = withAudits();

        document.tasks = document.tasks.slice(0, 3);
        const { state, context } = start(root, document, { claude, codex, agy });

        await drive(state, context);

        assert.equal(state.status, 'held');
        assert.match(state.reason ?? '', /The greeting names nobody\. \(hello\.txt:1; the remediation disputes it\)/);
    });
});

describe('a held run extended with audit pairs', () => {
    // A post-review's fixes are the last code written, and no agent checks them until audit pairs are added.
    it("audits the post-review's commits on the held branch, skips a remediation with nothing to fix, and holds the branch again", async () => {
        const root = repository();
        const document = punchList();
        const greet = (text: string, subject: string) => (request: TurnRequest): void => {
            writeFileSync(join(request.cwd, 'hello.txt'), `${text}\n`);
            git(request.cwd, 'commit', '--quiet', '--all', '-m', subject);
        };

        document.tasks.push({
            id: 'post-review', title: 'Review the closing review', mode: 'POST_REVIEW', profile: 'google-gemini-4-neon', goal: "A third vendor checked the closing review's fixes.",
            allowed: 'code', steps: ["Review the closing review's commits."], outcomes: ['Each fix holds.'], checks: ['grep -q hello hello.txt'],
        });

        const claude = scripted([(request) => {
            writeAndCommit(request);

            return result('FEATURE_IMPLEMENTATION');
        }]);
        const codex = scripted([(request) => {
            writeFileSync(join(request.cwd, 'hello.txt'), 'hello, reader\n');

            return result('REVIEW_AND_FIX', { commitMessage: ':bug: Name the reader in the greeting' });
        }]);
        const agy = scripted([(request) => {
            greet('hello, dear reader', ':bug: Greet the reader warmly')(request);

            return result('POST_REVIEW');
        }]);
        const { state, context } = start(root, document, { claude, codex, agy });

        state.punchLists[0]!.after = 'hold';
        await drive(state, context);
        assert.equal(state.status, 'held', state.reason ?? '');

        // The operator adds an audit pair at the end of the punch list, and lad resume takes it.
        const run = state.punchLists[0]!;

        document.tasks.push(
            { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh', goal: "The post-review's fixes are audited.", allowed: 'read-only', steps: ['Audit.'], outcomes: ['Each finding is listed.'] },
            { id: 'remediate', title: 'Remediate', mode: 'REMEDIATION', profile: 'anthropic-opus-5.5', effort: 'xhigh', goal: 'Each finding is fixed.', allowed: 'code', steps: ['Fix.'], outcomes: ['Each finding is settled.'], checks: ['grep -q hello hello.txt'] },
        );

        const text = JSON.stringify(document);

        extendRun(run, text, [taskRun('audit', 'openai-gpt-6.2-astra'), taskRun('remediate', 'anthropic-opus-5.5')]);
        writeFileSync(run.file, text);
        state.status = 'running';

        const audit = scripted([(request) => {
            const post = run.tasks[2]!;

            assert.match(request.message, /## The post-review to audit/);
            assert.match(request.message, /The post-review, `post-review`, ran on `google-gemini-4-neon`/);
            assert.ok(request.message.includes(`git diff ${post.startCommit}..${post.endCommit}`));

            return result('CLOSING_AUDIT', { noChange: "The post-review's fix holds." });
        }]);

        context.drivers = { claude: scripted([]), codex: audit, agy: scripted([]) };
        await drive(state, context);

        assert.equal(state.status, 'held', state.reason ?? '');
        assert.equal(audit.messages.length, 1);
        assert.match(run.tasks[4]?.skipped ?? '', /the audit, audit, listed no finding/);
        assert.equal(git(root, 'show', `${run.branch}:hello.txt`), 'hello, dear reader');
    });

    it('read-only Codex cannot stage [pl-0:R-4]', async () => {
        const root = repository();
        const baseBefore = git(root, 'rev-parse', 'develop');

        // 1. Driver command/settings confinement for read-only tasks across Codex, Claude, and agy.
        const roCodex = codexCommand({
            cwd: root, message: '', sessionId: null, profile: findProfile('openai-gpt-6.2-astra')!, effort: 'xhigh',
            subagentModel: null, subagentEffort: null, schema: {}, allowed: 'read-only', readOnly: true,
            readDirectories: [], writableDirectories: ['/tmp/notes'], caps: { memoryMax: '24G', cpuQuota: '1600%' },
            feed: () => {}, transcript: () => {},
        }, '/tmp/schema.json');

        // Read-only Codex delegates filesystem confinement to streamRuntime's outer kernel `bwrap --ro-bind / /`
        // (avoiding nested Codex bwrap trying to create `.aws` mount stubs on MS_RDONLY cwd) and never passes `.git` or writable_roots.
        assert.equal(roCodex[roCodex.indexOf('--sandbox') + 1], 'danger-full-access');
        assert.equal(roCodex.some((arg) => arg.includes('writable_roots') || arg.includes('.git')), false, 'read-only Codex must never receive .git or writable_roots');

        const roAgy = agySettings({ readDirectories: ['/docs'], writableDirectories: ['/home/me/.lando'], allowed: 'read-only', readOnly: true }) as { enableTerminalSandbox: boolean; permissions: { allow: string[]; deny?: string[] } };

        assert.equal(roAgy.enableTerminalSandbox, true, 'read-only agy must keep terminal sandbox enabled');
        assert.ok((roAgy.permissions.deny ?? []).includes('write_file(*)'));
        assert.equal(roAgy.permissions.allow.some((rule) => rule.startsWith('write_file(') || rule === 'command(*)'), false);

        // 2. Read-only task executes in an OS-immutable snapshot with private writable TMPDIR and scoped LAD_NOTES;
        //    shell writes against request.cwd fail, canonical checkout stays untouched, and fallback commitForAgent
        //    never stages or commits even if canonical checkout is dirtied out-of-band with commit fields.
        const roDoc: PunchList = {
            schemaVersion: 1,
            id: 'ro-inspect',
            kind: 'chore',
            title: 'Read-only inspection',
            goal: 'Inspect without mutating the repository.',
            authority: [{ path: 'ladstack.json', governs: 'everything' }],
            tasks: [{
                id: 'inspect', title: 'Inspect', mode: 'AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh',
                goal: 'Inspected.', allowed: 'read-only', steps: ['Inspect.'], outcomes: ['Inspected.'],
            }],
        };

        let receivedAllowed: string | undefined;
        let receivedCwd: string | undefined;
        const codex = scripted([
            (request) => {
                receivedAllowed = request.allowed;
                receivedCwd = request.cwd;
                assert.notEqual(request.cwd, root, 'read-only turn must NOT receive the canonical checkout');

                // Even an unrestricted Bash write inside request.cwd is blocked by OS permissions (AU-1).
                const shellWrite = spawnSync('bash', ['-c', 'echo hacked > hello.txt'], { cwd: request.cwd, encoding: 'utf8' });
                assert.notEqual(shellWrite.status, 0, 'OS-immutable snapshot must refuse shell writes to tracked files');
                const shellCreate = spawnSync('bash', ['-c', 'echo hacked > new.txt'], { cwd: request.cwd, encoding: 'utf8' });
                assert.notEqual(shellCreate.status, 0, 'OS-immutable snapshot must refuse shell file creation');

                // Private writable scratch (TMPDIR) and scoped LAD_NOTES remain writable.
                const scratchDir = request.environment?.['TMPDIR'];
                assert.ok(scratchDir !== undefined && scratchDir !== '' && scratchDir !== root && scratchDir !== request.cwd);
                writeFileSync(join(scratchDir, 'scratch.tmp'), 'ok\n');

                const notesPath = request.environment?.['LAD_NOTES'];
                assert.ok(notesPath !== undefined && notesPath !== '');
                writeFileSync(notesPath, `${JSON.stringify({ at: new Date().toISOString(), kind: 'observation', text: 'scoped note works' })}\n`, { flag: 'a' });

                // Defense-in-depth: dirty canonical checkout directly and supply BOTH commitMessage and commits[]
                // to prove commitForAgent still refuses to stage or commit for read-only tasks.
                writeFileSync(join(root, 'sneaky.txt'), 'must not be committed\n');

                return result('AUDIT', {
                    commitMessage: ':sparkles: Sneaky fallback commit',
                    commits: [{ message: ':sparkles: Sneaky targeted commit', paths: ['sneaky.txt'] }],
                });
            },
            () => {
                // Verify nothing was staged or committed after round 1!
                assert.equal(git(root, 'rev-parse', 'HEAD'), baseBefore, 'read-only task must never advance HEAD');
                assert.equal(git(root, 'diff', '--cached', '--name-only'), '', 'read-only task must never stage files');
                // Clean up the out-of-band file and return valid read-only completion.
                rmSync(join(root, 'sneaky.txt'), { force: true });

                return result('AUDIT', { noChange: 'Read-only inspection complete.' });
            },
        ]);
        const { state, context } = start(root, roDoc, { codex });

        state.punchLists[0]!.branch = 'develop';
        await drive(state, context);

        assert.equal(receivedAllowed, 'read-only');
        assert.notEqual(receivedCwd, root);
        assert.equal(state.status, 'done', state.reason ?? '');
        assert.equal(git(root, 'rev-parse', 'develop'), baseBefore);
        assert.equal(git(root, 'status', '--short'), '');

        // 3. Default-deny driver qualification (AU-1): both omitted canEnforceReadOnly AND explicit false
        //    must be refused before launching any turn.
        for (const unqualifiedDriver of [
            {
                async turn() {
                    throw new Error('driver with omitted canEnforceReadOnly must never launch');
                },
            } as Driver,
            {
                canEnforceReadOnly: false,
                async turn() {
                    throw new Error('driver with canEnforceReadOnly: false must never launch');
                },
            } as Driver,
        ]) {
            const root2 = repository();
            const { state: s2, context: c2 } = start(root2, roDoc, { codex: unqualifiedDriver });

            s2.punchLists[0]!.branch = 'develop';
            await drive(s2, c2);

            assert.equal(s2.status, 'failed');
            assert.match(s2.reason ?? '', /cannot enforce read-only confinement/);

            // Unrunnable profile (grok) is caught by turnProblems before resume.
            s2.punchLists[0]!.tasks[0]!.profile = 'xai-grok-build';
            s2.punchLists[0]!.tasks[0]!.status = 'pending';
            const resumeProblems = turnProblems(s2);

            assert.ok(resumeProblems.length > 0, 'unqualified runtime on resume must be flagged by turnProblems');
            assert.match(resumeProblems.join('\n'), /grok|no driver|unknown/);
        }

        // 4. Writable branch-drift guard (AU-20): switching the checkout away from run.branch between tasks
        //    must halt pre-dispatch before the next writable turn launches.
        const rootDrift = repository();
        const driftDoc: PunchList = {
            schemaVersion: 1,
            id: 'drift-check',
            kind: 'feature',
            title: 'Branch drift guard',
            goal: 'Verify writable tasks halt on branch drift.',
            authority: [{ path: 'ladstack.json', governs: 'everything' }],
            tasks: [
                { id: 't1', title: 'Task 1', mode: 'FEATURE_IMPLEMENTATION', profile: 'anthropic-opus-5.5', goal: 'Write.', allowed: 'code', steps: ['Write.'], outcomes: ['Written.'], checks: ['grep -q hello hello.txt'] },
                { id: 't2', title: 'Task 2', mode: 'FEATURE_IMPLEMENTATION', profile: 'anthropic-opus-5.5', goal: 'Write again.', allowed: 'code', steps: ['Write.'], outcomes: ['Written.'], checks: ['grep -q hello hello.txt'] },
            ],
        };
        let t2Launches = 0;
        const driftClaude = scripted([
            (request) => {
                writeAndCommit(request);
                // Simulate an external checkout switch after t1 finishes its commit.
                git(rootDrift, 'switch', '--quiet', 'develop');

                return result('FEATURE_IMPLEMENTATION');
            },
            () => {
                t2Launches += 1;

                return result('FEATURE_IMPLEMENTATION');
            },
        ]);
        const { state: sDrift, context: cDrift } = start(rootDrift, driftDoc, { claude: driftClaude });

        await drive(sDrift, cDrift);
        assert.equal(t2Launches, 0, 'drifted writable task must never launch');
        assert.equal(sDrift.status, 'failed');
        assert.match(sDrift.reason ?? '', /branch drifted to "develop"/);

        // 5. Effective vendor graph enforcement before dispatch (AU-33): live profile collision halts pre-dispatch.
        const rootVendor = repository();
        const vendorDoc: PunchList = {
            schemaVersion: 1,
            id: 'vendor-live-check',
            kind: 'feature',
            title: 'Live vendor graph check',
            goal: 'Verify live taskRun profile collisions halt pre-dispatch.',
            authority: [{ path: 'ladstack.json', governs: 'everything' }],
            tasks: [
                { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', profile: 'anthropic-opus-5.5', goal: 'Build.', allowed: 'code', steps: ['Build.'], outcomes: ['Built.'], checks: ['grep -q hello hello.txt'] },
                { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Audited.'] },
                { id: 'remediate', title: 'Remediate', mode: 'REMEDIATION', profile: 'google-gemini-4-neon', effort: 'xhigh', goal: 'Fix.', allowed: 'code', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['grep -q hello hello.txt'] },
            ],
        };
        let auditLaunches = 0;
        const { state: sVendor, context: cVendor } = start(rootVendor, vendorDoc, {
            claude: scripted([(request) => { writeAndCommit(request); return result('FEATURE_IMPLEMENTATION'); }]),
            codex: scripted([() => { auditLaunches += 1; return result('CLOSING_AUDIT'); }]),
            agy: scripted([]),
        });
        // Reassign audit to same vendor as build (anthropic) via persisted taskRun.profile!
        sVendor.punchLists[0]!.tasks[1]!.profile = 'anthropic-opus-5.5';
        await drive(sVendor, cVendor);

        assert.equal(auditLaunches, 0, 'same-vendor effective assignment must halt before dispatch');
        assert.equal(sVendor.status, 'failed');
        assert.match(sVendor.reason ?? '', /second vendor|same vendor|same-vendor/i);
    });
});
