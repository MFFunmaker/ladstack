import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { extendFromFile } from '../src/commands.ts';
import { addedTasks, extendRun, punchListCopy, runningText, savePunchListCopy } from '../src/extend.ts';
import { Git } from '../src/git.ts';
import type { PunchList } from '../src/punch-list.ts';
import { newRunId, RunStore } from '../src/state.ts';
import type { PunchListRun, RunState } from '../src/state.ts';

const task = (id: string, mode = 'BUG_FIX'): PunchList['tasks'][number] => ({ id, title: id, mode, allowed: 'code', steps: ['Do it.'], outcomes: ['Done.'] } as PunchList['tasks'][number]);
const list = (...ids: string[]): PunchList => ({ schemaVersion: 1, id: 'pay', kind: 'bugfix', title: 'Pay', goal: 'Pay once.', authority: [], tasks: ids.map((id) => task(id)) } as unknown as PunchList);

describe('extending a held punch list', () => {
    it('takes only tasks added at the end, with every earlier task and field the same', () => {
        assert.deepEqual(addedTasks(list('a', 'b'), list('a', 'b', 'c', 'd')), { tasks: [task('c'), task('d')], before: [null, null] });
        assert.deepEqual(addedTasks(list('a', 'b'), list('a', 'b')), { problem: 'it adds no task' });
        assert.deepEqual(addedTasks(list('a', 'b'), list('a', 'c')), { problem: 'task b was removed' });
        assert.deepEqual(addedTasks(list('a', 'b'), list('b', 'a', 'c')), { problem: 'task a changed' }, 'a new order is a change');

        const changed = list('a', 'b', 'c');

        changed.tasks[1]!.steps = ['Do something else.'];
        assert.deepEqual(addedTasks(list('a', 'b'), changed), { problem: 'task b changed' });

        const retitled = list('a', 'b', 'c');

        retitled.goal = 'Pay twice.';
        assert.deepEqual(addedTasks(list('a', 'b'), retitled), { problem: 'a field outside the tasks changed' });
    });

    it('takes a task before tasks that have not started, and refuses one before a task that has', () => {
        const started = new Set(['a', 'b']);

        // The run stopped after b. A brief goes in before the audit, which has not started.
        assert.deepEqual(addedTasks(list('a', 'b', 'audit', 'fix'), list('a', 'b', 'brief', 'audit', 'fix'), started), { tasks: [task('brief')], before: ['audit'] });
        assert.deepEqual(addedTasks(list('a', 'b', 'audit', 'fix'), list('a', 'b', 'brief', 'audit', 'fix', 'last'), started), { tasks: [task('brief'), task('last')], before: ['audit', null] });
        assert.deepEqual(addedTasks(list('a', 'b', 'audit'), list('a', 'early', 'b', 'audit'), started), { problem: 'the new task early comes before b, which has started; a run takes a new task only after every task that has started' });
        // With nothing said about what started, every task of the run counts as started: only the end is free.
        assert.match((addedTasks(list('a', 'b'), list('a', 'new', 'b')) as { problem: string }).problem, /comes before b, which has started/);

        const run = { id: 'pay', digest: 'old', status: 'held', tasks: [{ id: 'a' }, { id: 'b' }, { id: 'audit' }, { id: 'fix' }] } as unknown as PunchListRun;

        extendRun(run, 'new text', [{ id: 'brief' }, { id: 'second-brief' }, { id: 'last' }] as PunchListRun['tasks'], ['audit', 'audit', null]);
        assert.deepEqual(run.tasks.map((entry) => entry.id), ['a', 'b', 'brief', 'second-brief', 'audit', 'fix', 'last']);
        assert.equal(run.status, 'running');
        assert.equal(run.digest, createHash('sha256').update('new text').digest('hex'));
    });

    it("finds the punch list as the run started in the run's copy, or in git by its digest", () => {
        const root = mkdtempSync(join(tmpdir(), 'ladstack-extend-'));
        const git = (...args: string[]): void => {
            spawnSync('git', args, { cwd: root });
        };
        const original = JSON.stringify(list('a'));
        const file = join(root, 'docs', 'pay.json');

        git('init', '--quiet');
        git('config', 'user.email', 'test@example.com');
        git('config', 'user.name', 'Test');
        mkdirSync(join(root, 'docs'));
        writeFileSync(file, original);
        git('add', '--all');
        git('commit', '--quiet', '-m', ':memo: Plan the pay fix');
        writeFileSync(file, JSON.stringify(list('a', 'b')));
        git('commit', '--quiet', '--all', '-m', ':memo: Add a task');

        const run = { id: 'pay', file, digest: createHash('sha256').update(original).digest('hex') } as PunchListRun;
        const state = mkdtempSync(join(tmpdir(), 'ladstack-extend-state-'));

        assert.equal(runningText(run, state, new Git(root), root), original, 'the run kept no copy, so git has it');
        savePunchListCopy(state, 'pay', original);
        assert.equal(runningText(run, state, new Git(root), root), original);
        assert.equal(runningText({ ...run, digest: 'f'.repeat(64) }, state, new Git(root), root), null);
    });

    it('rejects mismatched options.changed vs serialized text bytes in extendRun and preserves prior running copy when staging (AU-34)', () => {
        const roTask = { id: 'inspect', title: 'Inspect', mode: 'AUDIT' as const, goal: 'Inspect.', allowed: 'read-only' as const, steps: ['Inspect.'], outcomes: ['Done.'] };
        const roTask2 = { id: 'inspect-2', title: 'Inspect 2', mode: 'AUDIT' as const, goal: 'Inspect 2.', allowed: 'read-only' as const, steps: ['Inspect.'], outcomes: ['Done.'] };
        const writableTask = { id: 'sneaky-write', title: 'Sneaky write', mode: 'BUG_FIX' as const, goal: 'Write.', allowed: 'code' as const, steps: ['Write.'], outcomes: ['Done.'], checks: ['true'] };
        const roRunning = { schemaVersion: 1, id: 'ro-doc', kind: 'chore', title: 'RO', goal: 'RO.', authority: [], tasks: [roTask] } as unknown as PunchList;
        const roChanged = { ...roRunning, tasks: [roTask, roTask2] } as unknown as PunchList;
        const writableChanged = { ...roRunning, tasks: [roTask, writableTask] } as unknown as PunchList;
        const originalDigest = createHash('sha256').update(JSON.stringify(roRunning)).digest('hex');

        const roRun = {
            id: 'ro-doc',
            file: '/tmp/ro-doc.json',
            digest: originalDigest,
            branch: 'develop',
            base: 'develop',
            after: 'merge',
            status: 'running',
            tasks: [{ id: 'inspect', status: 'running', sessionId: null, turns: 0 }],
        } as unknown as PunchListRun;

        // Supplying read-only `options.changed` alongside serialized bytes containing a writable addition MUST throw and mutate nothing!
        assert.throws(
            () => extendRun(
                roRun,
                JSON.stringify(writableChanged),
                [{ id: 'inspect-2', status: 'pending', sessionId: null, turns: 0 } as unknown as PunchListRun['tasks'][number]],
                [null],
                { running: roRunning, changed: roChanged },
            ),
            /serialized punch list text does not match supplied changed definition/,
        );
        assert.deepEqual(roRun.tasks.map((t) => t.id), ['inspect'], 'tasks must stay unchanged on mismatch');
        assert.equal(roRun.digest, originalDigest, 'digest must stay unchanged on mismatch');

        // Even if a later revision copy is written under occ-0, the original digest-addressed snapshot preserves the prior copy cleanly!
        const dir = mkdtempSync(join(tmpdir(), 'lad-au34-stage-'));
        const oldText = JSON.stringify(roRunning);
        const newText = JSON.stringify(roChanged);

        savePunchListCopy(dir, 'ro-doc', oldText, 0);
        savePunchListCopy(dir, 'ro-doc', newText, 0);
        const oldRun = { id: 'ro-doc', file: '/nonexistent', digest: originalDigest, occurrence: 0 } as PunchListRun;

        assert.equal(runningText(oldRun, dir, new Git(dir), dir), oldText, 'digest-addressed copy preserves original revision even after newer copy is written');
        assert.equal(readFileSync(punchListCopy(dir, 'ro-doc', 0), 'utf8'), newText);
    });

    it('writable extension cannot inherit base authority and effective vendor graph is revalidated [pl-0:R-4]', () => {
        const root = mkdtempSync(join(tmpdir(), 'ladstack-r4-extend-'));
        const prevHome = process.env['XDG_STATE_HOME'];
        const stateHome = mkdtempSync(join(tmpdir(), 'ladstack-r4-state-'));
        const git = (...args: string[]): void => {
            const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
            assert.equal(res.status, 0, res.stderr);
        };

        process.env['XDG_STATE_HOME'] = stateHome;

        try {
            git('init', '--quiet', '--initial-branch=main');
            git('config', 'user.email', 'test@example.com');
            git('config', 'user.name', 'Test');
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
            git('add', '--all');
            git('commit', '--quiet', '-m', ':tada: Start');
            git('branch', 'develop');
            git('switch', '--quiet', 'develop');

            const readOnlyTask = (id: string) => ({
                id, title: id, mode: 'AUDIT' as const, goal: `${id} done.`, allowed: 'read-only' as const,
                steps: ['Inspect code.'], outcomes: ['Report written.'],
            });
            const writableTasks = (id: string): PunchList['tasks'] => [
                {
                    id, title: id, mode: 'BUG_FIX', goal: `${id} fixed.`, allowed: 'code',
                    steps: ['Fix code.'], outcomes: ['Bug fixed.'], checks: ['true'],
                },
                {
                    id: `${id}-review`, title: 'Review', mode: 'REVIEW_AND_FIX', profile: 'openai-gpt-6.2-astra', effort: 'xhigh',
                    goal: 'Reviewed.', allowed: 'code', steps: ['Review.'], outcomes: ['Reviewed.'], checks: ['true'],
                },
            ];
            const roList = (id: string, tasks: PunchList['tasks']): PunchList => ({
                schemaVersion: 1, id, kind: 'chore', title: 'Read-only check', goal: 'Inspect only.',
                authority: [{ path: 'ladstack.json', governs: 'everything' }], tasks,
            } as PunchList);

            const runningDoc = roList('audit-ro', [readOnlyTask('inspect')]);
            const pendingDoc = roList('audit-pending', [readOnlyTask('look')]);
            const runningTextStr = JSON.stringify(runningDoc);
            const pendingTextStr = JSON.stringify(pendingDoc);
            const outside = mkdtempSync(join(tmpdir(), 'ladstack-r4-out-'));
            const runningFile = join(outside, 'audit-ro.json');
            const pendingFile = join(outside, 'audit-pending.json');

            writeFileSync(runningFile, runningTextStr);
            writeFileSync(pendingFile, pendingTextStr);

            const runId = newRunId();
            const store = new RunStore(root, runId);
            const taskState = (id: string, status: 'pending' | 'running' = 'pending', profile = 'anthropic-opus-5.5') => ({
                id, profile, effort: 'xhigh', subagentProfile: null, subagentEffort: null,
                status, sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
                questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            });
            const state: RunState = {
                runId, repository: root, createdAt: new Date().toISOString(), status: 'stopped', reason: null,
                punchLists: [
                    { file: runningFile, digest: createHash('sha256').update(runningTextStr).digest('hex'), id: 'audit-ro', occurrence: 0, branch: 'develop', base: 'develop', after: 'hold', status: 'running', tasks: [taskState('inspect', 'running')] },
                    { file: pendingFile, digest: createHash('sha256').update(pendingTextStr).digest('hex'), id: 'audit-pending', occurrence: 1, branch: 'develop', base: 'develop', after: 'hold', status: 'pending', tasks: [taskState('look', 'pending')] },
                ],
            };

            store.save(state);
            savePunchListCopy(store.directory, 'audit-ro', runningTextStr, 0);
            savePunchListCopy(store.directory, 'audit-pending', pendingTextStr, 1);

            const snapshotBefore = readFileSync(join(store.directory, 'state.json'), 'utf8');

            // 1. extendFromFile refuses writable addition to running read-only list on develop.
            const writableRunning = join(outside, 'writable-running.json');

            writeFileSync(writableRunning, JSON.stringify(roList('audit-ro', [readOnlyTask('inspect'), ...writableTasks('sneaky')])));
            const resRunning = extendFromFile(root, writableRunning);

            assert.equal(resRunning.exitCode, 1);
            assert.match(resRunning.lines.join('\n'), /cannot add writable task sneaky \(code\) to read-only punch list audit-ro running on base branch develop/);
            assert.equal(readFileSync(join(store.directory, 'state.json'), 'utf8'), snapshotBefore, 'rejected extension must not mutate state');
            assert.equal(readFileSync(punchListCopy(store.directory, 'audit-ro', 0), 'utf8'), runningTextStr, 'rejected extension must not overwrite punch list copy');

            // 2. extendFromFile refuses writable addition to pending read-only list on develop.
            const writablePending = join(outside, 'writable-pending.json');

            writeFileSync(writablePending, JSON.stringify(roList('audit-pending', [readOnlyTask('look'), ...writableTasks('sneaky-pending')])));
            const resPending = extendFromFile(root, writablePending);

            assert.equal(resPending.exitCode, 1);
            assert.match(resPending.lines.join('\n'), /cannot add writable task sneaky-pending \(code\) to read-only punch list audit-pending running on base branch develop/);
            assert.equal(readFileSync(join(store.directory, 'state.json'), 'utf8'), snapshotBefore);

            // 3. Four-argument direct `extendRun` call on a base-bound occurrence MUST ALSO refuse writable additions (AU-34)!
            const directRun = store.load().punchLists[0]!;
            const digestBefore = directRun.digest;

            assert.throws(
                () => extendRun(
                    directRun,
                    JSON.stringify(roList('audit-ro', [readOnlyTask('inspect'), ...writableTasks('direct')])),
                    [taskState('direct'), taskState('direct-review')],
                    [null, null],
                ),
                /cannot add writable task direct/,
            );
            assert.equal(directRun.tasks.length, 1);
            assert.equal(directRun.digest, digestBefore);

            // Non-JSON text on base-bound 4-arg extendRun must also refuse rather than bypassing authority checks (AU-34).
            assert.throws(
                () => extendRun(directRun, 'unverified raw text', [taskState('direct')], [null]),
                /without validated read-only task definitions/,
            );

            // 4. AU-33: Effective vendor graph validation after profile override (`lad set`) + extension!
            const baseAuditList: PunchList = {
                schemaVersion: 1, id: 'eff-vendor', kind: 'bugfix', title: 'Vendor check', goal: 'Checked.',
                authority: [{ path: 'ladstack.json', governs: 'everything' }],
                tasks: [
                    { id: 'build', title: 'Build', mode: 'BUG_FIX', allowed: 'code', goal: 'Fixed.', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'] },
                    { id: 'audit-1', title: 'Audit 1', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh', allowed: 'read-only', goal: 'Audited.', steps: ['Audit.'], outcomes: ['Done.'] },
                    // Declared in JSON on google-gemini-4-neon, but live run state overrides it to anthropic-opus-5.5!
                    { id: 'fix-1', title: 'Fix 1', mode: 'REMEDIATION', profile: 'google-gemini-4-neon', effort: 'xhigh', allowed: 'code', goal: 'Fixed.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            } as PunchList;
            const effText = JSON.stringify(baseAuditList);
            const effFile = join(outside, 'eff-vendor.json');

            writeFileSync(effFile, effText);
            const effState = store.load();

            effState.punchLists.push({
                file: effFile, digest: createHash('sha256').update(effText).digest('hex'), id: 'eff-vendor', occurrence: 2,
                branch: 'bugfix/eff-vendor', base: 'develop', after: 'hold', status: 'stopped' as unknown as 'running',
                tasks: [
                    taskState('build', 'pending', 'anthropic-opus-5.5'),
                    taskState('audit-1', 'pending', 'openai-gpt-6.2-astra'),
                    // Live profile changed via `lad set` to anthropic-opus-5.5:
                    taskState('fix-1', 'pending', 'anthropic-opus-5.5'),
                ],
            });
            effState.punchLists[2]!.status = 'running';
            store.save(effState);
            savePunchListCopy(store.directory, 'eff-vendor', effText, 2);

            // Extend with audit-2 declared on anthropic-opus-5.5: valid against the JSON (google vs anthropic),
            // but COLLIDES with fix-1's live effective profile (anthropic vs anthropic)!
            const collidingExt = join(outside, 'eff-vendor-ext.json');

            writeFileSync(collidingExt, JSON.stringify({
                ...baseAuditList,
                tasks: [
                    ...baseAuditList.tasks,
                    { id: 'audit-2', title: 'Audit 2', mode: 'CLOSING_AUDIT', profile: 'anthropic-opus-5.5', effort: 'xhigh', allowed: 'read-only', goal: 'Audited.', steps: ['Audit.'], outcomes: ['Done.'] },
                    { id: 'fix-2', title: 'Fix 2', mode: 'REMEDIATION', profile: 'openai-gpt-6.2-astra', effort: 'xhigh', allowed: 'code', goal: 'Fixed.', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            }));

            const vendorCollision = extendFromFile(root, collidingExt);

            assert.equal(vendorCollision.exitCode, 1);
            assert.match(vendorCollision.lines.join('\n'), /from anthropic, like the remediation's anthropic-opus-5\.5/i, 'must reject extension colliding with live effective vendor');

            // 5. Ambiguous occurrence selector refuses without mutation, explicit occurrence succeeds for valid read-only addition!
            const dupState = store.load();

            dupState.punchLists.push({
                file: runningFile, digest: createHash('sha256').update(runningTextStr).digest('hex'), id: 'audit-ro', occurrence: 3,
                branch: 'develop', base: 'develop', after: 'hold', status: 'pending', tasks: [taskState('inspect', 'pending')],
            });
            store.save(dupState);
            savePunchListCopy(store.directory, 'audit-ro', runningTextStr, 3);

            const validReadOnlyExt = join(outside, 'valid-ro-ext.json');

            writeFileSync(validReadOnlyExt, JSON.stringify(roList('audit-ro', [readOnlyTask('inspect'), readOnlyTask('verify-ro')])));
            const ambiguous = extendFromFile(root, validReadOnlyExt);

            assert.equal(ambiguous.exitCode, 1);
            assert.match(ambiguous.lines.join('\n'), /2 unfinished occurrences of audit-ro.*--occurrence/);

            const disambiguated = extendFromFile(root, validReadOnlyExt, { occurrence: 3 } as never);

            assert.equal(disambiguated.exitCode, 0, disambiguated.lines.join('\n'));
            const after = store.load();

            assert.deepEqual(after.punchLists[3]!.tasks.map((t) => t.id), ['inspect', 'verify-ro']);
            assert.equal(after.punchLists[3]!.status, 'pending', 'extending a pending occurrence keeps it pending');
            assert.deepEqual(after.punchLists[0]!.tasks.map((t) => t.id), ['inspect'], 'other occurrence stays untouched');
        } finally {
            if (prevHome === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevHome;
        }
    });
});
