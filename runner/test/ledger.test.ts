import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { noteReviewProblems } from '../src/checks.ts';
import { notesCommand } from '../src/ledger-command.ts';
import { ledgerLine, ledgerNoteKey, noteHandle, notesByHandle, notesToCheck, planFromNotes, readLedger, recordDecision, recordReviews, runStates } from '../src/ledger.ts';
import { addNote, closeNote, notesFile } from '../src/notes.ts';
import { notesToCheckSection } from '../src/prompt.ts';
import type { PunchList } from '../src/punch-list.ts';
import { validatePunchListText } from '../src/punch-list.ts';
import type { TaskResult } from '../src/result.ts';
import { checkoutStateDirectory, RunStore } from '../src/state.ts';
import type { RunState, TaskRun } from '../src/state.ts';
import { ledgerAction } from '../src/watch.ts';

function taskRun(id: string, result: Partial<TaskResult> | null = null): TaskRun {
    return {
        id, profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's', startCommit: 'a', endCommit: 'b', rounds: 0, turns: 1,
        result: result === null ? null : ({ notes: [], ...result } as TaskResult),
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
    };
}

/** A repository with ladstack.json, and two runs in its state directory. */
function repository(frozen: string[] = []): string {
    const root = mkdtempSync(join(tmpdir(), 'lad-ledger-'));

    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5', frozen }));

    return root;
}

function saveRun(root: string, runId: string, tasks: TaskRun[], status: RunState['status'] = 'done'): RunStore {
    const store = new RunStore(root, runId);

    store.save({
        runId, repository: root, createdAt: '2026-11-19T01:09:51.000Z', status, reason: null,
        punchLists: [{ file: '/x.json', digest: 'd', id: 'billing', branch: 'feature/billing', base: 'develop', after: 'merge', status: 'merged', tasks }],
    });

    return store;
}

const note = (agent = 'main', text = 'A defect.', file: string | null = 'app/A.php', line: number | null = 12) => ({ agent, type: 'candidate' as const, text, file, line });

