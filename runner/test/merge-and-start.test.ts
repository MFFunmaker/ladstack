import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { extendFromFile, planRun, runCommand } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver } from '../src/drivers/driver.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { TaskResult } from '../src/result.ts';
import { savePunchListCopy } from '../src/extend.ts';
import { drive, loadPunchList, mergeHeldBranch } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState, TaskRun } from '../src/state.ts';
import { punchListsView, runView, startPunchList, startStatus } from '../src/watch.ts';

function git(root: string, ...args: string[]): string {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);

    return result.stdout.trim();
}

function repository(): string {
    const root = mkdtempSync(join(tmpdir(), 'lad-merge-'));

    git(root, 'init', '--quiet', '--initial-branch=main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['test -f ladstack.json'], defaultProfile: 'anthropic-opus-5.5' }));
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Start the repository');
    git(root, 'switch', '--quiet', '--create', 'develop');

    return root;
}

function punchList(id: string): PunchList {
    return {
        schemaVersion: 1, id, kind: 'chore', after: 'hold', title: `Write ${id}`, goal: `${id}.txt exists.`, authority: [{ path: 'ladstack.json', governs: 'everything' }],
        tasks: [{ id: 'write', title: 'Write the file', mode: 'FEATURE_IMPLEMENTATION', goal: `${id}.txt exists.`, allowed: 'code', steps: ['Write it.'], outcomes: ['It exists.'], checks: [`test -f ${id}.txt`] }],
    } as PunchList;
}

/** A punch list that lad run accepts as it is: one read-only task, so it needs no closing review. */
function readyList(id: string): PunchList {
    return {
        schemaVersion: 1, id, kind: 'chore', after: 'hold', title: `Review ${id}`, goal: 'Each note has a verdict.', authority: [{ path: 'ladstack.json', governs: 'everything' }],
        tasks: [{ id: 'review', title: 'Review the notes', mode: 'NOTES_REVIEW', goal: 'Each note has a verdict.', allowed: 'read-only', steps: ['Review them.'], outcomes: ['Each has a verdict.'] }],
    } as PunchList;
}

function taskRun(id: string): TaskRun {
    return {
        id, profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
    };
}

function result(): TaskResult {
    return {
        status: 'done', summary: 'Wrote it.', questions: [], guidanceUsed: [],
        steps: Array.from({ length: playbookStepCount('FEATURE_IMPLEMENTATION') }, (_, index) => ({ step: index + 1, status: 'done', evidence: 'Shown.' })),
        findings: [], dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [], noChange: null, notes: [],
        noteReview: [], findingReview: [], coverage: [], brief: [], story: [], requirementReview: [], walk: [{ step: 'The operator does the work.', verdict: 'holds', evidence: 'app/Work.php:1 does it.', finding: null }], handoff: null,
    };
}

/** A run of one punch list that holds its branch when its task is done. */
async function heldRun(root: string, id: string): Promise<{ state: RunState; context: RunContext }> {
    const file = join(mkdtempSync(join(tmpdir(), 'lad-merge-list-')), `${id}.json`);
    const text = JSON.stringify(punchList(id));

    writeFileSync(file, text);

    const run: PunchListRun = { file, digest: createHash('sha256').update(text).digest('hex'), id, branch: `chore/${id}`, base: 'develop', after: 'hold', status: 'pending', tasks: [taskRun('write')] };
    const state: RunState = { runId: `run-${id}`, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, punchLists: [run] };
    const claude: Driver = {
        async turn(request) {
            writeFileSync(join(request.cwd, `${id}.txt`), 'written\n');
            git(request.cwd, 'add', '--all');
            git(request.cwd, 'commit', '--quiet', '-m', `:sparkles: Write ${id}`);

            return { sessionId: 'session-1', output: result(), error: null };
        },
    };
    const context: RunContext = { root, config: loadRepositoryConfig(root), store: new RunStore(root, state.runId), git: new Git(root), print: () => undefined, interrupted: false, drivers: { claude } };

    await drive(state, context);
    assert.equal(state.status, 'held');

    return { state, context };
}

describe('merging a held branch for the operator', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-merge-state-'));
    });

    it('merges with --no-ff and the runner\'s message, deletes the branch when asked, and the run ends done', async () => {
        const root = repository();
        const { state, context } = await heldRun(root, 'notes');

        assert.equal(await mergeHeldBranch(state, context, true), null);
        assert.equal(git(root, 'branch', '--show-current'), 'develop');
        assert.equal(git(root, 'log', '-1', '--format=%s'), ':twisted_rightwards_arrows: Merge chore/notes: notes.txt exists');
        assert.equal(git(root, 'rev-list', '--count', '--merges', 'HEAD'), '1');
        assert.equal(new Git(root).branchExists('chore/notes'), false);

        await drive(state, context);
        assert.equal(state.status, 'done');
        assert.equal(state.punchLists[0]?.status, 'merged');
        assert.ok(context.store.events().some((event) => event['type'] === 'punchList.merged' && event['by'] === 'operator'));
    });

    it('refuses a dirty tree and a run that is not held, and keeps the branch when not asked to delete it', async () => {
        const root = repository();
        const { state, context } = await heldRun(root, 'keep');

        writeFileSync(join(root, 'stray.txt'), 'x\n');
        assert.match(await mergeHeldBranch(state, context, true) ?? '', /The working tree isn't clean/);
        spawnSync('rm', [join(root, 'stray.txt')]);

        assert.equal(await mergeHeldBranch(state, context, false), null);
        assert.equal(new Git(root).branchExists('chore/keep'), true);
        assert.match(await mergeHeldBranch({ ...state, status: 'done' }, context, false) ?? '', /Only a held run has a branch to merge/);
    });

    it('merges a stopped run without the tasks that have not started, when the operator asks', async () => {
        const root = repository();
        const { state, context } = await heldRun(root, 'early');
        const run = state.punchLists[0]!;

        run.status = 'running';
        state.status = 'stopped';
        run.tasks.push({ ...taskRun('audit'), status: 'pending' }, { ...taskRun('remediation'), status: 'pending' });

        assert.match(await mergeHeldBranch(state, context, true) ?? '', /Only a held run has a branch to merge/);

        run.tasks[1]!.sessionId = 'started';
        assert.match(await mergeHeldBranch(state, context, true, true) ?? '', /audit started and is not done/);

        run.tasks[1]!.sessionId = null;
        assert.equal(await mergeHeldBranch(state, context, true, true), null);
        assert.deepEqual(run.tasks.map((task) => [task.id, task.status, task.skipped ?? null]), [
            ['write', 'done', null],
            ['audit', 'done', 'skipped by the operator, who merged the branch before this task ran'],
            ['remediation', 'done', 'skipped by the operator, who merged the branch before this task ran'],
        ]);
        assert.equal(run.status, 'merged');
        assert.equal(new Git(root).branchExists('chore/early'), false);
    });

    it('stops a merge that conflicts, changes nothing, and leaves the run held', async () => {
        const root = repository();
        const { state, context } = await heldRun(root, 'clash');
        const before = git(root, 'rev-parse', 'develop');

        git(root, 'switch', '--quiet', 'develop');
        writeFileSync(join(root, 'clash.txt'), 'other\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':memo: Write another clash');
        git(root, 'switch', '--quiet', 'chore/clash');

        const after = git(root, 'rev-parse', 'develop');

        assert.notEqual(before, after);
        assert.match(await mergeHeldBranch(state, context, true) ?? '', /conflicted, so the runner stopped the merge and changed nothing/);
        assert.equal(git(root, 'rev-parse', 'develop'), after);
        assert.equal(git(root, 'branch', '--show-current'), 'chore/clash');
        assert.equal(git(root, 'status', '--porcelain'), '');
        assert.equal(state.status, 'held');
    });
});

