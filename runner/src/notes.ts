import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { lockedAppendJsonl, readJsonlSafe, withFileLock } from './ownership.ts';

/**
 * Notes an agent writes while it works, as principles/keep-a-notes-file.md says: one file per task in the run's
 * state directory, notes/<punch list>.<task>.jsonl (or notes/<occurrence>.<punch list>.<task>.jsonl). Each line
 * adds a note or closes one, so the file is a history and a note's status is its last line. lad note writes the
 * lines under a persistent-inode kernel flock; the runner copies them to the run's events.jsonl during the turn,
 * so the watch page shows each note within seconds and the scorecard counts them.
 */

export const noteTypes = ['candidate', 'return', 'question', 'out-of-scope', 'observation'] as const;
export const noteClosings = ['fixed', 'finding', 'moved', 'retracted'] as const;

export type NoteType = (typeof noteTypes)[number];
export type NoteClosing = (typeof noteClosings)[number];

export interface NoteAdded {
    kind: 'note';
    /** Immutable record ID for deduplicated copying into events. Absent in legacy note lines. */
    recordId?: string;
    id: string;
    at: string;
    /** The main agent is "main"; a subagent gives its own name. */
    agent: string;
    type: NoteType;
    text: string;
    file: string | null;
    line: number | null;
}

export interface NoteClosed {
    kind: 'close';
    /** Immutable record ID for deduplicated copying into events. Absent in legacy note lines. */
    recordId?: string;
    id: string;
    at: string;
    agent: string;
    how: NoteClosing;
    reason: string;
}

export type NoteLine = NoteAdded | NoteClosed;

export interface Note extends Omit<NoteAdded, 'kind'> {
    status: 'open' | NoteClosing;
    reason: string | null;
    closedAt: string | null;
}

/**
 * The notes file of one task in a run's directory.
 * Every occurrence (including 0) gets its own unambiguous `occ-<n>/` subdirectory so dotted
 * punch-list IDs such as `1.pay.v2/audit` (occ 0) and `pay.v2/audit` (occ 1) never collide (AU-21).
 */
export function notesFile(runDirectory: string, punchList: string, task: string, occurrence = 0): string {
    return join(runDirectory, 'notes', `occ-${occurrence}`, `${punchList}.${task}.jsonl`);
}

/** Legacy flat notes paths checked strictly for read-only backward compatibility (AU-21, AU-37). */
export function legacyNotesFile(runDirectory: string, punchList: string, task: string, occurrence = 0): { prefixed: string | null; flat: string } {
    return {
        prefixed: occurrence > 0 ? join(runDirectory, 'notes', `${occurrence}.${punchList}.${task}.jsonl`) : null,
        flat: join(runDirectory, 'notes', `${punchList}.${task}.jsonl`),
    };
}

/**
 * The task a notes file belongs to, from its name.
 * Task IDs cannot contain dots (only lowercase letters, digits, and hyphens), while punch-list IDs may contain
 * dots (such as `pay.v2`). Taking the suffix after the last dot parses both legacy and dotted punch-list names.
 */
export function taskOf(file: string): string {
    const name = basename(file, '.jsonl');
    const lastDot = name.lastIndexOf('.');

    return lastDot === -1 ? name : name.slice(lastDot + 1);
}

/** Stable identity for a note line when deduplicating copies into events.jsonl. */
export function noteLineRecordId(line: NoteLine, index: number): string {
    if (typeof line.recordId === 'string' && line.recordId !== '') {
        return line.recordId;
    }

    return `${index}:${line.kind}:${line.id}:${line.at}`;
}

export function readNoteLines(file: string): NoteLine[] {
    if (!existsSync(file)) return [];

    return readJsonlSafe<NoteLine>(file).items;
}

/** Each note with its status, in the order the notes were written. A close of an unknown note is left out. */
export function foldNotes(lines: NoteLine[]): Note[] {
    const notes = new Map<string, Note>();

    for (const line of lines) {
        if (line.kind === 'note') {
            const { kind: _kind, ...added } = line;

            notes.set(line.id, { ...added, status: 'open', reason: null, closedAt: null });
        } else {
            const note = notes.get(line.id);

            if (note !== undefined) notes.set(line.id, { ...note, status: line.how, reason: line.reason, closedAt: line.at });
        }
    }

    return [...notes.values()];
}

export function readNotes(file: string): Note[] {
    return foldNotes(readNoteLines(file));
}

