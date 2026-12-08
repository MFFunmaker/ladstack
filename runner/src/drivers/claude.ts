import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { firstLine, numberOrNull, streamRuntime } from './driver.ts';
import type { Driver, FeedEvent, SubagentState, TurnOutcome, TurnRequest } from './driver.ts';

/**
 * Encodes a working directory the same way Claude Code maps project directories under
 * `$CLAUDE_CONFIG_DIR/projects/<encoded-cwd>/<sessionId>.jsonl`.
 */
export function claudeProjectKey(cwd: string): string {
    const resolved = existsSync(cwd) ? (() => { try { return realpathSync(cwd); } catch { return cwd; } })() : cwd;

    return resolved.replace(/[^A-Za-z0-9-]/g, '-');
}

/**
 * Prepares a private writable `CLAUDE_CONFIG_DIR` for a read-only `bwrap --ro-bind / /` turn by
 * seeding credentials and settings from the host Claude config while keeping host `~/.claude`
 * strictly kernel read-only and preserving per-task session transcripts across multi-turn answers,
 * resumes, and blind-audit disclosures.
 */
export function prepareReadOnlyClaudeConfigDir(
    targetDir: string,
    hostClaudeConfigDir = process.env['CLAUDE_CONFIG_DIR'] !== undefined && process.env['CLAUDE_CONFIG_DIR'].trim() !== ''
        ? process.env['CLAUDE_CONFIG_DIR']
        : join(homedir(), '.claude'),
    hostHomeDir = homedir(),
): string {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });

    const copyRegularFile = (src: string, dst: string, mode?: number): void => {
        if (!existsSync(src)) return;

        try {
            const stat = lstatSync(src);

            if (!stat.isFile() || stat.isSymbolicLink()) return;
            copyFileSync(src, dst);
            if (mode !== undefined) chmodSync(dst, mode);
        } catch {
            // Skip unreadable optional seed files; Claude surfaces a clear auth error if credentials are missing.
        }
    };

    // Always refresh credentials so rotated OAuth tokens stay current across resumed turns.
    copyRegularFile(join(hostClaudeConfigDir, '.credentials.json'), join(targetDir, '.credentials.json'), 0o600);

    // Refresh settings.json while removing any host CLAUDE_CODE_TMPDIR that points outside the writable scratch dir.
    const hostSettings = join(hostClaudeConfigDir, 'settings.json');
    const dstSettings = join(targetDir, 'settings.json');

    if (existsSync(hostSettings)) {
        try {
            const stat = lstatSync(hostSettings);

            if (stat.isFile() && !stat.isSymbolicLink()) {
                const raw = readFileSync(hostSettings, 'utf8');

                try {
                    const parsed = JSON.parse(raw) as Record<string, unknown>;

                    if (parsed !== null && typeof parsed === 'object' && parsed['env'] !== null && typeof parsed['env'] === 'object' && !Array.isArray(parsed['env'])) {
                        const envObj = { ...(parsed['env'] as Record<string, unknown>) };

                        delete envObj['CLAUDE_CODE_TMPDIR'];
                        parsed['env'] = envObj;
                    }

                    writeFileSync(dstSettings, `${JSON.stringify(parsed, null, 2)}\n`);
                } catch {
                    copyFileSync(hostSettings, dstSettings);
                }
            }
        } catch {
            // Skip unreadable settings.json.
        }
    }

    // Seed `.claude.json` (account/onboarding state) once if not yet present in the isolated config dir.
    const dstClaudeJson = join(targetDir, '.claude.json');

    if (!existsSync(dstClaudeJson)) {
        const hostInsideConfig = join(hostClaudeConfigDir, '.claude.json');
        const hostInHome = join(hostHomeDir, '.claude.json');

        if (existsSync(hostInsideConfig)) {
            copyRegularFile(hostInsideConfig, dstClaudeJson, 0o600);
        } else if (existsSync(hostInHome)) {
            copyRegularFile(hostInHome, dstClaudeJson, 0o600);
        }
    }

    return targetDir;
}

/**
 * Ensures an existing Claude session stored inside this task's isolated `CLAUDE_CONFIG_DIR` can be
 * resumed even if the read-only snapshot `cwd` path changed between turns (e.g., symlink resolution
 * or direct multi-turn driver calls).
 */
