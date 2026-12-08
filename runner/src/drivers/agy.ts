import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { firstLine, numberOrNull, streamRuntime } from './driver.ts';
import type { Driver, FeedEvent, SubagentState, TurnOutcome, TurnRequest } from './driver.ts';

/**
 * Tool names in agy's step records. The stream names some tools differently from the init record's tool list
 * (read_file there is view_file here, for example), so each set holds both names.
 */
const readTools = new Set(['read_file', 'view_file', 'view_file_outline']);
const fileTools = new Set(['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit']);
/** Tools that only wait or end the turn. The feed leaves them out. */
const quietTools = new Set(['finish', 'wait', 'wait_5_seconds', 'command_status']);

/** The path a file tool names. agy calls the parameter Path; the other names are for tools not yet seen in a session. */
function pathOf(parameters: Record<string, unknown>): string {
    for (const key of ['Path', 'AbsolutePath', 'TargetFile', 'File', 'FilePath']) {
        if (typeof parameters[key] === 'string') return parameters[key];
    }

    return '';
}

/** agy reports a command's exit code only in the text of the tool's output. */
export function exitCodeOf(output: unknown): number | null {
    const match = typeof output === 'string' ? /Command exited with code (-?\d+)/.exec(output) : null;

    return match === null ? null : Number(match[1]);
}

/** A subagent's transcript stores some argument values as JSON text, such as "\"a.txt\"". */
function argumentValue(value: unknown): unknown {
    if (typeof value !== 'string' || !value.startsWith('"')) return value;

    try {
        return JSON.parse(value) as unknown;
    } catch {
        return value;
    }
}

/** The feed row for one tool call, or null for a tool the feed leaves out. */
function toolRow(name: string, parameters: Record<string, unknown>, output: unknown, failed: boolean): FeedEvent | null {
    if (quietTools.has(name)) return null;
    if (name === 'run_command') return { kind: 'command', command: String(parameters['CommandLine'] ?? ''), exitCode: failed ? null : exitCodeOf(output) };
    if (readTools.has(name)) return { kind: 'read', path: pathOf(parameters) };
    if (fileTools.has(name)) return { kind: 'file', path: pathOf(parameters), change: name };

    return { kind: 'tool', name, detail: firstLine(JSON.stringify(parameters), 120) };
}

/**
 * Reads one subagent's transcript records and gives the feed its rows, tagged with the subagent's id. The transcript
 * lists a model response's tool calls with their arguments; a response with no tool call ends the subagent's turn,
 * and then ended is called.
 */
export function agySubagentFeed(feed: (event: FeedEvent) => void, id: string, ended: () => void): (record: Record<string, unknown>) => void {
    return (record) => {
        if (record['type'] !== 'PLANNER_RESPONSE') return;

        const calls = Array.isArray(record['tool_calls']) ? (record['tool_calls'] as { name?: unknown; args?: unknown }[]) : [];

        for (const call of calls) {
            const args = Object.fromEntries(Object.entries((call.args ?? {}) as Record<string, unknown>).map(([key, value]) => [key, argumentValue(value)]));
            const row = toolRow(String(call.name ?? ''), args, null, false);

            if (row !== null) feed({ ...row, agent: id });
        }

        if (calls.length === 0) ended();
    };
}

/** Follows a subagent's transcript: hands each record to read as it is written. The returned function reads the rest and stops. */
export type Follow = (transcript: string, read: (record: Record<string, unknown>) => void) => () => void;

/** The transcript file a subagent's log_uri names. agy also writes transcript_full.jsonl beside it, whose arguments are plain values. */
export function transcriptPath(logUri: string): string {
    const path = logUri.startsWith('file://') ? fileURLToPath(logUri) : logUri;
    const full = join(dirname(path), 'transcript_full.jsonl');

    return existsSync(full) ? full : path;
}