describe('the notes ledger', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-ledger-state-'));
    });

    // A run whose tasks kept no notes left its follow-ups in their results.
    it("holds every run's notes: moved and open ones are offered, closed ones are not, and a task without notes gives its follow-ups", () => {
        const root = repository();
        const store = saveRun(root, '20261119-010000', [taskRun('build', { notes: ['Moved note, listed again.'] }), taskRun('old', { notes: ['Follow-up one.', 'Follow-up two.'] })]);
        const file = notesFile(store.directory, 'billing', 'build');

        addNote(file, note('main', 'Moved out of scope.'));
        addNote(file, note('main', 'Fixed here.'));
        addNote(file, note('tests', 'Left open.'));
        closeNote(file, { id: 'N-1', agent: 'main', how: 'moved', reason: 'Not this task.' });
        closeNote(file, { id: 'N-2', agent: 'main', how: 'fixed', reason: 'Fixed.' });

        const notes = readLedger(root);

        assert.deepEqual(notes.map((entry) => [entry.task, entry.id, entry.source, entry.status]), [
            ['build', 'N-1', 'note', 'offered'],
            ['build', 'N-2', 'note', 'closed'],
            ['build', 'N-3', 'note', 'offered'],
            ['old', 'R-1', 'follow-up', 'offered'],
            ['old', 'R-2', 'follow-up', 'offered'],
        ]);
        assert.equal(notes[0]?.handle, noteHandle('20261119-010000/billing/build/N-1'));
        assert.deepEqual(notes[0]?.closing, { how: 'moved', reason: 'Not this task.' });
        assert.equal(notes[2]?.agent, 'tests');
    });

    it('applies the decisions in order: dismissed, restored, planned, resolved', () => {
        const root = repository();

        saveRun(root, '20261119-010000', [taskRun('old', { notes: ['One.', 'Two.'] })]);
        const [one, two] = readLedger(root);

        recordDecision(root, { at: 'x', keys: [one!.key], kind: 'dismissed', reason: 'Not worth it.' });
        recordDecision(root, { at: 'x', keys: [two!.key], kind: 'dismissed', reason: 'Wrong.' });
        recordDecision(root, { at: 'x', keys: [two!.key], kind: 'restored' });
        assert.deepEqual(readLedger(root).map((entry) => entry.status), ['dismissed', 'offered']);

        recordReviews(root, '20261120-000000', 'review', readLedger(root), [{ note: two!.handle, status: 'resolved', evidence: 'app/A.php:3 checks it.' }]);
        assert.deepEqual(readLedger(root).map((entry) => entry.status), ['dismissed', 'resolved']);
        assert.equal(readLedger(root)[1]?.history.at(-1)?.kind, 'resolved');
    });

    it('records a note that still holds as confirmed, and keeps it offered', () => {
        const root = repository();

        saveRun(root, '20261119-010000', [taskRun('old', { notes: ['One.'] })]);
        recordReviews(root, '20261119-010000', 'review', readLedger(root), [{ note: readLedger(root)[0]!.handle, status: 'open', evidence: 'Still at app/A.php:3.' }]);

        assert.equal(readLedger(root)[0]?.status, 'offered');
        assert.equal(readLedger(root)[0]?.history[0]?.kind, 'confirmed');
    });

    it("gives a closing review the run's other offered notes, and a planning task its chosen notes", () => {
        const root = repository();

        saveRun(root, '20261118-000000', [taskRun('older', { notes: ['From another run.'] })]);
        saveRun(root, '20261119-010000', [taskRun('build', { notes: ['Build follow-up.'] }), taskRun('review', { notes: ['Review follow-up.'] })]);
        const review = { id: 'review', mode: 'REVIEW_AND_FIX' };
        const list = { id: 'billing', tasks: [{ id: 'build', mode: 'FEATURE_IMPLEMENTATION' }, review] } as PunchList;

        assert.deepEqual(notesToCheck(root, '20261119-010000', list, review).map((entry) => entry.text), ['Build follow-up.']);
        assert.deepEqual(notesToCheck(root, '20261119-010000', list, { id: 'build', mode: 'FEATURE_IMPLEMENTATION' }), []);

        const made = planFromNotes(root, readLedger(root).filter((entry) => entry.task === 'older'));

        assert.deepEqual(notesToCheck(root, '20261120-000000', { id: made.id } as PunchList, { id: 'plan-notes', mode: 'NOTES_TO_PUNCHLIST' }).map((entry) => entry.text), ['From another run.']);
    });

    it('lists the notes to check in the prompt, and refuses a result that leaves one without a status', () => {
        const root = repository();

        saveRun(root, '20261119-010000', [taskRun('build', { notes: ['Build follow-up.'] })]);
        const [entry] = readLedger(root);
        const section = notesToCheckSection({ mode: 'REVIEW_AND_FIX' }, [entry!]).join('\n');

        assert.match(section, /## Notes to check/);
        assert.ok(section.includes(`- ${entry!.handle} [follow-up] Build follow-up. — build, run 20261119-010000`));
        assert.deepEqual(notesToCheckSection({ mode: 'REVIEW_AND_FIX' }, []), []);
        assert.deepEqual(noteReviewProblems([entry!.handle], [{ note: entry!.handle }]), []);
        assert.match(noteReviewProblems([entry!.handle, 'ffff0000'], [{ note: entry!.handle }, { note: 'abc' }]).join('\n'), /have no status in noteReview: ffff0000[\s\S]*names abc, which the prompt did not list/);
    });
});