export function migrateReadOnlyClaudeSession(configDir: string, cwd: string, sessionId: string): boolean {
    if (sessionId.trim() === '' || sessionId.includes('/') || sessionId.includes('\\')) return false;

    const projectsDir = join(configDir, 'projects');

    if (!existsSync(projectsDir)) return false;

    const targetProjectDir = join(projectsDir, claudeProjectKey(cwd));
    const targetSessionFile = join(targetProjectDir, `${sessionId}.jsonl`);

    if (existsSync(targetSessionFile)) return true;

    try {
        for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;

            const candidateDir = join(projectsDir, entry.name);
            const candidateFile = join(candidateDir, `${sessionId}.jsonl`);

            if (!existsSync(candidateFile)) continue;

            mkdirSync(targetProjectDir, { recursive: true, mode: 0o700 });
            copyFileSync(candidateFile, targetSessionFile);

            const candidateSubdir = join(candidateDir, sessionId);
            const targetSubdir = join(targetProjectDir, sessionId);

            if (existsSync(candidateSubdir) && !existsSync(targetSubdir)) {
                cpSync(candidateSubdir, targetSubdir, { recursive: true });
            }

            return true;
        }
    } catch {
        // Best-effort migration; Claude will report clearly if the session cannot be found.
    }

    return false;
}

const fileTools = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/** The tool that starts a subagent. Claude Code 2.1 calls it Agent; earlier versions called it Task. */
const agentTools = new Set(['Agent', 'Task']);

/**
 * Reads the records of a Claude Code session and gives the feed its rows: the agent's messages and tool calls, and
 * the start and end of each subagent. Claude Code tags every record of a subagent's work with parent_tool_use_id,
 * the id of the Agent call that started it, and the rows of that work carry the same id as agent. A subagent that
 * runs in the background (in Claude Code 2.1, every subagent does) ends with a task_notification record; one that
 * runs in the foreground ends when its Agent call's result comes back.
 */
export function claudeFeed(feed: (event: FeedEvent) => void): (record: Record<string, unknown>) => void {
    /** The subagents of the session that have not ended, by the id of the call that started each one. */
    const open = new Map<string, string>();
    const end = (id: string, state: SubagentState, parent: string | null): void => {
        const label = open.get(id);

        if (label === undefined) return;
        open.delete(id);
        feed({ kind: 'subagent', id, label, agentType: '', state, ...(parent === null ? {} : { agent: parent }) });
    };

    return (record) => {
        const parent = typeof record['parent_tool_use_id'] === 'string' ? record['parent_tool_use_id'] : null;
        const tag = parent === null ? {} : { agent: parent };
        const content = (record['message'] as { content?: unknown } | undefined)?.content;
        const blocks = Array.isArray(content) ? (content as Record<string, unknown>[]) : [];

        if (record['type'] === 'assistant') {
            for (const block of blocks) {
                if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'].trim() !== '') {
                    feed({ kind: 'message', text: firstLine(block['text']), ...tag });
                } else if (block['type'] === 'tool_use') {
                    const name = String(block['name']);
                    const input = (block['input'] ?? {}) as Record<string, unknown>;

                    if (agentTools.has(name)) {
                        const id = String(block['id'] ?? '');
                        const label = firstLine(String(input['description'] ?? '') || String(input['prompt'] ?? '') || 'Subagent', 80);

                        open.set(id, label);
                        feed({ kind: 'subagent', id, label, agentType: String(input['subagent_type'] ?? 'general-purpose'), state: 'started', ...tag });
                    } else if (name === 'Bash') {
                        feed({ kind: 'command', command: String(input['command'] ?? ''), exitCode: null, ...tag });
                    } else if (name === 'Read') {
                        feed({ kind: 'read', path: String(input['file_path'] ?? ''), ...tag });
                    } else if (fileTools.has(name)) {
                        feed({ kind: 'file', path: String(input['file_path'] ?? input['notebook_path'] ?? ''), change: name, ...tag });
                    } else if (name !== 'StructuredOutput') {
                        feed({ kind: 'tool', name, detail: firstLine(JSON.stringify(input), 120), ...tag });
                    }
                }
            }
        } else if (record['type'] === 'system' && record['subtype'] === 'task_notification' && typeof record['tool_use_id'] === 'string') {
            const status = String(record['status'] ?? '');

            end(record['tool_use_id'], status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'stopped', null);
        } else if (record['type'] === 'user' && record['isReplay'] !== true) {
            // A foreground subagent ends when its call's result comes back. For a background one, that result only
            // says that it started.
            const launched = (record['tool_use_result'] as { status?: unknown } | undefined)?.status === 'async_launched';

            for (const block of blocks) {
                if (block['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string' && !launched) {
                    end(block['tool_use_id'], block['is_error'] === true ? 'failed' : 'completed', parent);
                }
            }
        }
    };
}