/** Polls a file each second and hands each new complete line to read, parsed. */
export const followFile: Follow = (transcript, read) => {
    let offset = 0;
    let rest = '';
    const poll = (): void => {
        if (!existsSync(transcript) || statSync(transcript).size <= offset) return;

        const descriptor = openSync(transcript, 'r');

        try {
            const buffer = Buffer.alloc(statSync(transcript).size - offset);

            offset += readSync(descriptor, buffer, 0, buffer.length, offset);
            const lines = (rest + buffer.toString('utf8')).split('\n');

            rest = lines.pop() ?? '';

            for (const line of lines) {
                try {
                    read(JSON.parse(line) as Record<string, unknown>);
                } catch {
                    // A line that isn't JSON is skipped.
                }
            }
        } finally {
            closeSync(descriptor);
        }
    };
    const timer = setInterval(poll, 1000);

    return () => {
        clearInterval(timer);
        poll();
    };
};

/**
 * Reads agy's stream-json records and gives the feed its rows: the agent's messages, each finished tool call, and the
 * start and end of each subagent. A subagent's own work is not in the stream; the subagent step names its transcript,
 * which follow reads. A subagent ends when its transcript shows a response with no tool call; the main agent can wake
 * it again, so its transcript is followed until the turn ends. close stops following, and ends each open subagent as stopped.
 */
export function agyFeed(feed: (event: FeedEvent) => void, follow: Follow = followFile): { read: (record: Record<string, unknown>) => void; close: () => void } {
    /** The text of each model response, by step index, built from its pieces. */
    const texts = new Map<number, string>();
    /** The subagents that have not ended, by id. */
    const subagents = new Map<string, { label: string; agentType: string }>();
    /** One function for each followed transcript, which reads the rest and stops. */
    const followers: (() => void)[] = [];
    const end = (id: string, state: SubagentState): void => {
        const subagent = subagents.get(id);

        if (subagent === undefined) return;
        subagents.delete(id);
        feed({ kind: 'subagent', id, label: subagent.label, agentType: subagent.agentType, state });
    };

    return {
        read: (record) => {
            const step = (record['step_update'] ?? null) as Record<string, unknown> | null;

            if (record['event'] !== 'step_update' || step === null) return;

            const index = numberOrNull(step['step_index']) ?? -1;
            const state = String(step['state'] ?? '');
            const info = (step['tool_info'] ?? {}) as Record<string, unknown>;

            if (step['step_type'] === 'agent_response') {
                const text = (texts.get(index) ?? '') + (typeof step['text_delta'] === 'string' ? step['text_delta'] : '');

                texts.set(index, text);

                if (state !== 'DONE') return;
                texts.delete(index);

                // The structured result comes as the last response's text; the feed shows it as the result, not as a message.
                if (text.trim() !== '' && !/^\s*\{[\s\S]*\}\s*$/.test(text)) feed({ kind: 'message', text: firstLine(text) });
            } else if (step['step_type'] === 'subagent' && state === 'DONE') {
                const list = ((step['subagent_info'] as { subagents?: unknown } | undefined)?.subagents ?? []) as Record<string, unknown>[];

                for (const entry of list) {
                    const id = String(entry['conversation_id'] ?? `${index}`);
                    const label = firstLine(String(entry['role'] ?? '') || String(entry['initial_prompt'] ?? '') || 'Subagent', 80);
                    const agentType = String(entry['type_name'] ?? '');

                    feed({ kind: 'subagent', id, label, agentType, state: 'started' });
                    subagents.set(id, { label, agentType });

                    if (typeof entry['log_uri'] === 'string') {
                        followers.push(follow(transcriptPath(entry['log_uri']), agySubagentFeed(feed, id, () => end(id, 'completed'))));
                    }
                }
            } else if (step['step_type'] === 'tool' && (state === 'DONE' || state === 'ERROR')) {
                const row = toolRow(String(step['tool_name'] ?? info['name'] ?? ''), (info['parameters'] ?? {}) as Record<string, unknown>, info['output'], state === 'ERROR');

                if (row !== null) feed(row);

                if (state === 'ERROR') {
                    const message = (info['error'] as { message?: unknown } | undefined)?.message;

                    feed({ kind: 'error', text: firstLine(String(message ?? 'The tool call failed.'), 300) });
                }
            }
        },
        close: () => {
            for (const stop of followers.splice(0)) stop();
            for (const id of [...subagents.keys()]) end(id, 'stopped');
        },
    };
}