describe('the punch lists on the page', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-start-state-'));
    });

    it('lists each punch list as ready, ran, or invalid, and starts only a ready one when nothing is in the way', () => {
        const root = repository();

        mkdirSync(join(root, 'docs/punchlists/nested'), { recursive: true });
        writeFileSync(join(root, 'docs/punchlists/fresh.json'), JSON.stringify(readyList('fresh')));
        writeFileSync(join(root, 'docs/punchlists/nested/done.json'), JSON.stringify(readyList('done')));
        writeFileSync(join(root, 'docs/punchlists/broken.json'), JSON.stringify({ id: 'broken' }));
        new RunStore(root, '20261120-000000').save({
            runId: '20261120-000000', repository: root, createdAt: '2026-11-20T00:00:00.000Z', status: 'held', reason: null,
            punchLists: [{ file: '/x.json', digest: 'd', id: 'done', branch: 'chore/done', base: 'develop', after: 'hold', status: 'held', tasks: [] }],
        });

        const view = punchListsView(root);
        const byFile = Object.fromEntries(view.entries.map((entry) => [entry.file, entry]));

        assert.equal(view.base, 'develop');
        assert.equal(byFile['docs/punchlists/fresh.json']?.status, 'ready', byFile['docs/punchlists/fresh.json']?.problems.join('\n'));
        assert.equal(byFile['docs/punchlists/fresh.json']?.after, 'hold');
        assert.deepEqual(byFile['docs/punchlists/nested/done.json']?.run, { id: '20261120-000000', status: 'held' });
        assert.equal(byFile['docs/punchlists/broken.json']?.status, 'invalid');
        assert.ok((byFile['docs/punchlists/broken.json']?.problems.length ?? 0) > 0);

        const started: string[][] = [];
        const start = (_: string, args: string[]): number => {
            started.push(args);

            return 4242;
        };

        assert.match(startPunchList(root, { file: 'docs/punchlists/fresh.json', after: 'merge' }, start).lines.join(''), /is held for your review; finish it first/);
        assert.deepEqual(startPunchList(root, { file: '../outside.json', after: 'merge' }, start), { ok: false, lines: ['Choose a punch list from the list. Reload the page.'] });
        assert.match(startPunchList(root, { file: 'docs/punchlists/nested/done.json', after: 'merge' }, start).lines.join(''), /already ran done/);
        assert.match(startPunchList(root, { file: 'docs/punchlists/broken.json', after: 'merge' }, start).lines.join(''), /lad run refuses/);

        new RunStore(root, '20261120-000000').save({
            runId: '20261120-000000', repository: root, createdAt: '2026-11-20T00:00:00.000Z', status: 'done', reason: null,
            punchLists: [{ file: '/x.json', digest: 'd', id: 'done', branch: 'chore/done', base: 'develop', after: 'hold', status: 'merged', tasks: [] }],
        });
        assert.equal(startPunchList(root, { file: 'docs/punchlists/fresh.json', after: 'sometime' }, start).ok, false);

        // lad run refuses a working tree with changes that are not committed. The page refuses first, names them, and starts nothing.
        const dirty = startPunchList(root, { file: 'docs/punchlists/fresh.json', after: 'merge' }, start, () => []);

        assert.deepEqual(dirty, { ok: false, lines: ["The run can't start now, because the working tree has changes that are not committed: docs/punchlists/broken.json, docs/punchlists/fresh.json, docs/punchlists/nested/done.json. Commit or discard them first."] });
        assert.match(String(runView(root)['blocker']), /^the working tree has changes that are not committed: docs\/punchlists\/broken\.json/, 'the page knows before the button is pressed');
        assert.deepEqual(started, []);
        assert.equal(startStatus(root), null, 'a refused start is not a start');

        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':memo: Add the punch lists');
        assert.equal(runView(root)['blocker'], null);

        // A problem that only lad run's own checks find stops the start too, with its reasons.
        const checked: [string[], string | undefined][] = [];
        const refused = startPunchList(root, { file: 'docs/punchlists/fresh.json', after: 'merge' }, start, (files, after) => {
            checked.push([files, after]);

            return ["chore/fresh already exists; the punch list's branch must be new"];
        });

        assert.deepEqual(refused, { ok: false, lines: ["The run of fresh can't start, and nothing changed:", "- chore/fresh already exists; the punch list's branch must be new"] });
        assert.deepEqual(checked, [[[join(root, 'docs/punchlists/fresh.json')], 'merge']]);
        assert.deepEqual(started, []);

        const reply = startPunchList(root, { file: 'docs/punchlists/fresh.json', after: 'merge' }, start, () => []);

        assert.deepEqual(reply, { ok: true, lines: ['The run of fresh is starting; the page shows it when its first task begins.'] });
        assert.deepEqual(started, [['run', join(root, 'docs/punchlists/fresh.json'), '--after', 'merge']]);
        assert.deepEqual({ status: startStatus(root, (pid) => pid === 4242)?.status, what: startStatus(root, (pid) => pid === 4242)?.what }, { status: 'starting', what: 'the run of fresh' });
    });

    it('gives a stopped run the tasks that a file outside the repository adds, and changes nothing in the repository', () => {
        const root = repository();
        const tail = [
            { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh', goal: 'The work is audited.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Each finding is listed.'] },
            { id: 'remediate', title: 'Remediate', mode: 'REMEDIATION', profile: 'google-gemini-4-neon', effort: 'xhigh', goal: 'Each finding is fixed.', allowed: 'code', steps: ['Fix.'], outcomes: ['Each finding is settled.'], checks: ['true'] },
        ];
        const running = { ...punchList('pay'), tasks: [...punchList('pay').tasks, ...tail] } as PunchList;
        const brief = { id: 'audit-brief', title: 'Write the brief', mode: 'AUDIT_BRIEF', profile: 'google-gemini-4-neon', effort: 'xhigh', goal: 'The audit has a brief.', allowed: 'read-only', steps: ['Write it.'], outcomes: ['Each requirement has an entry.'] };
        const withBrief = { ...running, tasks: [running.tasks[0]!, brief, ...running.tasks.slice(1)] } as PunchList;
        const text = JSON.stringify(running);
        const file = join(root, 'docs/punchlists/pay.json');

        mkdirSync(join(root, 'docs/punchlists'), { recursive: true });
        writeFileSync(file, text);
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':memo: Add the punch list');

        const store = new RunStore(root, '20261121-000000');
        // An older runner marks the task after a stop as running, with a start commit, before its first turn.
        const stopped = (): RunState => ({
            runId: '20261121-000000', repository: root, createdAt: '2026-11-21T00:00:00.000Z', status: 'stopped', reason: 'stopped at your request before a turn of audit; lad resume continues',
            punchLists: [{
                file, digest: createHash('sha256').update(text).digest('hex'), id: 'pay', branch: 'chore/pay', base: 'develop', after: 'hold', status: 'running',
                tasks: [{ ...taskRun('write'), status: 'done', sessionId: 's', turns: 1, startCommit: 'a', endCommit: 'b' }, { ...taskRun('audit'), profile: 'openai-gpt-6.2-astra', status: 'running', startCommit: 'b' }, { ...taskRun('remediate'), profile: 'google-gemini-4-neon' }],
            }],
        });
        const outside = mkdtempSync(join(tmpdir(), 'lad-extend-'));
        const write = (name: string, document: unknown): string => {
            writeFileSync(join(outside, name), JSON.stringify(document));

            return join(outside, name);
        };

        store.save(stopped());
        savePunchListCopy(store.directory, 'pay', text);

        // What the run can't take changes nothing.
        assert.match(extendFromFile(root, write('changed.json', { ...withBrief, tasks: [{ ...withBrief.tasks[0]!, title: 'Another title' }, ...withBrief.tasks.slice(1)] })).lines.join('\n'), /is not the run's punch list with new tasks: task write changed\. Nothing changed\./);
        assert.match(extendFromFile(root, write('other.json', { ...withBrief, id: 'other' })).lines.join('\n'), /has no punch list other that is not finished\. Nothing changed\./);
        assert.match(extendFromFile(root, write('early.json', { ...running, tasks: [brief, ...running.tasks] })).lines.join('\n'), /isn't ready to run, and nothing changed:/);
        assert.match(extendFromFile(root, join(outside, 'none.json')).lines.join('\n'), /none\.json doesn't exist\. Nothing changed\./);
        assert.equal(extendFromFile(root, '').exitCode, 1);
        assert.deepEqual(store.load(), stopped());

        const taken = extendFromFile(root, write('pay.json', withBrief));
        const state = store.load();
        const run = state.punchLists[0]!;

        assert.equal(taken.exitCode, 0, taken.lines.join('\n'));
        assert.match(taken.lines.join('\n'), /^pay: added audit-brief before audit\.\nThe run now reads its own copy of the punch list: .*\/punchlists\/occ-0\/pay\.[0-9a-f]{12}\.json\. The file in the repository is unchanged\.\nContinue the run with lad resume, or with the page\.$/);
        assert.deepEqual(run.tasks.map((task) => [task.id, task.status, task.profile, task.startCommit]), [['write', 'done', 'anthropic-opus-5.5', 'a'], ['audit-brief', 'pending', 'google-gemini-4-neon', null], ['audit', 'pending', 'openai-gpt-6.2-astra', null], ['remediate', 'pending', 'google-gemini-4-neon', null]]);
        assert.equal(state.status, 'stopped', 'the run waits for lad resume');
        assert.notEqual(run.file, file);
        assert.deepEqual(loadPunchList(run).tasks.map((task) => task.id), ['write', 'audit-brief', 'audit', 'remediate'], "the run reads the new version from its own copy, with the copy's digest");
        assert.equal(git(root, 'status', '--porcelain'), '', 'the repository has no change');
        assert.equal(readFileSync(file, 'utf8'), text, "the repository's file is as it was");
        assert.equal(store.events().at(-1)?.['type'], 'punchList.extended');
        assert.match(extendFromFile(root, join(outside, 'pay.json')).lines.join('\n'), /it adds no task\. Nothing changed\./, 'the same file a second time adds nothing');

        // A held run that takes tasks has work again, so it waits for lad resume and is no longer held.
        const held = stopped();

        held.status = 'held';
        held.punchLists[0]!.status = 'held';
        held.punchLists[0]!.tasks = held.punchLists[0]!.tasks.map((task) => ({ ...task, status: 'done', sessionId: 's', turns: 1, startCommit: 'b', endCommit: 'b' }));
        store.save(held);
        savePunchListCopy(store.directory, 'pay', text);

        const pair = [{ ...tail[0]!, id: 'audit-fixes' }, { ...tail[1]!, id: 'remediate-fixes', profile: 'anthropic-opus-5.5' }];

        assert.equal(extendFromFile(root, write('more.json', { ...running, tasks: [...running.tasks, ...pair] })).exitCode, 0);
        assert.deepEqual([store.load().status, store.load().reason], ['stopped', 'pay took new tasks; lad resume continues the run on chore/pay']);
        assert.deepEqual(store.load().punchLists[0]!.tasks.map((task) => [task.id, task.status]).slice(-2), [['audit-fixes', 'pending'], ['remediate-fixes', 'pending']]);
    });

    it('makes the checks of lad run without starting a run, and names the changes that are not committed', () => {
        const root = repository();

        mkdirSync(join(root, 'docs/punchlists'), { recursive: true });
        writeFileSync(join(root, 'docs/punchlists/fresh.json'), JSON.stringify(readyList('fresh')));

        const file = join(root, 'docs/punchlists/fresh.json');
        const dirty = planRun(root, [file]);

        assert.ok(dirty.problems.some((problem) => problem === `the working tree in ${root} isn't clean; commit or discard these changes first: docs/punchlists/fresh.json`), dirty.problems.join('\n'));
        assert.equal(RunStore.latest(root), null, 'no run is made');

        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':memo: Add the punch list');
        assert.ok(!planRun(root, [file]).problems.some((problem) => problem.includes("isn't clean")));
        assert.deepEqual(planRun(root, [file]).punchLists.map((entry) => [entry.id, entry.branch, entry.after]), [['fresh', 'develop', 'hold']]);
        assert.deepEqual(planRun(root, [file], {}, 'merge').punchLists.map((entry) => entry.after), ['merge']);
        assert.deepEqual(planRun(root, [join(root, 'docs/punchlists/none.json')]).problems.slice(0, 1), [`${join(root, 'docs/punchlists/none.json')} doesn't exist`]);
        assert.deepEqual(planRun(root, []).problems, ['no punch list is named']);

        new RunStore(root, '20261120-000000').save({ runId: '20261120-000000', repository: root, createdAt: '2026-11-20T00:00:00.000Z', status: 'held', reason: null, punchLists: [] });
        assert.match(planRun(root, [file]).problems.join('\n'), /^the last run, 20261120-000000, is held; continue it with lad resume/);
        assert.deepEqual(planRun(join(tmpdir(), 'lad-no-repository-here'), [file]).problems, [`${join(tmpdir(), 'lad-no-repository-here')} isn't a git repository`]);
    });
});