/** How long the driver waits, after a result, for the agent to act on a message it has not yet received. */
const lateMessageWaitMs = 45_000;

/**
 * How long the driver waits for Claude Code to exit after the turn's result. Claude Code stays alive while a
 * command that the agent started in the background still runs, and the runner's checks must not run beside it.
 */
const exitWaitMs = 10_000;

/** One user message in the form Claude Code reads from its input in stream-json mode. */
function userLine(text: string): string {
    return `${JSON.stringify({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null })}\n`;
}

/**
 * The variables that set what subagents use. CLAUDE_CODE_EFFORT_LEVEL outranks every other effort
 * setting, for the main agent and for each subagent. Without it, a subagent on another model runs
 * at that model's default effort, which can be below high. Claude Code has no separate setting for
 * the effort of subagents, so they take the main agent's effort.
 */
export function claudeEnvironment(request: Pick<TurnRequest, 'effort' | 'subagentModel'>): Record<string, string> {
    return {
        CLAUDE_CODE_EFFORT_LEVEL: request.effort,
        ...(request.subagentModel === null ? {} : { CLAUDE_CODE_SUBAGENT_MODEL: request.subagentModel, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' }),
    };
}

/** Builds the Claude Code CLI arguments, enforcing tool restrictions for read-only tasks (AU-1). */
export function claudeCommand(request: TurnRequest): string[] {
    const isReadOnly = request.allowed === 'read-only' || request.readOnly === true;
    const extraDirs = isReadOnly
        ? [...request.readDirectories, ...request.writableDirectories.filter((dir) => !dir.includes('.git') && dir !== request.cwd)]
        : request.readDirectories;

    return [
        request.program ?? 'claude', '-p',
        '--input-format', 'stream-json', '--replay-user-messages',
        '--output-format', 'stream-json', '--verbose',
        '--json-schema', JSON.stringify(request.schema),
        '--model', request.profile.model ?? '',
        '--permission-mode', isReadOnly ? 'dontAsk' : 'bypassPermissions',
        ...(isReadOnly ? ['--disallowedTools', 'Edit,MultiEdit,Write,NotebookEdit,Bash'] : []),
        '--effort', request.effort,
        ...extraDirs.flatMap((directory) => ['--add-dir', directory]),
        ...(request.sessionId === null ? [] : ['--resume', request.sessionId]),
    ];
}

/**
 * Claude Code in print mode with stream-json input and output. Sessions run with the
 * user's own configuration, so DCG's PreToolUse hook guards every command;
 * permission prompts are bypassed because nobody is there to answer them.
 * The input stays open during the turn, so the runner can pass the agent a message
 * from the user; the agent receives it when its running tool call ends.
 */
export const claudeDriver: Driver = {
    canEnforceReadOnly: true,
    async turn(request: TurnRequest): Promise<TurnOutcome> {
        const isReadOnly = request.allowed === 'read-only' || request.readOnly === true;
        let tempReadOnlyConfigDir: string | null = null;
        let readOnlyClaudeConfigDir: string | null = null;

        if (isReadOnly) {
            const stateBase = request.runtimeStateDirectory ?? request.scratchDirectory;

            if (stateBase !== undefined) {
                readOnlyClaudeConfigDir = prepareReadOnlyClaudeConfigDir(join(stateBase, 'claude-config'));
            } else {
                tempReadOnlyConfigDir = mkdtempSync(join(tmpdir(), 'ladstack-claude-config-'));
                readOnlyClaudeConfigDir = prepareReadOnlyClaudeConfigDir(tempReadOnlyConfigDir);
            }

            if (request.sessionId !== null) {
                migrateReadOnlyClaudeSession(readOnlyClaudeConfigDir, request.cwd, request.sessionId);
            }
        }

        let sessionId = request.sessionId;
        let output: unknown = null;
        let error: string | null = null;
        let finished = false;
        let input: Writable | null = null;
        let closed = false;
        /** true when Claude Code has shown that the agent received this turn's message. */
        let received = false;
        let wait: NodeJS.Timeout | null = null;
        let exitTimer: NodeJS.Timeout | null = null;
        let stopRuntime: (() => void) | null = null;
        /** Messages sent during the turn that the runtime has not yet shown as received. */
        const unreceived: string[] = [];
        const close = (): void => {
            if (closed) return;

            closed = true;
            if (wait !== null) clearTimeout(wait);
            input?.end();
            exitTimer = setTimeout(() => stopRuntime?.(), exitWaitMs);
        };

        const command = claudeCommand(request);
        const rows = claudeFeed(request.feed);

        try {
            const exit = await streamRuntime(command, request, (record) => {
                rows(record);

                if (record['type'] === 'system' && record['subtype'] === 'init' && typeof record['session_id'] === 'string') {
                    sessionId = record['session_id'];
                    request.feed({ kind: 'session', sessionId });
                } else if (record['type'] === 'user' && record['isReplay'] === true) {
                    const content = (record['message'] as { content?: unknown } | undefined)?.content;
                    const index = typeof content === 'string' ? unreceived.indexOf(content) : -1;

                    if (content === request.message) received = true;

                    if (index !== -1) {
                        request.delivered?.(unreceived.splice(index, 1)[0]!);
                    }
                } else if (record['type'] === 'result' && !received && record['num_turns'] === 0) {
                    // A session that was stopped in the middle of a turn first reports that turn, with no turns, before
                    // the agent reads this turn's message. That record is not this turn's result.
                } else if (record['type'] === 'result') {
                    finished = true;

                    if (typeof record['session_id'] === 'string') {
                        sessionId = record['session_id'];
                    }

                    output = record['structured_output'] ?? null;

                    if (record['is_error'] === true || record['subtype'] !== 'success') {
                        error = `Claude Code ended with ${String(record['subtype'])}: ${firstLine(String(record['result'] ?? ''), 400)}`;
                    }

                    const usage = (record['usage'] ?? {}) as Record<string, unknown>;
                    const input = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].map((key) => numberOrNull(usage[key]) ?? 0).reduce((sum, value) => sum + value, 0);
                    const costUsd = numberOrNull(record['total_cost_usd']);
                    const durationMs = numberOrNull(record['duration_ms']);

                    request.feed({
                        kind: 'usage',
                        detail: `${costUsd === null ? '' : `$${costUsd.toFixed(2)}, `}${String(record['num_turns'] ?? '?')} turns, ${Math.round((durationMs ?? 0) / 1000)}s`,
                        costUsd,
                        inputTokens: input,
                        cachedInputTokens: numberOrNull(usage['cache_read_input_tokens']),
                        outputTokens: numberOrNull(usage['output_tokens']),
                        durationMs,
                        sessionId: typeof record['session_id'] === 'string' ? record['session_id'] : null,
                    });

                    // A message that arrived as the turn ended starts another turn, which ends with its own result.
                    if (unreceived.length === 0) close();
                    else wait ??= setTimeout(close, lateMessageWaitMs);
                }
            }, {
                environment: {
                    ...claudeEnvironment(request),
                    ...request.environment,
                    ...(readOnlyClaudeConfigDir === null ? {} : { CLAUDE_CONFIG_DIR: readOnlyClaudeConfigDir }),
                    ...(isReadOnly && request.scratchDirectory !== undefined ? { CLAUDE_CODE_TMPDIR: request.scratchDirectory } : {}),
                },
                ...(readOnlyClaudeConfigDir === null ? {} : { rwBinds: [readOnlyClaudeConfigDir] }),
                input: (stdin, stop) => {
                    input = stdin;
                    stopRuntime = stop;
                    stdin.write(userLine(request.message));
                    request.onLive?.((message) => {
                        if (closed) return;

                        unreceived.push(message);
                        stdin.write(userLine(message));
                    });
                },
            });

            close();
            if (exitTimer !== null) clearTimeout(exitTimer);

            if (!finished) {
                error = `Claude Code exited ${exit.exitCode} without a result: ${firstLine(exit.stderr, 400)}`;
            }
        } finally {
            if (tempReadOnlyConfigDir !== null) {
                rmSync(tempReadOnlyConfigDir, { recursive: true, force: true });
            }
        }

        return { sessionId, output, error };
    },
};