/**
 * Runs write under a persistent-inode kernel flock, so a main agent and its subagents that write at
 * the same moment never collide and a slow/suspended holder past 10 seconds never has its lock stolen.
 */
function locked<T>(file: string, write: () => T, waitMs = 30_000): T {
    mkdirSync(dirname(file), { recursive: true });

    return withFileLock(`${file}.flock`, write, { waitMs });
}

function append(file: string, line: NoteLine): void {
    mkdirSync(dirname(file), { recursive: true });
    lockedAppendJsonl(file, line);
}

/**
 * Copies the lines of a notes file that the run's events don't have yet into the events, as note events, and
 * returns how many lines the events now hold. Supports immutable record-ID deduplication (`seen`) alongside
 * legacy count-based copying, and tags events with optional occurrence/punchList identity.
 */
export function copyNotesToEvents(
    file: string,
    copied: number,
    event: (record: Record<string, unknown>) => void,
    options?: { seen?: Set<string>; occurrence?: number; punchList?: string; task?: string },
): number {
    const lines = readNoteLines(file);
    const task = options?.task ?? taskOf(file);
    const scope = {
        ...(options?.occurrence === undefined ? {} : { occurrence: options.occurrence }),
        ...(options?.punchList === undefined ? {} : { punchList: options.punchList }),
    };

    if (options?.seen !== undefined) {
        lines.forEach((line, index) => {
            const rid = noteLineRecordId(line, index);

            if (options.seen!.has(rid)) return;

            options.seen!.add(rid);
            event({ type: 'note', task, ...scope, recordId: rid, note: line });
        });

        return lines.length;
    }

    for (let index = copied; index < lines.length; index += 1) {
        const line = lines[index]!;
        const rid = noteLineRecordId(line, index);

        event({ type: 'note', task, ...scope, recordId: rid, note: line });
    }

    return lines.length;
}

/** Adds a note and returns it. Its ID is N-1, N-2, and so on, within the task. */
export function addNote(
    file: string,
    note: { agent: string; type: NoteType; text: string; file: string | null; line: number | null },
    at = new Date(),
    options: { waitMs?: number } = {},
): NoteAdded {
    return locked(file, () => {
        const added: NoteAdded = {
            kind: 'note',
            recordId: randomUUID(),
            id: `N-${readNoteLines(file).filter((line) => line.kind === 'note').length + 1}`,
            at: at.toISOString(),
            ...note,
        };

        append(file, added);

        return added;
    }, options.waitMs);
}

/** Closes a note and returns the exact persisted closure record written under the kernel lock (PL-1 R-3). */
export function closeNoteWithReceipt(
    file: string,
    close: { id: string; agent: string; how: NoteClosing; reason: string },
    at = new Date(),
    options: { waitMs?: number } = {},
): { ok: true; record: NoteClosed & { recordId: string } } | { ok: false; problem: string } {
    return locked(file, () => {
        const note = readNotes(file).find((entry) => entry.id === close.id);

        if (note === undefined) return { ok: false, problem: `there is no note ${close.id}` };
        if (note.status !== 'open') return { ok: false, problem: `note ${close.id} is already closed as ${note.status}` };

        const record: NoteClosed & { recordId: string } = {
            kind: 'close',
            recordId: randomUUID(),
            at: at.toISOString(),
            ...close,
        };

        append(file, record);

        return { ok: true, record };
    }, options.waitMs);
}

/** Closes a note. Returns the problem when there is no such note or it is already closed. */
export function closeNote(
    file: string,
    close: { id: string; agent: string; how: NoteClosing; reason: string },
    at = new Date(),
    options: { waitMs?: number } = {},
): string | null {
    const res = closeNoteWithReceipt(file, close, at, options);

    return res.ok ? null : res.problem;
}

/** One line for a person or an agent: the ID, the status, the type, the place, and the text. */
export function noteLine(note: Note): string {
    const place = note.file === null ? '' : ` ${note.file}${note.line === null ? '' : `:${note.line}`}`;
    const agent = note.agent === 'main' ? '' : ` (${note.agent})`;
    const closed = note.status === 'open' ? '' : ` — ${note.reason}`;

    return `${note.id} ${note.status} ${note.type}${place}${agent}: ${note.text}${closed}`;
}

/**
 * The lad note command. The notes file comes from --notes or from LAD_NOTES, which the runner sets for each task.
 *
 *   lad note <text> [--type <type>] [--file <path>[:<line>]] [--agent <name>]
 *   lad note --close <id> --how <fixed|finding|moved|retracted> --reason <text> [--agent <name>]
 *   lad note --list [--open]
 */
