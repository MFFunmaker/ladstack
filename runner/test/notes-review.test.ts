import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver, TurnRequest } from '../src/drivers/driver.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { notesCommand } from '../src/ledger-command.ts';
import { notesToCheck, readLedger, recordReviews, reviewFromNotes } from '../src/ledger.ts';
import { notesToCheckSection } from '../src/prompt.ts';
import type { PunchList } from '../src/punch-list.ts';
import { validatePunchListText } from '../src/punch-list.ts';
import type { TaskResult } from '../src/result.ts';
import { drive } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState, TaskRun } from '../src/state.ts';
import { ledgerAction, ledgerView, runView, startStatus } from '../src/watch.ts';

function git(root: string, ...args: string[]): string {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);

    return result.stdout.trim();
}

function taskRun(id: string, overrides: Partial<TaskRun> = {}): TaskRun {
    return {
        id, profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's', startCommit: 'a', endCommit: 'b', rounds: 0, turns: 1, result: null,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false, ...overrides,
    };
}

/** A repository on develop, with an earlier run whose task left three follow-ups in the ledger. */
function repository(): string {
    const root = mkdtempSync(join(tmpdir(), 'lad-notes-review-'));

    git(root, 'init', '--quiet', '--initial-branch=main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Start the repository');
    git(root, 'switch', '--quiet', '--create', 'develop');
    saveRun(root, 'done');

    return root;
}

function saveRun(root: string, status: RunState['status']): void {
    new RunStore(root, '20261119-010951').save({
        runId: '20261119-010951', repository: root, createdAt: '2026-11-19T01:09:51.000Z', status, reason: null,
        punchLists: [{
            file: '/x.json', digest: 'd', id: 'slice', branch: 'feature/slice', base: 'develop', after: 'merge', status: 'merged',
            tasks: [taskRun('old', { result: { notes: ['The total counts minutes twice.', 'The agent could not run the browser suite.', 'Name the zone in the email.'] } as TaskResult })],
        }],
    });
}

function result(overrides: Partial<TaskResult> = {}): TaskResult {
    return {
        status: 'done', summary: 'Reviewed the notes.', questions: [], guidanceUsed: [],
        steps: Array.from({ length: playbookStepCount('NOTES_REVIEW') }, (_, index) => ({ step: index + 1, status: 'done', evidence: 'Checked.' })),
        findings: [], dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [], noChange: null, notes: [],
        noteReview: [], findingReview: [], coverage: [], brief: [], story: [], requirementReview: [], walk: [{ step: 'The operator does the work.', verdict: 'holds', evidence: 'app/Work.php:1 does it.', finding: null }], handoff: null, ...overrides,
    };
}

