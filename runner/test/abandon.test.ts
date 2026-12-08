import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { abandonableBranches, abandonRun, extendFromFile, planRun, submit } from '../src/commands.ts';
import { Git } from '../src/git.ts';
import { readLedger } from '../src/ledger.ts';
import { notesFile } from '../src/notes.ts';
import { acquireRepositoryLease } from '../src/ownership.ts';
import type { PunchList } from '../src/punch-list.ts';
import { readRepositoryActivePointer, RunStore } from '../src/state.ts';
import type { RunState, TaskRun } from '../src/state.ts';
import { punchListsView, runView, watchServer } from '../src/watch.ts';

function git(root: string, ...args: string[]): string {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });

    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);

    return res.stdout.trim();
}

function createRepo(): string {
    const root = mkdtempSync(join(tmpdir(), 'lad-abandon-repo-'));

    git(root, 'init', '--quiet', '--initial-branch=main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
        base: 'develop',
        gate: ['node -e "process.exit(0)"'],
        defaultProfile: 'anthropic-opus-5.5',
    }));
    writeFileSync(join(root, 'README.md'), 'init\n');
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Init');
    git(root, 'switch', '--quiet', '--create', 'develop');

    return root;
}

function writePunchList(root: string, id: string, title = `List ${id}`): { file: string; text: string; digest: string } {
    const dir = join(root, 'docs', 'punchlists');

    mkdirSync(dir, { recursive: true });

    const file = join(dir, `${id}.json`);
    const list: PunchList = {
        schemaVersion: 1,
        id,
        title,
        kind: 'feature',
        goal: `Deliver ${id}`,
        authority: [{ path: 'README.md', governs: 'behavior' }],
        after: 'hold',
        tasks: [
            {
                id: 'task-1',
                title: 'First task',
                mode: 'FEATURE_IMPLEMENTATION',
                allowed: 'code',
                profile: 'anthropic-opus-5.5',
                goal: 'Do work',
                steps: ['Do work.'],
                outcomes: ['Work done.'],
                checks: ['test -f README.md'],
                inScope: ['README.md'],
            },
            {
                id: 'closing-audit',
                title: 'Closing audit',
                mode: 'CLOSING_AUDIT',
                allowed: 'read-only',
                profile: 'openai-gpt-6.2-sol',
                goal: 'Audit the branch.',
                steps: ['Audit the branch.'],
                outcomes: ['Audit finished.'],
                dependsOn: ['task-1'],
            },
            {
                id: 'remediation',
                title: 'Remediation',
                mode: 'REMEDIATION',
                allowed: 'code',
                profile: 'anthropic-opus-5.5',
                goal: 'Fix audit findings.',
                steps: ['Fix findings.'],
                outcomes: ['Findings fixed.'],
                checks: ['test -f README.md'],
                inScope: ['README.md'],
                dependsOn: ['closing-audit'],
            },
        ],
    };
    const text = `${JSON.stringify(list, null, 2)}\n`;

    writeFileSync(file, text);
    git(root, 'add', file);
    git(root, 'commit', '--quiet', '-m', `Add ${id}`);

    return { file, text, digest: createHash('sha256').update(text).digest('hex') };
}

function makeTask(id: string, status: TaskRun['status'] = 'pending'): TaskRun {
    return {
        id,
        profile: 'anthropic-opus-5.5',
        status,
        sessionId: null,
        startCommit: null,
        endCommit: null,
        rounds: 0,
        turns: status === 'pending' ? 0 : 1,
        result: null,
        questions: status === 'needs_input' ? [{ question: 'Proceed?', options: ['Yes', 'No'], recommendation: 'Yes', recommended: 0 }] : [],
        runnerQuestion: false,
        nextMessage: null,
        failures: [],
        approvedPackages: [],
        pendingApproval: [],
        reverify: false,
    };
}

function invokeServer(
    handle: (req: IncomingMessage, res: ServerResponse) => void,
    method: string,
    path: string,
    body?: Record<string, unknown>,
    token?: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
    return new Promise((resolvePromise) => {
        const req = new EventEmitter() as IncomingMessage;

        req.method = method;
        req.url = path;
        req.headers = {
            host: 'localhost:4170',
            ...(token === undefined ? {} : { 'x-lad-token': token }),
        };

        let status = 200;
        let raw = '';
        const res = {
            writeHead(code: number) {
                status = code;

                return this;
            },
            end(chunk?: string | Buffer) {
                if (chunk !== undefined) raw += chunk.toString();
                resolvePromise({ status, json: JSON.parse(raw) as Record<string, unknown> });
            },
        } as unknown as ServerResponse;

        handle(req, res);
        if (body !== undefined) {
            req.emit('data', Buffer.from(JSON.stringify(body)));
        }
        req.emit('end');
    });
}