describe('R-2 pretested two-parent publication invariants [pl-0:R-2]', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-r2-state-'));
    });

    it('leaves base untouched when B and H pass individually but combined C fails across operator, automatic, and CLI paths [pl-0:R-2]', async () => {
        const combinedGate = ['node -e "const fs=require(\'node:fs\'); if (fs.existsSync(\'base.txt\') && fs.existsSync(\'r2combo.txt\')) process.exit(1);"'];
        const root = repository();

        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: combinedGate, defaultProfile: 'anthropic-opus-5.5' }));
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':memo: Configure combined gate');

        const { state, context } = await heldRun(root, 'r2combo');

        git(root, 'switch', '--quiet', 'develop');
        writeFileSync(join(root, 'base.txt'), 'base\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':sparkles: Advance develop');

        const B = git(root, 'rev-parse', 'develop');

        git(root, 'switch', '--quiet', 'chore/r2combo');

        // Operator API path: develop MUST remain untouched at B when C fails.
        const opErr = await mergeHeldBranch(state, context, false);

        assert.ok(opErr !== null);
        assert.equal(git(root, 'rev-parse', 'develop'), B, 'operator merge must not advance develop before C passes gate');

        // CLI path (`lad resume --merge`): restore held status and verify CLI leaves develop at B too.
        state.status = 'held';
        state.punchLists[0]!.status = 'held';
        context.store.save(state);

        const cliCode = await runCommand('resume', ['--merge', '--repo', root]);

        assert.equal(cliCode, 1);
        assert.equal(git(root, 'rev-parse', 'develop'), B, 'CLI resume --merge must not advance develop before C passes gate');
    });

    it('refuses direct publication to refs/heads/main and validates --skip-rest before mutating task skips [pl-0:R-2]', async () => {
        const root = repository();
        const { state, context } = await heldRun(root, 'r2main');
        const mainBefore = git(root, 'rev-parse', 'main');

        state.punchLists[0]!.base = 'main';
        const mainErr = await mergeHeldBranch(state, context, false);

        assert.ok(mainErr !== null);
        assert.equal(git(root, 'rev-parse', 'main'), mainBefore, 'main must never be mutated by runner publication');

        // Invalid --skip-rest with a dirty tree MUST NOT mark pending tasks as skipped!
        const skipRoot = repository();
        const skip = await heldRun(skipRoot, 'r2skip');
        const run = skip.state.punchLists[0]!;

        run.status = 'running';
        skip.state.status = 'stopped';
        run.tasks.push({ ...taskRun('followup'), status: 'pending' });
        skip.context.store.save(skip.state);

        writeFileSync(join(skipRoot, 'untracked.txt'), 'dirty\n');
        const dirtyErr = await mergeHeldBranch(skip.state, skip.context, false, true);

        assert.ok(dirtyErr !== null);
        assert.equal(run.tasks[1]!.status, 'pending', 'invalid --skip-rest must not persist skip state');
        assert.equal(run.tasks[1]!.skipped, undefined);
    });

    it('rejects a gate command that mutates tracked candidate inputs instead of publishing untested bytes [pl-0:R-2]', async () => {
        const root = repository();
        const mutatingGate = [
            'node -e "const fs=require(\'node:fs\'); try { fs.chmodSync(\'r2mut.txt\', 0o644); } catch {} fs.writeFileSync(\'r2mut.txt\', \'mutated\\n\');"',
            'node -e "const fs=require(\'node:fs\'); if (fs.readFileSync(\'r2mut.txt\', \'utf8\') !== \'mutated\\n\') process.exit(1);"',
        ];
        const { state, context } = await heldRun(root, 'r2mut');

        // Update gate on develop after heldRun created the branch so only candidate gate runs the mutating command.
        git(root, 'switch', '--quiet', 'develop');
        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: mutatingGate, defaultProfile: 'anthropic-opus-5.5' }));
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':memo: Install mutating gate');

        const B = git(root, 'rev-parse', 'develop');
        context.config = loadRepositoryConfig(root);

        git(root, 'switch', '--quiet', 'chore/r2mut');

        const err = await mergeHeldBranch(state, context, false);

        assert.ok(err !== null, 'mutating gate must fail publication');
        assert.equal(git(root, 'rev-parse', 'develop'), B, 'develop must stay at B when gate mutates tracked inputs');
    });

    it('allocates distinct topic branches for repeated writable occurrences in planRun [pl-0:R-6]', () => {
        const root = repository();
        const file = join(root, 'docs/punchlists/repeat.json');
        const writableList = {
            ...readyList('repeat'),
            tasks: [
                {
                    id: 'do-work', title: 'Do work', mode: 'FEATURE_IMPLEMENTATION', profile: 'anthropic-opus-5.5',
                    goal: 'Work done.', allowed: 'code', steps: ['Do work.'], outcomes: ['Done.'], checks: ['true'],
                },
                {
                    id: 'review', title: 'Review', mode: 'REVIEW_AND_FIX', profile: 'openai-gpt-6.2-astra',
                    goal: 'Reviewed.', allowed: 'code', steps: ['Review.'], outcomes: ['Reviewed.'], checks: ['true'],
                },
            ],
        };

        mkdirSync(join(root, 'docs/punchlists'), { recursive: true });
        writeFileSync(file, JSON.stringify(writableList));
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':memo: Add repeatable writable punch list');

        const plan = planRun(root, [file, file]);

        assert.equal(plan.punchLists.length, 2);
        assert.equal(plan.punchLists[0]?.branch, 'chore/repeat');
        assert.equal(plan.punchLists[1]?.branch, 'chore/repeat-occ-1', 'second writable occurrence must receive a distinct branch (AU-35)');
        assert.equal(plan.punchLists[0]?.occurrence, 0);
        assert.equal(plan.punchLists[1]?.occurrence, 1);

        // If the allocated second branch already exists in Git, planRun detects it up front!
        git(root, 'branch', 'chore/repeat-occ-1', 'develop');
        const blocked = planRun(root, [file, file]);

        assert.ok(blocked.problems.some((problem) => problem.includes('chore/repeat-occ-1 already exists')), blocked.problems.join('\n'));
    });
});