/**
 * The settings for one session, passed with --settings and never saved. always-proceed runs every tool with no
 * prompt, because nobody is there to answer one. agy's terminal sandbox is off, because it hides Docker from
 * commands and project gates run through it; DCG's hook in ~/.gemini/config/hooks.json still checks each command,
 * as it does for Claude Code, which also runs without a sandbox. The allow rules let the agent read the guidance
 * and write the directories in ladstack.json's writableRoots.
 */
export function agySettings(request: Pick<TurnRequest, 'readDirectories' | 'writableDirectories' | 'allowed' | 'readOnly'>): Record<string, unknown> {
    const isReadOnly = request.allowed === 'read-only' || request.readOnly === true;

    return {
        toolPermission: 'always-proceed',
        enableTerminalSandbox: isReadOnly,
        permissions: {
            allow: [
                ...(isReadOnly ? [] : ['command(*)']),
                ...request.readDirectories.map((directory) => `read_file(${directory})`),
                ...(isReadOnly ? [] : request.writableDirectories.map((directory) => `write_file(${directory})`)),
            ],
            ...(isReadOnly ? {
                deny: ['edit_file(*)', 'write_file(*)', 'write_to_file(*)', 'replace_file_content(*)', 'multi_replace_file_content(*)', 'sed_file(*)', 'notebook_edit(*)'],
            } : {}),
        },
    };
}

/**
 * The model ID with the effort. agy names each thinking level as its own model, such as gemini-4-neon-xhigh, and
 * resolves a bare name such as gemini-4-neon to the model's default level.
 */
export function agyModel(model: string, effort: string): string {
    return `${model}-${effort}`;
}

export function agyCommand(request: TurnRequest): string[] {
    const isReadOnly = request.allowed === 'read-only' || request.readOnly === true;
    const directories = isReadOnly ? request.readDirectories : [...request.readDirectories, ...request.writableDirectories];

    return [
        request.program ?? 'agy',
        '--output-format', 'stream-json',
        '--model', agyModel(request.profile.model ?? '', request.effort),
        '--settings', JSON.stringify(agySettings(request)),
        '--json-schema', JSON.stringify(request.schema),
        ...directories.flatMap((directory) => ['--add-dir', directory]),
        ...(request.sessionId === null ? [] : ['--conversation', request.sessionId]),
    ];
}

/** The input agy gives a PreToolUse hook, for a command that DCG must refuse. */
const probeInput = JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { id: 'lad-probe', name: 'run_command', args: { CommandLine: 'git reset --hard' } }, stepIdx: 0 });

/**
 * Why DCG does not guard agy's commands, or null when it does. dcg doctor doesn't check agy, so this reads agy's
 * hooks file: a PreToolUse entry whose matcher is run_command (agy compares it with its own tool names; dcg install
 * --agy writes Bash, which never matches) must have a command hook that refuses git reset --hard when given agy's input.
 */