describe('abandoning an unfinished run (CLI and watch UI)', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-abandon-state-'));
    });

    it('abandons a paused run with an empty topic branch, deletes the empty branch, clears active-run.json, and returns the punch list to ready', () => {
        const root = createRepo();
        const pl = writePunchList(root, 'list-empty');

        git(root, 'switch', '--quiet', '--create', 'feature/list-empty', 'develop');

        const store = RunStore.reserve(root);
        const state: RunState = {
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'needs_input',
            reason: 'waiting for operator answer',
            revision: 2,
            punchLists: [{
                file: pl.file,
                digest: pl.digest,
                id: 'list-empty',
                occurrence: 0,
                branch: 'feature/list-empty',
                base: 'develop',
                after: 'hold',
                status: 'running',
                tasks: [makeTask('task-1', 'needs_input')],
            }],
        };

        store.save(state);

        assert.equal(RunStore.unfinished(root).length, 1);
        assert.equal(punchListsView(root).entries[0]?.status, 'ran');

        const branches = abandonableBranches(root, state);

        assert.equal(branches.length, 1);
        assert.equal(branches[0]?.branch, 'feature/list-empty');
        assert.equal(branches[0]?.unmergedCommits, 0);

        const outcome = abandonRun(root, { reason: 'redoing punch list', actor: 'cli' });

        assert.equal(outcome.ok, true, outcome.lines.join('\n'));
        assert.equal(outcome.exitCode, 0);
        assert.deepEqual(outcome.deletedBranches, ['feature/list-empty']);
        assert.deepEqual(outcome.archivedRefs, []);

        const updated = store.load();

        assert.equal(updated.status, 'abandoned');
        assert.match(updated.reason ?? '', /redoing punch list/);
        assert.equal(updated.punchLists[0]?.status, 'abandoned');
        assert.equal(updated.punchLists[0]?.abandoned?.branchAction, 'deleted');
        assert.equal(git(root, 'branch', '--show-current'), 'develop');
        assert.equal(new Git(root).branchExists('feature/list-empty'), false);
        assert.equal(RunStore.unfinished(root).length, 0);

        const pointer = readRepositoryActivePointer(root);

        assert.equal(pointer?.status, 'abandoned');
        assert.equal(pointer?.unfinishedRuns?.length ?? 0, 0);
        assert.equal(punchListsView(root).entries[0]?.status, 'ready');
        assert.equal(runView(root)['blocker'], null);

        // Terminal guards: extend, submit, and second abandon all refuse cleanly.
        assert.equal(submit(root, { kind: 'stop' }).exitCode, 1);
        assert.equal(extendFromFile(root, pl.file).exitCode, 1);
        assert.equal(abandonRun(root).ok, false);

        const events = store.events();

        assert.ok(events.some((ev) => ev['type'] === 'run.abandoned'));
    });

    it('atomically archives unmerged commits under refs/lad/abandoned/... when freeing a branch with commits ahead of base', () => {
        const root = createRepo();
        const pl = writePunchList(root, 'list-commits');

        git(root, 'switch', '--quiet', '--create', 'feature/list-commits', 'develop');
        writeFileSync(join(root, 'README.md'), 'wip commit 1\n');
        git(root, 'add', 'README.md');
        git(root, 'commit', '--quiet', '-m', 'WIP 1');
        writeFileSync(join(root, 'README.md'), 'wip commit 2\n');
        git(root, 'add', 'README.md');
        git(root, 'commit', '--quiet', '-m', 'WIP 2');
        const tipOid = git(root, 'rev-parse', 'HEAD');

        const store = RunStore.reserve(root);
        const state: RunState = {
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'stopped',
            reason: 'stopped at user request',
            revision: 3,
            punchLists: [{
                file: pl.file,
                digest: pl.digest,
                id: 'list-commits',
                occurrence: 0,
                branch: 'feature/list-commits',
                base: 'develop',
                after: 'hold',
                status: 'running',
                tasks: [makeTask('task-1', 'running')],
            }],
        };

        store.save(state);

        const outcome = abandonRun(root, { freeBranches: true });

        assert.equal(outcome.ok, true, outcome.lines.join('\n'));
        assert.equal(outcome.archivedRefs?.length, 1);
        assert.equal(outcome.archivedRefs?.[0]?.unmergedCommits, 2);
        assert.equal(outcome.archivedRefs?.[0]?.tipOid, tipOid);

        const archivedRef = outcome.archivedRefs![0]!.ref;

        assert.match(archivedRef, /^refs\/lad\/abandoned\//);
        assert.equal(new Git(root).resolveExactRef(archivedRef), tipOid);
        assert.equal(new Git(root).branchExists('feature/list-commits'), false);
        assert.equal(git(root, 'branch', '--show-current'), 'develop');
        assert.equal(punchListsView(root).entries[0]?.status, 'ready');
    });

    it('preserves the local branch when --keep-branch / freeBranches: false is used, and refuses to clobber a dirty checkout when freeing', () => {
        const root = createRepo();
        const pl = writePunchList(root, 'list-dirty');

        git(root, 'switch', '--quiet', '--create', 'feature/list-dirty', 'develop');
        writeFileSync(join(root, 'README.md'), 'uncommitted edit\n');

        const store = RunStore.reserve(root);

        store.save({
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'paused',
            reason: 'paused',
            revision: 1,
            punchLists: [{
                file: pl.file,
                digest: pl.digest,
                id: 'list-dirty',
                occurrence: 0,
                branch: 'feature/list-dirty',
                base: 'develop',
                after: 'hold',
                status: 'running',
                tasks: [makeTask('task-1', 'running')],
            }],
        });

        // Default freeBranches: true MUST refuse when primary checkout on topic branch has uncommitted edits.
        const refused = abandonRun(root, { freeBranches: true });

        assert.equal(refused.ok, false);
        assert.match(refused.lines.join('\n'), /uncommitted changes/);
        assert.equal(store.load().status, 'paused');
        assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), 'uncommitted edit\n');

        // Explicitly keeping the branch succeeds without touching uncommitted files or switching branches.
        const kept = abandonRun(root, { freeBranches: false, reason: 'taking over manually' });

        assert.equal(kept.ok, true, kept.lines.join('\n'));
        assert.deepEqual(kept.keptBranches, ['feature/list-dirty']);
        assert.equal(store.load().status, 'abandoned');
        assert.equal(git(root, 'branch', '--show-current'), 'feature/list-dirty');
        assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), 'uncommitted edit\n');
    });

    it('refuses to abandon while another LAD process holds the repository lease', () => {
        const root = createRepo();
        const pl = writePunchList(root, 'list-live');
        const store = RunStore.reserve(root);

        store.save({
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'running',
            reason: null,
            revision: 1,
            punchLists: [{
                file: pl.file,
                digest: pl.digest,
                id: 'list-live',
                occurrence: 0,
                branch: 'feature/list-live',
                base: 'develop',
                after: 'hold',
                status: 'running',
                tasks: [makeTask('task-1', 'running')],
            }],
        });

        const lease = acquireRepositoryLease(root);

        assert.ok(lease !== null);

        try {
            const refused = abandonRun(root);

            assert.equal(refused.ok, false);
            assert.match(refused.lines.join('\n'), /Stop it first/);
            assert.equal(store.load().status, 'running');
        } finally {
            lease.release();
        }
    });

    it('preserves already-merged punch lists and their ledger notes while dropping abandoned punch lists from the ledger and returning them to ready', () => {
        const root = createRepo();
        const pl1 = writePunchList(root, 'list-done');
        const pl2 = writePunchList(root, 'list-drop');

        git(root, 'switch', '--quiet', '--create', 'feature/list-drop', 'develop');
        git(root, 'switch', '--quiet', 'develop');

        const store = RunStore.reserve(root);

        store.save({
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'paused',
            reason: 'paused between lists',
            revision: 2,
            punchLists: [
                {
                    file: pl1.file,
                    digest: pl1.digest,
                    id: 'list-done',
                    occurrence: 0,
                    branch: 'feature/list-done',
                    base: 'develop',
                    after: 'pause',
                    status: 'merged',
                    tasks: [makeTask('task-1', 'done')],
                },
                {
                    file: pl2.file,
                    digest: pl2.digest,
                    id: 'list-drop',
                    occurrence: 1,
                    branch: 'feature/list-drop',
                    base: 'develop',
                    after: 'hold',
                    status: 'running',
                    tasks: [makeTask('task-1', 'running')],
                },
            ],
        });

        const note1Path = notesFile(store.directory, 'list-done', 'task-1', 0);
        const note2Path = notesFile(store.directory, 'list-drop', 'task-1', 1);

        mkdirSync(dirname(note1Path), { recursive: true });
        mkdirSync(dirname(note2Path), { recursive: true });
        writeFileSync(note1Path, `${JSON.stringify({ kind: 'note', id: 'N-1', at: new Date().toISOString(), agent: 'main', type: 'observation', text: 'Note from merged list', file: null, line: null })}\n`);
        writeFileSync(note2Path, `${JSON.stringify({ kind: 'note', id: 'N-2', at: new Date().toISOString(), agent: 'main', type: 'observation', text: 'Note from abandoned list', file: null, line: null })}\n`);

        assert.equal(readLedger(root).length, 2);

        const outcome = abandonRun(root);

        assert.equal(outcome.ok, true, outcome.lines.join('\n'));

        const updated = store.load();

        assert.equal(updated.punchLists[0]?.status, 'merged');
        assert.equal(updated.punchLists[1]?.status, 'abandoned');

        const ledger = readLedger(root);

        assert.equal(ledger.length, 1);
        assert.equal(ledger[0]?.text, 'Note from merged list');

        const entries = punchListsView(root).entries;
        const doneEntry = entries.find((e) => e.id === 'list-done');
        const dropEntry = entries.find((e) => e.id === 'list-drop');

        assert.equal(doneEntry?.status, 'ran');
        assert.equal(dropEntry?.status, 'ready');
    });

    it('captures uncommitted controller turnWorktree diffs to a patch and unlocks/removes the worktree before freeing the branch', () => {
        const root = createRepo();
        const pl = writePunchList(root, 'list-wt');

        git(root, 'switch', '--quiet', '--create', 'feature/list-wt', 'develop');
        const tip = git(root, 'rev-parse', 'HEAD');

        git(root, 'switch', '--quiet', 'develop');

        const store = RunStore.reserve(root);
        const wtPath = join(store.directory, 'worktrees', 'occ-0-task-1');

        mkdirSync(join(store.directory, 'worktrees'), { recursive: true });
        const added = new Git(root).addLockedBranchWorktree(wtPath, 'feature/list-wt', tip, 'test turn');

        assert.equal(added.ok, true, added.stderr);
        writeFileSync(join(wtPath, 'README.md'), 'scratch turn edit\n');

        store.save({
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'stopped',
            reason: 'interrupted mid-turn',
            revision: 1,
            punchLists: [{
                file: pl.file,
                digest: pl.digest,
                id: 'list-wt',
                occurrence: 0,
                branch: 'feature/list-wt',
                base: 'develop',
                after: 'hold',
                status: 'running',
                tasks: [{
                    ...makeTask('task-1', 'running'),
                    turnWorktree: { path: wtPath, branch: 'feature/list-wt', preTurnHead: tip, createdAt: new Date().toISOString() },
                }],
            }],
        });

        const outcome = abandonRun(root);

        assert.equal(outcome.ok, true, outcome.lines.join('\n'));
        assert.equal(existsSync(wtPath), false);
        assert.equal(new Git(root).branchExists('feature/list-wt'), false);

        const patchPath = join(store.directory, 'abandoned-occ-0-task-1.patch');

        assert.equal(existsSync(patchPath), true);
        assert.match(readFileSync(patchPath, 'utf8'), /scratch turn edit/);
    });

    it('retires a missing/offline tracked run pointer when explicitly targeted via --run <id>', () => {
        const root = createRepo();
        const pl = writePunchList(root, 'list-missing');
        const store = RunStore.reserve(root);

        store.save({
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'needs_input',
            reason: 'waiting',
            revision: 1,
            punchLists: [{
                file: pl.file,
                digest: pl.digest,
                id: 'list-missing',
                occurrence: 0,
                branch: 'feature/list-missing',
                base: 'develop',
                after: 'hold',
                status: 'running',
                tasks: [makeTask('task-1', 'needs_input')],
            }],
        });

        // Simulate manually deleting/moving the run directory while .git/lad/active-run.json still tracks it.
        rmSync(store.directory, { recursive: true, force: true });

        assert.equal(RunStore.unfinished(root).length, 1);

        // Bare abandon fails closed and instructs explicit --run <id> targeting.
        const implicit = abandonRun(root);

        assert.equal(implicit.ok, false);
        assert.match(implicit.lines.join('\n'), new RegExp(`lad abandon --run ${store.runId}`));

        // Explicit --run <id> retires the stale active-run pointer cleanly.
        const explicit = abandonRun(root, { runId: store.runId });

        assert.equal(explicit.ok, true, explicit.lines.join('\n'));
        assert.equal(RunStore.unfinished(root).length, 0);
        assert.equal(runView(root)['blocker'], null);
    });

    it('supports lad abandon CLI command and watch server POST /api/abandon with CSRF protection', async () => {
        const root = createRepo();
        const pl = writePunchList(root, 'list-watch');

        git(root, 'switch', '--quiet', '--create', 'feature/list-watch', 'develop');
        writeFileSync(join(root, 'README.md'), 'watch commit\n');
        git(root, 'add', 'README.md');
        git(root, 'commit', '--quiet', '-m', 'Watch commit');
        git(root, 'switch', '--quiet', 'develop');

        const store = RunStore.reserve(root);

        store.save({
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'held',
            reason: 'held for review',
            revision: 4,
            punchLists: [{
                file: pl.file,
                digest: pl.digest,
                id: 'list-watch',
                occurrence: 0,
                branch: 'feature/list-watch',
                base: 'develop',
                after: 'hold',
                status: 'held',
                tasks: [makeTask('task-1', 'done')],
            }],
        });

        const { handle, token } = watchServer(root);

        // Missing token must fail closed with 403.
        const unauth = await invokeServer(handle, 'POST', '/api/abandon', { reason: 'nope' });

        assert.equal(unauth.status, 403);

        // GET /api/view reports abandonableBranches with 1 unmerged commit.
        const beforeView = await invokeServer(handle, 'GET', '/api/view');
        const beforeRun = beforeView.json['run'] as { abandonableBranches: { branch: string; unmergedCommits: number }[] };

        assert.equal(beforeRun.abandonableBranches.length, 1);
        assert.equal(beforeRun.abandonableBranches[0]?.branch, 'feature/list-watch');
        assert.equal(beforeRun.abandonableBranches[0]?.unmergedCommits, 1);

        // Authenticated POST /api/abandon succeeds and frees the branch via archive ref.
        const res = await invokeServer(handle, 'POST', '/api/abandon', { reason: 'superseding from UI', freeBranches: true }, token);

        assert.equal(res.status, 200);
        assert.equal(res.json['ok'], true);
        assert.equal((res.json['archivedRefs'] as unknown[]).length, 1);

        const afterView = await invokeServer(handle, 'GET', '/api/view');

        assert.equal(afterView.json['blocker'], null);
        assert.equal((afterView.json['run'] as { status: string }).status, 'abandoned');
        assert.equal(punchListsView(root).entries[0]?.status, 'ready');

        // Verify `lad abandon` CLI path directly on a second run.
        const pl2 = writePunchList(root, 'list-cli');

        git(root, 'switch', '--quiet', '--create', 'feature/list-cli', 'develop');
        git(root, 'switch', '--quiet', 'develop');

        const store2 = RunStore.reserve(root);

        store2.save({
            runId: store2.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'stopped',
            reason: 'stopped',
            revision: 1,
            punchLists: [{
                file: pl2.file,
                digest: pl2.digest,
                id: 'list-cli',
                occurrence: 0,
                branch: 'feature/list-cli',
                base: 'develop',
                after: 'hold',
                status: 'running',
                tasks: [makeTask('task-1', 'running')],
            }],
        });

        const cliExit = await main(['abandon', '--reason', 'cli test', '--repo', root]);

        assert.equal(cliExit, 0);
        assert.equal(store2.load().status, 'abandoned');
        assert.equal(new Git(root).branchExists('feature/list-cli'), false);

        // planRun hint points to lad abandon instead of manual state removal.
        const store3 = RunStore.reserve(root);

        store3.save({
            runId: store3.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'stopped',
            reason: 'stopped',
            revision: 1,
            punchLists: [{
                file: pl2.file,
                digest: pl2.digest,
                id: 'list-cli',
                occurrence: 0,
                branch: 'feature/list-cli',
                base: 'develop',
                after: 'hold',
                status: 'running',
                tasks: [makeTask('task-1', 'running')],
            }],
        });

        assert.match(planRun(root, [pl2.file]).problems.join('\n'), /abandon it with lad abandon/);
    });
});
