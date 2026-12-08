import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { extendFromFile } from '../src/commands.ts';
import { addNote, copyNotesToEvents, noteCommand, notesFile, readNoteLines, readNotes } from '../src/notes.ts';
import { newRunId, repositoryStateDirectory, RunStore } from '../src/state.ts';
import type { RunState } from '../src/state.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

/** A notes file that does not exist yet, in a run directory with no notes folder. */
function freshFile(): string {
    return notesFile(mkdtempSync(join(tmpdir(), 'lad-notes-')), 'billing', 'void-form');
}

/** Runs lad note in this process and returns its exit code and output. */
function note(file: string, ...args: string[]): { code: number; output: string } {
    let output = '';
    const code = noteCommand(args, { LAD_NOTES: file }, (text) => {
        output += text;
    });

    return { code, output };
}

describe('lad note', () => {
    it('adds notes with IDs in order, with their type, place, and agent', () => {
        const file = freshFile();

        assert.deepEqual(note(file, 'The void form has no stale check', '--type', 'candidate', '--file', 'app/Livewire/VoidInvoiceForm.php:42'), { code: 0, output: 'N-1\n' });
        assert.deepEqual(note(file, 'Return to the policy test', '--type', 'return', '--agent', 'tests'), { code: 0, output: 'N-2\n' });
        assert.deepEqual(readNotes(file).map(({ id, type, file: path, line, agent, status }) => ({ id, type, path, line, agent, status })), [
            { id: 'N-1', type: 'candidate', path: 'app/Livewire/VoidInvoiceForm.php', line: 42, agent: 'main', status: 'open' },
            { id: 'N-2', type: 'return', path: null, line: null, agent: 'tests', status: 'open' },
        ]);
    });

    it('closes a note once, with how and why, and lists all or only the open ones', () => {
        const file = freshFile();

        note(file, 'A possible defect', '--type', 'candidate');
        note(file, 'Out of scope: the export has no header', '--type', 'out-of-scope');

        assert.deepEqual(note(file, '--close', 'N-1', '--how', 'retracted', '--reason', 'The policy covers it.'), { code: 0, output: 'Closed N-1 as retracted.\n' });
        assert.deepEqual(note(file, '--close', 'N-1', '--how', 'fixed', '--reason', 'Again.'), { code: 1, output: 'Note N-1 is already closed as retracted.\n' });
        assert.deepEqual(note(file, '--close', 'N-9', '--how', 'fixed', '--reason', 'No such note.'), { code: 1, output: 'There is no note N-9.\n' });
        assert.equal(note(file, '--list').output, 'N-1 retracted candidate: A possible defect — The policy covers it.\nN-2 open out-of-scope: Out of scope: the export has no header\n');
        assert.equal(note(file, '--list', '--open').output, 'N-2 open out-of-scope: Out of scope: the export has no header\n');
    });

    it('refuses a note it cannot read back', () => {
        const file = freshFile();

        assert.equal(note(file, '').code, 1);
        assert.match(note(file, 'Text', '--type', 'idea').output, /--type must be one of candidate, return, question, out-of-scope, observation/);
        assert.match(note(file, '--close', 'N-1', '--how', 'done', '--reason', 'x').output, /--how must be one of fixed, finding, moved, retracted/);
        assert.match(note(file, '--close', 'N-1', '--how', 'fixed').output, /--reason must say how the note closed/);
        assert.match(noteCommand(['Text'], {}, () => {}) === 1 ? 'refused' : 'accepted', /refused/);
        assert.deepEqual(readNoteLines(file), []);
    });

    it('gives distinct IDs to notes that separate processes write at the same moment', async () => {
        const file = freshFile();
        const write = (index: number): Promise<number> => new Promise((resolve) => {
            spawn(cli, ['note', `Note from writer ${index}`], { env: { ...process.env, LAD_NOTES: file }, stdio: 'ignore' }).on('close', (code) => resolve(code ?? 1));
        });

        assert.deepEqual(await Promise.all(Array.from({ length: 6 }, (_, index) => write(index))), [0, 0, 0, 0, 0, 0]);
        assert.deepEqual(readNotes(file).map((entry) => entry.id).sort(), ['N-1', 'N-2', 'N-3', 'N-4', 'N-5', 'N-6']);
    });

    it('copies only the lines the events do not have yet, each as a note event of its task', () => {
        const file = freshFile();
        const events: Record<string, unknown>[] = [];

        note(file, 'First', '--type', 'candidate');
        assert.equal(copyNotesToEvents(file, 0, (record) => events.push(record)), 1);
        note(file, '--close', 'N-1', '--how', 'fixed', '--reason', 'Fixed in the next commit.');
        assert.equal(copyNotesToEvents(file, 1, (record) => events.push(record)), 2);
        assert.deepEqual(events.map((event) => [event['type'], event['task'], (event['note'] as { kind: string }).kind]), [['note', 'void-form', 'note'], ['note', 'void-form', 'close']]);
    });
});

function gitInitWorktrees(): { main: string; worktree: string } {
    const base = mkdtempSync(join(tmpdir(), 'lad-r1-wt-'));
    const main = join(base, 'main');
    const worktree = join(base, 'wt');
    const run = (cwd: string, ...args: string[]): void => {
        const res = spawnSync('git', args, { cwd, encoding: 'utf8' });

        assert.equal(res.status, 0, res.stderr);
    };

    mkdirSync(main, { recursive: true });
    run(main, 'init', '--quiet', '--initial-branch=main');
    run(main, 'config', 'user.email', 'test@example.com');
    run(main, 'config', 'user.name', 'Test');
    writeFileSync(join(main, 'README.md'), 'hi\n');
    run(main, 'add', '--all');
    run(main, 'commit', '--quiet', '-m', ':tada: Start');
    run(main, 'switch', '--quiet', '--create', 'develop');
    run(main, 'worktree', 'add', '--quiet', '-b', 'feature/wt', worktree, 'develop');

    return { main, worktree };
}