describe('the notes review', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-notes-review-state-'));
    });

    it('is a valid read-only punch list with the chosen settings, and leaves the notes offered until its verdicts', () => {
        const root = repository();
        const notes = readLedger(root);
        const made = reviewFromNotes(root, notes, { profile: 'openai-gpt-6.2-astra', effort: 'xhigh', subagentProfile: null, subagentEffort: 'high' });
        const text = readFileSync(made.file, 'utf8');
        const list = JSON.parse(text) as PunchList;

        assert.deepEqual([list.tasks.length, list.tasks[0]?.mode, list.tasks[0]?.allowed, list.tasks[0]?.profile, list.tasks[0]?.effort], [1, 'NOTES_REVIEW', 'read-only', 'openai-gpt-6.2-astra', 'xhigh']);
        assert.deepEqual(list.tasks[0]?.subagents, { effort: 'high' });
        assert.deepEqual(validatePunchListText(text, { repositoryRoot: root }).findings.filter((finding) => finding.severity === 'error'), []);
        assert.deepEqual(readLedger(root).map((note) => note.status), ['offered', 'offered', 'offered']);
        assert.deepEqual(notesToCheck(root, 'any', list, list.tasks[0]!).map((note) => note.handle), notes.map((note) => note.handle));
        assert.match(notesToCheckSection(list.tasks[0]!, notes).join('\n'), /`no-action` when it holds or records a fact but asks for no change/);

        const writable = { ...list, tasks: [{ ...list.tasks[0]!, allowed: 'code' }] };

        assert.ok(validatePunchListText(JSON.stringify(writable), { repositoryRoot: root }).findings.some((finding) => /a notes review gives verdicts and changes no file/.test(finding.message)));
    });

    it('applies each verdict: act keeps the note offered, no action dismisses it with the reason, outdated resolves it', () => {
        const root = repository();
        const [act, none, old] = readLedger(root);

        recordReviews(root, 'review-run', 'review-notes', [act!, none!, old!], [
            { note: act!.handle, status: 'open', evidence: 'High: the board total adds minutes twice (app/Hours.php:40).' },
            { note: none!.handle, status: 'no-action', evidence: 'A note about the agent\'s own environment.' },
            { note: old!.handle, status: 'resolved', evidence: 'Commit abc1234 names the zone.' },
        ]);

        const [after1, after2, after3] = readLedger(root);

        assert.deepEqual([after1!.status, after2!.status, after3!.status], ['offered', 'dismissed', 'resolved']);
        assert.deepEqual(after2!.history.at(-1), { at: after2!.history.at(-1)!.at, keys: [none!.key], kind: 'dismissed', reason: 'A note about the agent\'s own environment.', run: 'review-run', task: 'review-notes' });
        assert.equal(after1!.history.at(-1)?.kind, 'confirmed');
    });

    it('lad notes review writes the punch list for chosen or all offered notes, and refuses settings that cannot run', () => {
        const root = repository();
        const [one] = readLedger(root);
        const out: string[] = [];
        const errors: string[] = [];
        const write = process.stderr.write.bind(process.stderr);
        const run = (...args: string[]): number => notesCommand([...args, '--repo', root], (text) => out.push(text));

        process.stderr.write = ((text: string) => errors.push(text) > 0) as typeof process.stderr.write;

        try {
            assert.equal(run('review'), 1);
            assert.equal(run('review', one!.handle, '--all'), 1);
            assert.equal(run('review', '--all', '--profile', 'openai-gpt-6.2-astra', '--effort', 'low'), 1);
            assert.match(errors.join(''), /effort "low" is not one that openai-gpt-6\.2-astra takes/);
            assert.equal(run('review', '--all', '--profile', 'openai-gpt-6.2-astra', '--effort', 'xhigh'), 0);
        } finally {
            process.stderr.write = write;
        }

        assert.match(out.at(-1) ?? '', /for 3 notes, on openai-gpt-6\.2-astra at xhigh\. Its task changes no file, so it runs on the base branch\.\nRun it with: lad run /);
    });

    it('starts from the page with the chosen settings only when no other run is in the way, and writes nothing otherwise', () => {
        const root = repository();
        const handles = readLedger(root).map((note) => note.handle);
        const started: string[][] = [];
        const start = (_: string, args: string[]): void => void started.push(args);
        // What lad run's own checks say about the review's punch list. The page asks them before it starts the run.
        let refusals: string[] = [];
        const checked: string[][] = [];
        const check = (files: string[]): string[] => {
            checked.push(files);

            return refusals;
        };
        const body = { action: 'review', handles, profile: 'openai-gpt-6.2-astra', effort: 'xhigh', subagentProfile: '', subagentEffort: '' };
        const nothingRecorded = (): boolean => readLedger(root).every((note) => note.history.length === 0);
        const plans = join(process.env['XDG_STATE_HOME']!, 'ladstack');
        const planFiles = (): string[] => readdirSync(plans, { recursive: true, encoding: 'utf8' }).filter((path) => path.includes('review-notes-'));

        saveRun(root, 'held');
        assert.deepEqual(ledgerAction(root, body, start, check), { ok: false, lines: ["The review can't start now, because the latest run, 20261119-010951, is held for your review; finish it first (merge its branch with the Merge button at the top)."] });
        assert.ok(nothingRecorded(), 'a review that cannot start records nothing');

        saveRun(root, 'done');
        assert.equal(ledgerAction(root, { ...body, effort: 'low' }, start, check).ok, false);

        // lad run refuses a working tree with changes that are not committed, so the page refuses first and names them.
        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5', base: 'develop' }));
        writeFileSync(join(root, 'scratch.txt'), 'not committed');
        assert.deepEqual(ledgerAction(root, body, start, check), { ok: false, lines: ["The review can't start now, because the working tree has changes that are not committed: ladstack.json, scratch.txt. Commit or discard them first."] });
        assert.ok(nothingRecorded(), 'no note is marked as in review');
        assert.deepEqual(planFiles(), [], 'no review punch list is written');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':wrench: Name the base branch');

        // A problem that only lad run's checks find, such as a program that is not installed: nothing stays behind.
        refusals = ["agy isn't installed, or isn't on this process's PATH"];
        assert.deepEqual(ledgerAction(root, body, start, check), { ok: false, lines: ["The review can't start, and nothing changed:", "- agy isn't installed, or isn't on this process's PATH"] });
        assert.match(checked.at(-1)?.[0] ?? '', /review-notes-\d{8}-\d{6}\.json$/);
        assert.ok(nothingRecorded(), 'no note is marked as in review');
        assert.deepEqual(planFiles(), [], 'the review punch list is removed');
        assert.deepEqual(started, []);

        refusals = [];
        const reply = ledgerAction(root, body, start, check);

        assert.deepEqual(reply, { ok: true, lines: ['The review of 3 notes is starting on openai-gpt-6.2-astra at xhigh; the page shows it when its task begins.'] });
        assert.equal(started[0]?.[0], 'run');
        assert.equal((JSON.parse(readFileSync(started[0]![1]!, 'utf8')) as PunchList).tasks[0]?.effort, 'xhigh');
        assert.ok(readLedger(root).every((note) => note.history.at(-1)?.kind === 'reviewing'), 'the notes are marked when the run starts');
    });

    it('shows a start from the page while its process works, says when it failed, and is silent when its run exists', () => {
        const root = repository();
        const handles = readLedger(root).map((note) => note.handle);
        const body = { action: 'review', handles, profile: 'openai-gpt-6.2-astra', effort: 'xhigh', subagentProfile: '', subagentEffort: '' };
        let log = '';
        const start = (directory: string): number => {
            log = join(directory, 'console.log');

            return 4242;
        };

        assert.equal(startStatus(root), null, 'no start was made');
        assert.equal(ledgerAction(root, body, start, () => []).ok, true);

        const exists = (pid: number): boolean => pid === 4242;
        const plan = (ledgerView(root, exists)['activePlans'] as string[])[0] ?? '';
        const working = startStatus(root, exists);

        assert.match(plan, /^review-notes-\d{8}-\d{6}$/, 'the notes are in review while the run starts');
        assert.deepEqual({ status: working?.status, what: working?.what, plan: working?.plan, lines: working?.lines }, { status: 'starting', what: 'the review of 3 notes', plan, lines: [] });
        assert.equal((runView(root)['start'] as { plan: string } | null)?.plan, plan, 'the run view carries the start');
        assert.equal(runView(root)['blocker'], null, 'nothing blocks a start in a clean tree');

        // The process ended and no run exists: the start failed, and the page shows what the runner wrote.
        writeFileSync(log, "lad run can't start:\n- the working tree in /repo isn't clean\n");

        const failed = startStatus(root, () => false);

        assert.deepEqual({ status: failed?.status, lines: failed?.lines }, { status: 'failed', lines: ["lad run can't start:", "- the working tree in /repo isn't clean"] });
        assert.deepEqual(ledgerView(root, () => false)['activePlans'], [], 'no review is in progress after a failed start');

        // A process that exists for a long time with no run is not a start in progress.
        assert.equal(startStatus(root, () => true, Date.now() + 6 * 60 * 1000)?.status, 'failed');

        // The run exists: the page shows the run, and the start needs no words.
        new RunStore(root, '20261121-120000').save({ runId: '20261121-120000', repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, punchLists: [{ file: '/x.json', digest: 'd', id: plan, branch: 'develop', base: 'develop', after: 'merge', status: 'running', tasks: [] }] });
        assert.equal(startStatus(root, () => false), null);
        assert.deepEqual(ledgerView(root, () => false)['activePlans'], [plan], 'the review is in progress while its run works');
    });

    it('runs on develop with no branch of its own, applies the verdicts, and ends done with nothing to merge', async () => {
        const root = repository();
        const notes = readLedger(root);
        const made = reviewFromNotes(root, notes, { profile: 'anthropic-opus-5.5', effort: 'high', subagentProfile: null, subagentEffort: null });
        const text = readFileSync(made.file, 'utf8');
        const run: PunchListRun = {
            file: made.file, digest: createHash('sha256').update(text).digest('hex'), id: made.id, branch: 'develop', base: 'develop', after: 'merge', status: 'pending',
            tasks: [taskRun('review-notes', { status: 'pending', sessionId: null, startCommit: null, endCommit: null, turns: 0 })],
        };
        const state: RunState = { runId: '20261121-120000', repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, punchLists: [run] };
        const messages: string[] = [];
        const claude: Driver = {
            canEnforceReadOnly: true,
            async turn(request: TurnRequest) {
                messages.push(request.message);

                return {
                    sessionId: 'session-1', error: null, output: result({
                        noteReview: [
                            { note: notes[0]!.handle, status: 'open', evidence: 'High: still adds minutes twice.' },
                            { note: notes[1]!.handle, status: 'no-action', evidence: 'About the agent\'s session.' },
                            { note: notes[2]!.handle, status: 'resolved', evidence: 'Fixed by abc1234.' },
                        ],
                    }),
                };
            },
        };
        const head = git(root, 'rev-parse', 'HEAD');
        const lines: string[] = [];

        await drive(state, { root, config: loadRepositoryConfig(root), store: new RunStore(root, state.runId), git: new Git(root), print: (line) => lines.push(line), interrupted: false, drivers: { claude } });

        assert.equal(state.status, 'done', lines.join('\n'));
        assert.equal(run.status, 'done');
        assert.match(messages[0]!, new RegExp(`- ${notes[0]!.handle} \\[follow-up\\] The total counts minutes twice\\.`));
        assert.equal(git(root, 'branch', '--show-current'), 'develop');
        assert.equal(git(root, 'rev-parse', 'HEAD'), head);
        assert.deepEqual(git(root, 'branch', '--format=%(refname:short)').split('\n').sort(), ['develop', 'main']);
        assert.deepEqual(readLedger(root).map((note) => note.status), ['offered', 'dismissed', 'resolved']);
    });
});
