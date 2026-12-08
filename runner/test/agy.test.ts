import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { agyCommand, agyDriver, agyFeed, agyHookProblem, agySettings, exitCodeOf, transcriptPath } from '../src/drivers/agy.ts';
import type { FeedEvent, TurnRequest } from '../src/drivers/driver.ts';
import { systemdScopesWork } from '../src/exec.ts';
import { findProfile, runtimeAbilities, settingsProblems, unrunnableReason } from '../src/profiles.ts';

const fixture = (name: string): string => new URL(`../../fixtures/runner/${name}`, import.meta.url).pathname;
const records = (name: string): Record<string, unknown>[] => readFileSync(fixture(name), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

/**
 * A real agy 1.5.12 session on gemini-4-hydrogen-high (paths and IDs changed, thinking text removed): it started a subagent that
 * counted the lines of b.txt, read and edited a.txt, ran two commands, of which DCG refused git reset --hard, and returned
 * the structured result. The second file is that subagent's transcript.
 */
const session = records('agy-subagents.jsonl');
const subagentTranscript = records('agy-subagent-transcript.jsonl');
const subagentId = '00000000-0000-4000-8000-000000000039';

function feedOf(lines: Record<string, unknown>[]): { events: FeedEvent[]; followed: string[] } {
    const events: FeedEvent[] = [];
    const followed: string[] = [];
    const feed = agyFeed((event) => events.push(event), (path, read) => {
        followed.push(path);
        subagentTranscript.forEach(read);

        return () => undefined;
    });

    for (const record of lines) feed.read(record);
    feed.close();

    return { events, followed };
}

function request(overrides: Partial<TurnRequest> = {}): TurnRequest {
    return {
        cwd: '/repo', message: 'Do the task.', sessionId: null, profile: findProfile('google-gemini-4-neon')!, effort: 'xhigh',
        subagentModel: null, subagentEffort: null, schema: { type: 'object' }, readDirectories: ['/lad/guidance'], writableDirectories: ['/home/me/.lando'],
        caps: { memoryMax: '24G', cpuQuota: '1600%' }, feed: () => {}, transcript: () => {}, ...overrides,
    };
}

describe('the feed of an agy session with a subagent', () => {
    const { events, followed } = feedOf(session);
    const main = events.filter((event) => event.agent === undefined && event.kind !== 'subagent');
    const sub = events.filter((event) => event.agent === subagentId);

    it('starts the subagent with its role and type, and follows the transcript its step names', () => {
        assert.deepEqual(events[0], { kind: 'subagent', id: subagentId, label: 'Line Counter', agentType: 'research', state: 'started' });
        assert.deepEqual(followed, [`/home/lad/.gemini/antigravity-cli/brain/${subagentId}/.system_generated/logs/transcript.jsonl`]);
    });

    it("shows the subagent's own command and read, tagged with its id", () => {
        assert.deepEqual(sub.map((event) => event.kind), ['command', 'read', 'tool']);
        assert.match(sub[0]?.kind === 'command' ? sub[0].command : '', /^wc -l \/work\/farewell\/b\.txt/);
        assert.deepEqual(sub[1], { kind: 'read', path: '/work/farewell/b.txt', agent: subagentId });
    });

    it('ends the subagent when its transcript shows a response with no tool call, before the main agent goes on', () => {
        const endAt = events.findIndex((event) => event.kind === 'subagent' && event.state === 'completed');

        assert.ok(endAt > 0);
        assert.ok(endAt < events.findIndex((event) => event.kind === 'read' && event.agent === undefined));
        assert.equal(events.filter((event) => event.kind === 'subagent').length, 2);
    });

    it("shows the main agent's message, read, edit, and commands, with exit codes, and DCG's refusal", () => {
        assert.deepEqual(main.map((event) => event.kind), ['message', 'read', 'file', 'command', 'command', 'error']);
        assert.deepEqual(main.slice(1, 5), [
            { kind: 'read', path: '/work/farewell/a.txt' },
            { kind: 'file', path: '/work/farewell/a.txt', change: 'edit_file' },
            { kind: 'command', command: 'git diff --stat', exitCode: 0 },
            { kind: 'command', command: 'git reset --hard', exitCode: null },
        ]);
        assert.match(main[5]?.kind === 'error' ? main[5].text : '', /denied by pre-tool hook: BLOCKED by dcg/);
    });

    it('leaves the structured result out of the messages', () => {
        assert.ok(events.every((event) => event.kind !== 'message' || !event.text.startsWith('{')));
    });

    it('ends a subagent that is still working when the turn ends as stopped', () => {
        const events: FeedEvent[] = [];
        const feed = agyFeed((event) => events.push(event), () => () => undefined);

        for (const record of session) feed.read(record);
        feed.close();

        assert.deepEqual(events.filter((event) => event.kind === 'subagent').map((event) => event.kind === 'subagent' && event.state), ['started', 'stopped']);
    });
});

describe('the agy command', () => {
    it('names the model with the effort, because agy names each thinking level as a model', () => {
        const command = agyCommand(request());

        assert.equal(command[command.indexOf('--model') + 1], 'gemini-4-neon-xhigh');
        assert.equal(agyCommand(request({ profile: findProfile('google-gemini-4-carbon')!, effort: 'high' })).includes('gemini-4-carbon-high'), true);
    });

    it('passes settings for this session only: no prompts, no terminal sandbox, and the extra directories', () => {
        const command = agyCommand(request());

        assert.deepEqual(JSON.parse(command[command.indexOf('--settings') + 1]!), agySettings(request()));
        assert.deepEqual(agySettings(request()), {
            toolPermission: 'always-proceed',
            enableTerminalSandbox: false,
            permissions: { allow: ['command(*)', 'read_file(/lad/guidance)', 'write_file(/home/me/.lando)'] },
        });
        assert.deepEqual(command.filter((_, index) => command[index - 1] === '--add-dir'), ['/lad/guidance', '/home/me/.lando']);
    });

    it('passes the schema, resumes a session by its conversation id, and starts agy by its full path', () => {
        const command = agyCommand(request({ sessionId: 'abc', program: '/home/me/.local/bin/agy' }));

        assert.equal(command[0], '/home/me/.local/bin/agy');
        assert.equal(command[command.indexOf('--json-schema') + 1], '{"type":"object"}');
        assert.equal(command[command.indexOf('--conversation') + 1], 'abc');
        assert.equal(agyCommand(request()).includes('--conversation'), false);
        assert.equal(agyCommand(request({ program: undefined }))[0], 'agy');
    });

    it('reads the exit code from the text of the output', () => {
        assert.equal(exitCodeOf('Created At: x\nCommand exited with code 2.\n\nCommand output:\n'), 2);
        assert.equal(exitCodeOf('Started in the background.'), null);
        assert.equal(exitCodeOf(undefined), null);
    });

    it("reads transcript_full.jsonl beside a subagent's transcript when it exists", () => {
        const directory = mkdtempSync(join(tmpdir(), 'lad-agy-'));

        assert.equal(transcriptPath(`file://${directory}/transcript.jsonl`), `${directory}/transcript.jsonl`);
        writeFileSync(join(directory, 'transcript_full.jsonl'), '');
        assert.equal(transcriptPath(`file://${directory}/transcript.jsonl`), `${directory}/transcript_full.jsonl`);
    });
});

describe('the Gemini 4 profiles', () => {
    it('run on agy at high or above; Carbon only at high', () => {
        for (const id of ['google-gemini-4-hydrogen', 'google-gemini-4-neon', 'google-gemini-4-carbon']) {
            const profile = findProfile(id)!;

            assert.equal(profile.vendor, 'google');
            assert.equal(profile.runtime, 'agy');
            assert.equal(unrunnableReason(profile), null);
        }

        assert.deepEqual(findProfile('google-gemini-4-neon')?.efforts, ['high', 'xhigh']);
        assert.deepEqual(findProfile('google-gemini-4-carbon')?.efforts, ['high']);
    });

    it('refuse a subagent profile or effort, which agy cannot set', () => {
        const settings = { profile: 'google-gemini-4-neon', effort: 'xhigh', subagentProfile: null, subagentEffort: null };

        assert.deepEqual(settingsProblems(settings), []);
        assert.match(settingsProblems({ ...settings, subagentProfile: 'google-gemini-4-hydrogen' }).join('\n'), /can't set the model of subagents on agy/);
        assert.match(settingsProblems({ ...settings, subagentEffort: 'high' }).join('\n'), /subagents on agy take the main agent's effort/);
        assert.equal(runtimeAbilities.agy.liveMessages, false);
    });
});

describe("the check of agy's DCG hook", () => {
    /** A hooks file whose run_command hook is a script that prints output. */
    function hooks(output: string, matcher = 'run_command'): string {
        const directory = mkdtempSync(join(tmpdir(), 'lad-agy-hooks-'));
        const script = join(directory, 'guard');

        writeFileSync(script, `#!/bin/sh\ncat > /dev/null\nprintf '%s' '${output}'\n`);
        chmodSync(script, 0o755);
        writeFileSync(join(directory, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher, hooks: [{ type: 'command', command: script }] }] } }));

        return join(directory, 'hooks.json');
    }

    it('passes when the run_command hook refuses git reset --hard', () => {
        assert.equal(agyHookProblem(hooks('{"decision":"deny","reason":"BLOCKED by dcg"}')), null);
    });

    it('fails when the hook allows it, as DCG 0.15 did with an answer agy does not accept', () => {
        assert.match(agyHookProblem(hooks('{"decision":"block"}')) ?? '', /didn't refuse git reset --hard; agy needs DCG 0\.16\.0 or later/);
    });

    it('fails when the matcher is Bash, which dcg install --agy writes and agy never matches', () => {
        assert.match(agyHookProblem(hooks('{"decision":"deny"}', 'Bash')) ?? '', /no PreToolUse command hook with the matcher run_command/);
    });

    it('fails when the hooks file is missing', () => {
        assert.match(agyHookProblem('/nowhere/hooks.json') ?? '', /missing or isn't JSON/);
    });
});

describe('an agy turn', { skip: systemdScopesWork() ? false : 'systemd user scopes do not work here' }, () => {
    /** A program that reads its input and prints the given records, as agy prints its stream. */
    function fakeAgy(lines: Record<string, unknown>[], stderr = ''): string {
        const directory = mkdtempSync(join(tmpdir(), 'lad-fake-agy-'));
        const program = join(directory, 'agy');

        writeFileSync(join(directory, 'stream.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
        writeFileSync(program, `#!/bin/sh\ncat > "${directory}/input.txt"\ncat "${directory}/stream.jsonl"\nprintf '%s' '${stderr}' >&2\n`);
        chmodSync(program, 0o755);

        return program;
    }

    const result = (fields: Record<string, unknown>): Record<string, unknown> => ({
        event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'Done.', duration_seconds: 2.5, num_turns: 1, usage: { input_tokens: 100, cache_read_tokens: 50, output_tokens: 30 }, ...fields },
    });

    it('returns the session, the structured result, and the usage of the recorded session', async () => {
        const events: FeedEvent[] = [];
        const outcome = await agyDriver.turn(request({ cwd: tmpdir(), program: fakeAgy(session), feed: (event) => events.push(event), readDirectories: [], writableDirectories: [] }));

        assert.equal(outcome.error, null);
        assert.equal(outcome.sessionId, '00000000-0000-4000-8000-000000000038');
        assert.equal((outcome.output as { status?: string }).status, 'done');
        assert.deepEqual(events.find((event) => event.kind === 'session'), { kind: 'session', sessionId: '00000000-0000-4000-8000-000000000038' });
        assert.equal(events.filter((event) => event.kind === 'usage').length, 1);
    });

    it('counts cached input with the input, and leaves the cost unknown', async () => {
        const events: FeedEvent[] = [];

        await agyDriver.turn(request({ cwd: tmpdir(), program: fakeAgy([result({ structured_output: { status: 'done' } })]), feed: (event) => events.push(event), readDirectories: [], writableDirectories: [] }));

        assert.deepEqual(events.find((event) => event.kind === 'usage'), { kind: 'usage', detail: '1 turns, 3s', costUsd: null, inputTokens: 150, cachedInputTokens: 50, outputTokens: 30, durationMs: 2500 });
    });

    it('reports a turn that agy ended with an error', async () => {
        const outcome = await agyDriver.turn(request({ cwd: tmpdir(), program: fakeAgy([result({ status: 'ERROR', response: '', error: 'interrupted' })]), readDirectories: [], writableDirectories: [] }));

        assert.equal(outcome.error, 'agy ended with ERROR: interrupted');
    });

    // A tool that needs a permission no rule grants is refused in print mode, and agy reports SUCCESS with no output.
    it('reports a turn with no output as an error, with what agy printed', async () => {
        const program = fakeAgy([result({ response: '' })], 'jetski: no output produced — a tool required the "write_file" permission');
        const outcome = await agyDriver.turn(request({ cwd: tmpdir(), program, readDirectories: [], writableDirectories: [] }));

        assert.match(outcome.error ?? '', /^agy ended the turn with no output: jetski: no output produced/);
    });

    it('reports an exit without a result', async () => {
        const outcome = await agyDriver.turn(request({ cwd: tmpdir(), program: fakeAgy([], 'Print mode: not authenticated'), readDirectories: [], writableDirectories: [] }));

        assert.match(outcome.error ?? '', /^agy exited 0 without a result: Print mode: not authenticated/);
    });
});