export function agyHookProblem(hooksFile = join(homedir(), '.gemini', 'config', 'hooks.json')): string | null {
    let entries: { matcher?: unknown; hooks?: { type?: unknown; command?: unknown }[] }[];

    try {
        entries = ((JSON.parse(readFileSync(hooksFile, 'utf8')) as { hooks?: { PreToolUse?: unknown } }).hooks?.PreToolUse ?? []) as typeof entries;
    } catch {
        return `${hooksFile} is missing or isn't JSON, so no hook guards agy's commands`;
    }

    const commands = (Array.isArray(entries) ? entries : [])
        .filter((entry) => entry.matcher === 'run_command')
        .flatMap((entry) => entry.hooks ?? [])
        .filter((hook) => hook.type === 'command' && typeof hook.command === 'string')
        .map((hook) => String(hook.command));

    if (commands.length === 0) {
        return `${hooksFile} has no PreToolUse command hook with the matcher run_command, so DCG doesn't guard agy's commands`;
    }

    const refuses = commands.some((command) => /"decision"\s*:\s*"deny"/.test(spawnSync(command, { shell: true, input: probeInput, encoding: 'utf8', timeout: 10_000 }).stdout ?? ''));

    return refuses ? null : `the run_command hook in ${hooksFile} didn't refuse git reset --hard; agy needs DCG 0.16.0 or later`;
}

/** How long the driver waits for agy to exit after the turn's result. agy waits for the agent's background commands. */
const exitWaitMs = 10_000;

/**
 * The Antigravity CLI (agy) in print mode: the message on its input, stream-json records on its output. Subagents use
 * the main agent's model. A message sent during a turn waits for the turn to end. SIGINT stops a turn, and
 * --conversation resumes the session.
 */
export const agyDriver: Driver = {
    canEnforceReadOnly: true,
    async turn(request: TurnRequest): Promise<TurnOutcome> {
        let sessionId = request.sessionId;
        let output: unknown = null;
        let error: string | null = null;
        let finished = false;
        let empty = false;
        let exitTimer: NodeJS.Timeout | null = null;
        let stopRuntime: (() => void) | null = null;
        const rows = agyFeed(request.feed);

        const exit = await streamRuntime(agyCommand(request), request, (record) => {
            rows.read(record);

            if (record['event'] === 'init' && typeof record['conversation_id'] === 'string') {
                sessionId = record['conversation_id'];
                request.feed({ kind: 'session', sessionId });
            } else if (record['event'] === 'result') {
                const result = (record['result'] ?? {}) as Record<string, unknown>;
                const usage = (result['usage'] ?? {}) as Record<string, unknown>;
                const durationMs = numberOrNull(result['duration_seconds']) === null ? null : Math.round(numberOrNull(result['duration_seconds'])! * 1000);

                finished = true;
                exitTimer ??= setTimeout(() => stopRuntime?.(), exitWaitMs);
                if (typeof result['conversation_id'] === 'string') sessionId = result['conversation_id'];
                output = result['structured_output'] ?? null;
                empty = result['status'] === 'SUCCESS' && output === null && String(result['response'] ?? '').trim() === '';

                if (result['status'] !== 'SUCCESS') {
                    error = `agy ended with ${String(result['status'])}: ${firstLine(String(result['error'] ?? result['finished_reason'] ?? ''), 400)}`;
                }

                request.feed({
                    kind: 'usage',
                    detail: `${String(result['num_turns'] ?? '?')} turns, ${Math.round((durationMs ?? 0) / 1000)}s`,
                    costUsd: null,
                    inputTokens: (numberOrNull(usage['input_tokens']) ?? 0) + (numberOrNull(usage['cache_read_tokens']) ?? 0),
                    cachedInputTokens: numberOrNull(usage['cache_read_tokens']),
                    // agy's output count includes the thinking tokens.
                    outputTokens: numberOrNull(usage['output_tokens']),
                    durationMs,
                });
            }
        }, {
            stopSignal: 'SIGINT',
            environment: request.environment ?? {},
            input: (stdin, stop) => {
                stopRuntime = stop;
                stdin.end(request.message);
            },
        });

        rows.close();
        if (exitTimer !== null) clearTimeout(exitTimer);

        if (!finished) {
            error = `agy exited ${exit.exitCode} without a result: ${firstLine(exit.stderr, 400)}`;
        } else if (empty && error === null) {
            // In print mode, a tool call that needs a permission no rule grants is refused, and agy ends the turn with no output.
            error = `agy ended the turn with no output: ${firstLine(exit.stderr, 400)}`;
        }

        return { sessionId, output, error };
    },
};