describe('a punch list made from notes', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-ledger-state-'));
    });

    it('is a valid planning punch list whose authority is the notes file, and it unfreezes a frozen punch-list folder', () => {
        const root = repository(['docs/punchlists']);

        saveRun(root, '20261119-010000', [taskRun('old', { notes: ['Count each invoice total once.', 'Name the zone.'] })]);
        const made = planFromNotes(root, readLedger(root), { profile: 'google-gemini-4-neon', now: new Date(Date.UTC(2026, 10, 20, 9, 30, 5)) });
        const list = JSON.parse(readFileSync(made.file, 'utf8')) as PunchList;
        const notesPath = list.authority[0]!.path;

        assert.equal(made.id, 'plan-notes-20261120-093005');
        assert.equal(made.output, 'docs/punchlists/notes-20261120-093005.json');
        assert.match(readFileSync(notesPath, 'utf8'), /\[follow-up\] Count each invoice total once\. — old, run 20261119-010000/);
        assert.deepEqual([list.kind, list.after, list.tasks[0]?.mode, list.tasks[0]?.allowed, list.tasks[0]?.profile], ['chore', 'hold', 'NOTES_TO_PUNCHLIST', 'planning', 'google-gemini-4-neon']);
        assert.deepEqual(list.tasks[0]?.unfreeze, ['docs/punchlists']);
        assert.match(list.tasks[0]?.checks?.[0] ?? '', /cli\.ts validate docs\/punchlists\/notes-20261120-093005\.json --repo \.$/);
        assert.deepEqual(validatePunchListText(readFileSync(made.file, 'utf8'), { repositoryRoot: root }).findings.filter((finding) => finding.severity === 'error'), []);
        assert.deepEqual(readLedger(root).map((entry) => entry.status), ['planned', 'planned']);
    });

    it('lad notes lists, dismisses, restores, and plans by handle', () => {
        const root = repository();

        saveRun(root, '20261119-010000', [taskRun('old', { notes: ['One.', 'Two.'] })]);
        const [one, two] = readLedger(root);
        const out: string[] = [];
        const run = (...args: string[]): number => notesCommand([...args, '--repo', root], (text) => out.push(text));

        assert.equal(run(), 0);
        assert.match(out.at(-1) ?? '', new RegExp(`^${one!.handle} \\[follow-up\\] One\\.`));
        assert.equal(run('dismiss', one!.handle, '--reason', 'Not needed.'), 0);
        assert.equal(run('--status', 'dismissed'), 0);
        assert.match(out.at(-1) ?? '', /One\./);
        assert.equal(run('plan', one!.handle), 1);
        assert.equal(run('restore', one!.handle), 0);
        assert.equal(run('plan', one!.handle, two!.handle), 0);
        assert.match(out.at(-1) ?? '', /Its task writes docs\/punchlists\/notes-\d{8}-\d{6}\.json\.\nRun it with: lad run /);
        assert.deepEqual(readLedger(root).map((entry) => entry.status), ['planned', 'planned']);
    });

    it('starts from the page only when no other run is in the way, and always writes the punch list', () => {
        const root = repository();

        saveRun(root, '20261119-010000', [taskRun('old', { notes: ['One.', 'Two.'] })], 'held');
        const [one, two] = readLedger(root);
        const started: string[][] = [];
        const start = (_: string, args: string[]): void => void started.push(args);
        // What lad run's own checks say. The page asks them before it starts a run.
        let refusals: string[] = [];
        const check = (): string[] => refusals;

        const held = ledgerAction(root, { action: 'plan', handles: [one!.handle] }, start, check);

        assert.equal(held.ok, true);
        assert.match(held.lines.join('\n'), /It did not start, because the latest run, 20261119-010000, is held for your review; finish it first \(merge its branch with the Merge button at the top\)/);
        assert.deepEqual(started, []);

        saveRun(root, '20261119-010000', [taskRun('old', { notes: ['One.', 'Two.'] })], 'done');
        const done = ledgerAction(root, { action: 'plan', handles: [two!.handle] }, start, check);

        assert.match(done.lines.join('\n'), /Its run is starting/);
        assert.equal(started[0]?.[0], 'run');
        assert.ok(existsSync(started[0]![1]!));
        assert.deepEqual(ledgerAction(root, { action: 'dismiss', handles: [two!.handle] }, start, check), { ok: false, lines: ['Give the reason for the dismissal.'] });
        assert.equal(ledgerAction(root, { action: 'plan', handles: [two!.handle] }, start, check).ok, false);
        assert.equal(ledgerAction(root, { action: 'plan', handles: ['nope'] }, start, check).ok, false);
    });

    it('writes the plan and says why its run did not start, when lad run would refuse it', () => {
        const root = repository();

        saveRun(root, '20261119-010000', [taskRun('old', { notes: ['One.'] })], 'done');
        const [one] = readLedger(root);
        const started: string[][] = [];
        const reply = ledgerAction(root, { action: 'plan', handles: [one!.handle] }, (_: string, args: string[]): void => void started.push(args), () => ['codex isn\'t installed, or isn\'t on this process\'s PATH']);

        assert.equal(reply.ok, true);
        assert.match(reply.lines.join('\n'), /Wrote a punch list for 1 note[^\n]*\nIt did not start:\n- codex isn't installed, or isn't on this process's PATH\nThen start it with: lad run /);
        assert.deepEqual(started, []);
        assert.deepEqual(readLedger(root).map((entry) => entry.status), ['planned']);
    });

    it('resolves legacy flat notes and decision history on nonzero occurrences and keeps repeated legacy files unattributed (AU-37)', () => {
        const root = repository();
        const store = new RunStore(root, '20261119-010000');

        store.save({
            runId: '20261119-010000',
            repository: root,
            createdAt: '2026-11-19T01:09:51.000Z',
            status: 'done',
            reason: null,
            punchLists: [
                { file: '/a.json', digest: 'd1', id: 'alpha', branch: 'feature/alpha', base: 'develop', after: 'merge', status: 'merged', tasks: [taskRun('build')] },
                // Second uniquely named list at occurrence 1 with a legacy flat notes file and legacy flat decision key!
                { file: '/b.json', digest: 'd2', id: 'beta', branch: 'feature/beta', base: 'develop', after: 'merge', status: 'merged', tasks: [taskRun('check')] },
                // Repeated legacy list appearing at occurrences 2 & 3 sharing a single flat notes file -> must stay visibly unattributed!
                { file: '/c.json', digest: 'd3', id: 'dup', branch: 'feature/dup', base: 'develop', after: 'merge', status: 'merged', tasks: [taskRun('scan')] },
                { file: '/c.json', digest: 'd4', id: 'dup', branch: 'feature/dup-occ-3', base: 'develop', after: 'merge', status: 'merged', tasks: [taskRun('scan')] },
            ],
        });

        // Write legacy flat note files directly under notes/<id>.<task>.jsonl (pre-PL-0 layout).
        const legacyBetaFile = join(store.directory, 'notes', 'beta.check.jsonl');
        const legacyDupFile = join(store.directory, 'notes', 'dup.scan.jsonl');

        addNote(legacyBetaFile, note('main', 'Archived second-list note.'));
        addNote(legacyDupFile, note('main', 'Ambiguous repeated legacy note.'));

        // Legacy ledger decision recorded under pre-PL-0 flat key without occurrence!
        recordDecision(root, {
            at: '2026-11-19T02:00:00.000Z',
            keys: ['20261119-010000/beta/check/N-1'],
            kind: 'dismissed',
            reason: 'Dismissed in legacy run.',
        });

        const ledger = readLedger(root);
        const betaNote = ledger.find((entry) => entry.punchList === 'beta' && entry.task === 'check');
        const dupNotes = ledger.filter((entry) => entry.punchList === 'dup' && entry.task === 'scan');

        assert.ok(betaNote !== undefined, 'legacy flat note on occurrence 1 must remain visible (AU-37)');
        assert.equal(betaNote.occurrence, 1);
        assert.equal(betaNote.status, 'dismissed', 'legacy flat ledger decision history must stay attached on occurrence 1 (AU-37)');
        assert.equal(betaNote.history.length, 1);

        assert.equal(dupNotes.length, 1, 'repeated legacy flat file must be surfaced once as unattributed rather than silently misattributed to occurrence 0');
        assert.equal(dupNotes[0]?.occurrence, undefined);
        assert.equal(dupNotes[0]?.ambiguousLegacy, true);

        // AU-37 (dotted collision): a single physical legacy file `notes/1.pay.v2.audit.jsonl` matching BOTH
        // `1.pay.v2/audit` (occ 0 flat) AND `pay.v2/audit` (occ 1 prefixed) must emit ONCE as unattributed, NEVER twice!
        const dottedStore = new RunStore(root, '20261119-020000');

        dottedStore.save({
            runId: '20261119-020000',
            repository: root,
            createdAt: '2026-11-19T02:00:00.000Z',
            status: 'done',
            reason: null,
            punchLists: [
                { file: '/p0.json', digest: 'dp0', id: '1.pay.v2', occurrence: 0, branch: 'feature/1.pay.v2', base: 'develop', after: 'merge', status: 'merged', tasks: [taskRun('audit')] },
                { file: '/p1.json', digest: 'dp1', id: 'pay.v2', occurrence: 1, branch: 'feature/pay.v2', base: 'develop', after: 'merge', status: 'merged', tasks: [taskRun('audit')] },
            ],
        });
        addNote(join(dottedStore.directory, 'notes', '1.pay.v2.audit.jsonl'), note('main', 'Colliding historic dotted note.'));

        const dottedNotes = readLedger(root).filter((entry) => entry.runId === '20261119-020000');

        assert.equal(dottedNotes.length, 1, 'single physical historic dotted file must never be attributed to two occurrences (AU-37)');
        assert.equal(dottedNotes[0]?.occurrence, undefined);
        assert.equal(dottedNotes[0]?.ambiguousLegacy, true);
        assert.equal(dottedNotes[0]?.text, 'Colliding historic dotted note.');

        // AU-37 (linked-worktree discovery): runStates and readLedger discover runs stored in a linked worktree's legacy state dir!
        const gitRun = (cwd: string, ...args: string[]): void => {
            const res = spawnSync('git', args, { cwd, encoding: 'utf8' });

            assert.equal(res.status, 0, res.stderr);
        };
        const gitRepo = mkdtempSync(join(tmpdir(), 'lad-au37-repo-'));
        const linkedWt = join(mkdtempSync(join(tmpdir(), 'lad-au37-wt-')), 'wt');

        gitRun(gitRepo, 'init', '--quiet', '--initial-branch=develop');
        gitRun(gitRepo, 'config', 'user.email', 'test@example.com');
        gitRun(gitRepo, 'config', 'user.name', 'Test');
        writeFileSync(join(gitRepo, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
        gitRun(gitRepo, 'add', '--all');
        gitRun(gitRepo, 'commit', '--quiet', '-m', ':tada: Base');
        gitRun(gitRepo, 'worktree', 'add', '-q', '-b', 'feature/wt', linkedWt, 'develop');

        const legacyWtRunDir = join(checkoutStateDirectory(linkedWt), '20261118-120000');

        mkdirSync(legacyWtRunDir, { recursive: true });
        writeFileSync(join(legacyWtRunDir, 'state.json'), JSON.stringify({
            runId: '20261118-120000',
            repository: linkedWt,
            createdAt: '2026-11-18T12:00:00.000Z',
            status: 'done',
            reason: null,
            punchLists: [{ file: '/w.json', digest: 'dw', id: 'wt-list', branch: 'feature/wt', base: 'develop', after: 'merge', status: 'merged', tasks: [taskRun('wt-task', { notes: ['Linked worktree archive note.'] })] }],
        }));

        assert.ok(RunStore.find(gitRepo, '20261118-120000') !== null, 'RunStore.find locates linked archive');
        assert.ok(runStates(gitRepo).some((entry) => entry.state.runId === '20261118-120000'), 'runStates must discover linked-worktree archive that RunStore.find locates (AU-37)');
        assert.ok(readLedger(gitRepo).some((entry) => entry.runId === '20261118-120000' && entry.text === 'Linked worktree archive note.'), 'readLedger must surface linked-worktree archive notes (AU-37)');
    });

    it('gives repeated-attempt findings distinct canonical ledger keys selectable independently by notesByHandle (AU-38)', () => {
        const root = repository();
        const listPath = join(root, 'audit.json');

        writeFileSync(listPath, JSON.stringify({
            schemaVersion: 1,
            id: 'retry-audit',
            kind: 'bugfix',
            title: 'Retry audit',
            goal: 'Audit.',
            authority: [],
            tasks: [{ id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Audited.'] }],
        }));

        const store = new RunStore(root, '20261126-010000');

        store.save({
            runId: '20261126-010000',
            repository: root,
            createdAt: '2026-11-26T01:00:00.000Z',
            status: 'done',
            reason: null,
            punchLists: [{
                file: listPath,
                digest: 'd',
                id: 'retry-audit',
                occurrence: 0,
                branch: 'bugfix/retry-audit',
                base: 'develop',
                after: 'hold',
                status: 'merged',
                tasks: [
                    {
                        ...taskRun('audit'),
                        attempt: 2,
                        recordedFindings: [
                            {
                                attempt: 1,
                                turn: 1,
                                finding: {
                                    id: 'F-1', lens: 'SECURITY', severity: 'high', likelihood: 'rare', confidence: 'confirmed',
                                    title: 'Attempt 1 finding F-1', location: 'a.ts:10', fixed: false,
                                },
                            },
                            {
                                attempt: 2,
                                turn: 2,
                                finding: {
                                    id: 'F-1', lens: 'SECURITY', severity: 'high', likelihood: 'rare', confidence: 'confirmed',
                                    title: 'Attempt 2 finding F-1', location: 'a.ts:20', fixed: false,
                                },
                            },
                        ],
                        result: {
                            notes: [],
                            findings: [{
                                id: 'F-1', lens: 'SECURITY', severity: 'high', likelihood: 'rare', confidence: 'confirmed',
                                title: 'Attempt 2 finding F-1', location: 'a.ts:20', fixed: false,
                            }],
                        } as unknown as TaskResult,
                    },
                ],
            }],
        });

        const rows = readLedger(root).filter((entry) => entry.source === 'finding' && entry.id === 'F-1');

        assert.equal(rows.length, 2, 'two attempts reporting F-1 must produce two distinct ledger rows');
        assert.notEqual(rows[0]!.key, rows[1]!.key, 'two attempts of the same task reporting F-1 must have distinct canonical keys (AU-38)');
        assert.equal(rows[0]!.key, ledgerNoteKey('20261126-010000', 'retry-audit', 'audit', 'F-1', 0, 1));
        assert.equal(rows[1]!.key, ledgerNoteKey('20261126-010000', 'retry-audit', 'audit', 'F-1', 0, 2));
        assert.equal(rows[0]!.attempt, 1);
        assert.equal(rows[1]!.attempt, 2);

        const sel1 = notesByHandle(rows, [rows[0]!.key]);
        const sel2 = notesByHandle(rows, [rows[1]!.key]);

        assert.deepEqual(sel1.found.map((n) => n.text), ['Attempt 1 finding F-1'], 'attempt 1 row must be independently selectable by canonical key (AU-38)');
        assert.deepEqual(sel2.found.map((n) => n.text), ['Attempt 2 finding F-1'], 'attempt 2 row must be independently selectable by canonical key (AU-38)');
        assert.match(ledgerLine(rows[1]!), /audit#2/);
    });
});