function r1State(repository: string, runId: string, status: RunState['status']): RunState {
    return { runId, repository, createdAt: '2026-11-26T12:00:00.000Z', status, reason: null, punchLists: [] };
}

describe('R-1 ownership, durable RunStore, and notes guarantees [pl-0:R-1]', () => {
    it('extracts dotted punch-list task names via the last dot in copyNotesToEvents [pl-0:R-1]', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-r1-dotted-'));
        const file = notesFile(dir, 'pay.v2', 'audit');
        const events: Record<string, unknown>[] = [];

        addNote(file, { agent: 'main', type: 'candidate', text: 'Check rounding', file: null, line: null });
        copyNotesToEvents(file, 0, (record) => events.push(record));

        assert.equal(events[0]?.['task'], 'audit');
    });

    it('generates distinct same-second run IDs, keeps read discovery side-effect-free, shares state across linked worktrees, and preserves current on ordinary saves [pl-0:R-1]', () => {
        const prevStateHome = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-r1-state-'));

        try {
            const clock = new Date('2026-11-26T12:00:00.000Z');
            const firstId = newRunId(clock);
            const secondId = newRunId(clock);

            assert.notEqual(firstId, secondId, 'same-second run IDs must be unique');

            const { main, worktree } = gitInitWorktrees();

            assert.equal(RunStore.latest(main), null);
            assert.equal(RunStore.find(main, 'missing'), null);
            assert.equal(existsSync(repositoryStateDirectory(main)), false, 'read discovery must create no directories');

            // Start a run from a linked worktree and verify primary checkout immediately sees it.
            const first = new RunStore(worktree, firstId);

            first.save(r1State(worktree, firstId, 'paused'));
            assert.equal(RunStore.latest(main)?.runId, firstId, 'primary checkout must discover run created in linked worktree');
            assert.equal(RunStore.latest(worktree)?.runId, firstId);

            const second = new RunStore(main, secondId);

            second.save({ ...r1State(main, secondId, 'held'), createdAt: '2026-11-26T12:01:00.000Z' });
            assert.equal(RunStore.latest(main)?.runId, secondId);

            // Re-saving the earlier run via RunStore.find must NOT flip `current` back to firstId.
            const reopened = RunStore.find(main, firstId)!;

            reopened.save(r1State(worktree, firstId, 'stopped'));
            assert.equal(RunStore.latest(main)?.runId, secondId, 'ordinary saves must not change the active run');
        } finally {
            if (prevStateHome === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevStateHome;
        }
    });

    it('quarantines torn trailing fragments on events and transcripts and refuses interior corruption [pl-0:R-1]', () => {
        const prevStateHome = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-r1-jsonl-'));

        try {
            const { main } = gitInitWorktrees();
            const runId = newRunId();
            const store = new RunStore(main, runId);

            store.save(r1State(main, runId, 'running'));
            store.event({ type: 'ok', step: 1 });
            appendFileSync(join(store.directory, 'events.jsonl'), '{"type":"torn');
            store.event({ type: 'recovered', step: 2 });

            let events: Record<string, unknown>[] = [];
            let eventsErr: unknown;

            try {
                events = store.events();
            } catch (error) {
                eventsErr = error;
            }

            assert.equal(eventsErr, undefined, `store.events() must quarantine torn trailing fragments without throwing (${String(eventsErr)})`);
            assert.deepEqual(events.map((item) => item['type']), ['ok', 'recovered']);

            store.transcript('t1', '{"kind":"start","n":1}');
            appendFileSync(join(store.directory, 'transcripts', 't1.jsonl'), '{"kind":"partial');
            store.transcript('t1', '{"kind":"after","n":2}');

            const transcriptLines = readFileSync(join(store.directory, 'transcripts', 't1.jsonl'), 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line) as { kind: string });

            assert.deepEqual(transcriptLines.map((item) => item.kind), ['start', 'after']);

            // Interior corruption on transcript must stop appends instead of silently appending past it.
            writeFileSync(join(store.directory, 'transcripts', 'corrupt.jsonl'), '{"n":1}\n{bad-json\n{"n":2}\n');
            assert.throws(() => store.transcript('corrupt', '{"n":3}'), /corrupt JSONL/i);
        } finally {
            if (prevStateHome === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevStateHome;
        }
    });

    it('does not let stale runner.pid display metadata veto operations when no kernel lease is held [pl-0:R-1]', () => {
        const prevStateHome = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-r1-pid-'));

        try {
            const { main } = gitInitWorktrees();
            const runId = newRunId();
            const store = new RunStore(main, runId);

            store.save(r1State(main, runId, 'held'));
            // Record a live PID (process.pid) as stale display metadata while no repository lease is held.
            store.claim();

            const outcome = extendFromFile(main, join(main, 'missing.json'));

            assert.equal(outcome.exitCode, 1);
            assert.doesNotMatch(outcome.lines.join('\n'), /drives the run now/i, 'stale runner.pid must not veto once kernel lease is acquired');
            assert.match(outcome.lines.join('\n'), /doesn't exist/);
        } finally {
            if (prevStateHome === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevStateHome;
        }
    });
});