export function noteCommand(args: string[], environment: NodeJS.ProcessEnv = process.env, write: (text: string) => void = (text) => process.stdout.write(text)): number {
    const options: Record<string, string | true> = {};
    const words: string[] = [];

    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!;

        if (arg === '--list' || arg === '--open') {
            options[arg.slice(2)] = true;
        } else if (arg.startsWith('--')) {
            const value = args[++index];

            if (value === undefined) return usageError(`${arg} needs a value.`, write);

            options[arg.slice(2)] = value;
        } else {
            words.push(arg);
        }
    }

    const file = typeof options['notes'] === 'string' ? options['notes'] : environment['LAD_NOTES'];

    if (file === undefined || file === '') return usageError('Give the notes file with --notes, or run inside a LAD Stack task, which sets LAD_NOTES.', write);

    const agent = typeof options['agent'] === 'string' ? options['agent'] : 'main';

    if (options['list'] === true) {
        const notes = readNotes(file).filter((note) => options['open'] !== true || note.status === 'open');

        write(notes.length === 0 ? 'No notes.\n' : `${notes.map(noteLine).join('\n')}\n`);

        return 0;
    }

    if (typeof options['close'] === 'string') {
        const how = options['how'];
        const reason = typeof options['reason'] === 'string' ? options['reason'].trim() : '';

        if (typeof how !== 'string' || !(noteClosings as readonly string[]).includes(how)) return usageError(`--how must be one of ${noteClosings.join(', ')}.`, write);
        if (reason === '') return usageError('--reason must say how the note closed: the commit, the finding, or why it does not hold.', write);

        const closed = closeNoteWithReceipt(file, { id: options['close'], agent, how: how as NoteClosing, reason });

        if (!closed.ok) return usageError(`${closed.problem[0]!.toUpperCase()}${closed.problem.slice(1)}.`, write);

        const receiptFile = environment['LAD_NOTES_RECEIPT_FILE'];

        if (receiptFile !== undefined && receiptFile !== '') {
            const timeoutMs = Number(environment['LAD_NOTES_RECEIPT_TIMEOUT_MS'] ?? 5000);

            if (!waitForDurableNoteReceipt(receiptFile, closed.record.recordId, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000)) {
                return usageError(`Durable note delivery was not acknowledged by the controller for record ${closed.record.recordId}.`, write);
            }
        }

        write(`Closed ${options['close']} as ${how}.\n`);

        return 0;
    }

    const text = words.join(' ').trim();
    const type = typeof options['type'] === 'string' ? options['type'] : 'observation';
    const place = typeof options['file'] === 'string' ? /^(.*?)(?::(\d+))?$/.exec(options['file']) : null;

    if (text === '') return usageError('Write the note as the text, in one argument.', write);
    if (!(noteTypes as readonly string[]).includes(type)) return usageError(`--type must be one of ${noteTypes.join(', ')}.`, write);

    const added = addNote(file, { agent, type: type as NoteType, text, file: place?.[1] ?? null, line: place?.[2] === undefined ? null : Number(place[2]) });
    const receiptFile = environment['LAD_NOTES_RECEIPT_FILE'];

    if (receiptFile !== undefined && receiptFile !== '') {
        const timeoutMs = Number(environment['LAD_NOTES_RECEIPT_TIMEOUT_MS'] ?? 5000);

        if (!waitForDurableNoteReceipt(receiptFile, added.recordId ?? '', Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000)) {
            return usageError(`Durable note delivery was not acknowledged by the controller for record ${added.recordId ?? added.id}.`, write);
        }
    }

    write(`${added.id}\n`);

    return 0;
}

function waitForDurableNoteReceipt(receiptFile: string, recordId: string, timeoutMs: number): boolean {
    if (recordId === '') return false;

    const deadline = Date.now() + timeoutMs;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));

    while (Date.now() <= deadline) {
        try {
            if (existsSync(receiptFile)) {
                const lines = readFileSync(receiptFile, 'utf8').split('\n');

                if (lines.includes(recordId)) return true;
            }
        } catch {
            // Retry until deadline.
        }

        const remaining = deadline - Date.now();

        if (remaining <= 0) break;

        Atomics.wait(sleeper, 0, 0, Math.min(20, remaining));
    }

    return false;
}

function usageError(message: string, write: (text: string) => void): number {
    write(`${message}\n`);

    return 1;
}
