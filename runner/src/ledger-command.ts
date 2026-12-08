import { resolve } from 'node:path';
import { findProfile, profileIds } from './profiles.ts';
import { ledgerLine, notesByHandle, planFromNotes, readLedger, recordDecision, reviewFromNotes, reviewSettings, shownPath } from './ledger.ts';
import type { SettingsLayer } from './profiles.ts';
import type { LedgerNote, LedgerStatus } from './ledger.ts';

export const notesUsage = `  lad notes [--status offered|judge|limit|dismissed|planned|resolved|closed|all] [--json] [--repo <dir>]
  lad notes dismiss <handle>... --reason <text> [--repo <dir>]
  lad notes restore <handle>... [--repo <dir>]
  lad notes promote <handle>... [--repo <dir>]
  lad notes plan <handle>... [--profile <id>] [--repo <dir>]
  lad notes review <handle>... | --all [--profile <id>] [--effort <level>] [--subagent-profile <id>] [--subagent-effort <level>] [--repo <dir>]`;

const statuses: (LedgerStatus | 'all')[] = ['offered', 'judge', 'limit', 'dismissed', 'planned', 'resolved', 'closed', 'all'];

/**
 * lad notes: lists the repository's notes ledger, dismisses or restores notes, and writes a planning punch list from
 * chosen notes. Returns the exit code.
 */
export function notesCommand(args: string[], write: (text: string) => void = (text) => process.stdout.write(text)): number {
    const fail = (message: string): number => {
        process.stderr.write(`${message}\n\nUsage:\n${notesUsage}\n`);

        return 1;
    };
    const [action, ...rest] = ['dismiss', 'restore', 'promote', 'plan', 'review'].includes(args[0] ?? '') ? args : ['list', ...args];
    const options: { repo: string; status: LedgerStatus | 'all'; json: boolean; reason: string | null; profile: string | null; handles: string[]; all: boolean; settings: SettingsLayer } = {
        repo: process.cwd(), status: 'offered', json: false, reason: null, profile: null, handles: [], all: false, settings: {},
    };

    for (let index = 0; index < rest.length; index += 1) {
        const arg = rest[index]!;
        const value = (): string | undefined => rest[++index];

        if (arg === '--repo') options.repo = value() ?? '';
        else if (arg === '--status') options.status = (value() ?? '') as LedgerStatus | 'all';
        else if (arg === '--json') options.json = true;
        else if (arg === '--reason') options.reason = value() ?? null;
        else if (arg === '--profile') options.profile = value() ?? null;
        else if (arg === '--all') options.all = true;
        else if (arg === '--effort') options.settings.effort = value();
        else if (arg === '--subagent-profile') options.settings.subagentProfile = value() ?? null;
        else if (arg === '--subagent-effort') options.settings.subagentEffort = value() ?? null;
        else if (arg.startsWith('--')) return fail(`Unknown option ${arg}.`);
        else options.handles.push(arg);
    }

    const repository = resolve(options.repo);
    const notes = readLedger(repository);

    if (action === 'list') {
        if (!statuses.includes(options.status)) return fail(`--status takes ${statuses.join(', ')}.`);

        const shown = options.status === 'all' ? notes : notes.filter((note) => note.status === options.status);

        write(options.json ? `${JSON.stringify(shown, null, 2)}\n` : shown.length === 0 ? `No ${options.status === 'all' ? '' : `${options.status} `}notes.\n` : `${shown.map(ledgerLine).join('\n')}\n`);

        return 0;
    }

    if (action === 'review') {
        return review(repository, notes, options, write, fail);
    }

    if (options.handles.length === 0) return fail(`lad notes ${action} needs at least one handle; lad notes lists them.`);

    const { found, unknown, ambiguous } = notesByHandle(notes, options.handles);

    if (ambiguous.length > 0) return fail(`Ambiguous handle ${ambiguous.join(', ')} matches more than one note; pass the full canonical key instead.`);
    if (unknown.length > 0) return fail(`No single note has the handle ${unknown.join(', ')}.`);

    const at = new Date().toISOString();
    const keys = found.map((note) => note.key);

    if (action === 'dismiss') {
        if (options.reason === null || options.reason.trim() === '') return fail('lad notes dismiss needs --reason.');
        recordDecision(repository, { at, keys, kind: 'dismissed', reason: options.reason.trim() });
        write(`Dismissed ${found.length} ${found.length === 1 ? 'note' : 'notes'}.\n`);

        return 0;
    }

    if (action === 'restore') {
        recordDecision(repository, { at, keys, kind: 'restored' });
        write(`Restored ${found.length} ${found.length === 1 ? 'note' : 'notes'}.\n`);

        return 0;
    }

    if (action === 'promote') {
        const waiting = found.filter((note) => note.status !== 'judge' && note.status !== 'limit');

        if (waiting.length > 0) return fail(`Only a finding to judge or a known limit can be sent to a fix; ${waiting.map((note) => `${note.handle} is ${note.status}`).join(', ')}.`);
        recordDecision(repository, { at, keys, kind: 'promoted' });
        write(`Sent ${found.length} to the offered notes.\n`);

        return 0;
    }

    return plan(repository, found, options.profile, write, fail);
}

/** Writes a notes-review punch list for the chosen offered notes, or for every offered note with --all. */
function review(repository: string, notes: LedgerNote[], options: { handles: string[]; all: boolean; profile: string | null; settings: SettingsLayer }, write: (text: string) => void, fail: (message: string) => number): number {
    if (options.all === (options.handles.length > 0)) return fail('lad notes review needs either handles or --all.');

    const { found, unknown } = options.all ? { found: notes.filter((note) => note.status === 'offered'), unknown: [] } : notesByHandle(notes, options.handles);

    if (unknown.length > 0) return fail(`No single note has the handle ${unknown.join(', ')}.`);
    if (found.length === 0) return fail('There is no offered note to review.');

    const notOffered = found.filter((note) => note.status !== 'offered');

    if (notOffered.length > 0) return fail(`Only offered notes are reviewed; ${notOffered.map((note) => `${note.handle} is ${note.status}`).join(', ')}.`);

    const { settings, problems } = reviewSettings(repository, { ...options.settings, ...(options.profile === null ? {} : { profile: options.profile }) });

    if (problems.length > 0) return fail(problems.join('\n'));

    const made = reviewFromNotes(repository, found, settings);

    write(`Wrote ${shownPath(repository, made.file)} for ${found.length} ${found.length === 1 ? 'note' : 'notes'}, on ${settings.profile} at ${settings.effort}. Its task changes no file, so it runs on the base branch.\nRun it with: lad run ${made.file} --repo ${repository}\n`);

    return 0;
}

function plan(repository: string, found: LedgerNote[], profile: string | null, write: (text: string) => void, fail: (message: string) => number): number {
    const notOffered = found.filter((note) => note.status !== 'offered');

    if (notOffered.length > 0) return fail(`Only offered notes go into a punch list; ${notOffered.map((note) => `${note.handle} is ${note.status}`).join(', ')}.`);
    if (profile !== null && findProfile(profile) === undefined) return fail(`Unknown profile "${profile}"; the profiles are ${profileIds().join(', ')}.`);

    const made = planFromNotes(repository, found, profile === null ? {} : { profile });

    write(`Wrote ${shownPath(repository, made.file)}. Its task writes ${made.output}.\nRun it with: lad run ${made.file} --repo ${repository}\n`);

    return 0;
}
