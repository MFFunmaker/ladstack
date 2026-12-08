import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Writable } from 'node:stream';
import type { Caps } from '../config.ts';
import { bwrapReadOnlyArgs, bwrapReadOnlyWorks, capped } from '../exec.ts';
import type { BwrapBindPair } from '../exec.ts';
import type { Profile, Runtime } from '../profiles.ts';
import type { Allowed } from '../punch-list.ts';

/** How a subagent's work stands: it started, it finished, it failed, or it was stopped. */
export type SubagentState = 'started' | 'completed' | 'failed' | 'stopped';

/**
 * What the live feed shows: one line per message, command, file change, file read, or tool call, and one line
 * when a subagent starts or ends. agent is absent for the main agent; for an action of a subagent, it is the id
 * of the tool call that started that subagent (the id of its "subagent" events).
 */
export type FeedEvent = (
    | { kind: 'session'; sessionId: string }
    | { kind: 'message'; text: string }
    | { kind: 'command'; command: string; exitCode: number | null }
    | { kind: 'file'; path: string; change: string }
    | { kind: 'read'; path: string }
    | { kind: 'tool'; name: string; detail: string }
    | { kind: 'subagent'; id: string; label: string; agentType: string; state: SubagentState }
    /**
     * costUsd is what the runtime reports. Claude Code reports a resumed session's running total, so the scorecard
     * subtracts the session's previous total; sessionId says which session. inputTokens includes cachedInputTokens.
     */
    | { kind: 'usage'; detail: string; costUsd: number | null; inputTokens: number | null; cachedInputTokens?: number | null; outputTokens: number | null; durationMs: number | null; sessionId?: string | null }
    | { kind: 'error'; text: string }
) & { agent?: string };

export interface TurnRequest {
    /** The full path of the runtime's CLI, from the run state. Without it the driver starts the CLI by its name. */
    program?: string;
    /** Variables the runner adds to the runtime's environment, such as LAD_NOTES. Its commands and subagents inherit them. */
    environment?: Record<string, string>;
    cwd: string;
    /** The first prompt, or the follow-up sent to a resumed session. */
    message: string;
    /** null starts a new session. */
    sessionId: string | null;
    profile: Profile;
    /** The main agent's effort: one of the profile's efforts. */
    effort: string;
    /** The model ID the agent's subagents use, or null for the main agent's model. */
    subagentModel: string | null;
    /** The subagents' effort, or null for the main agent's effort. */
    subagentEffort: string | null;
    schema: Record<string, unknown>;
    /** Task write authority enforced by the driver (read-only tasks must not receive repo/git write grants). */
    allowed?: Allowed;
    /** Explicit read-only convenience flag mirroring `allowed === 'read-only'`. */
    readOnly?: boolean;
    /** Directories outside the repository the agent reads, such as the guidance. */
    readDirectories: string[];
    /** Directories outside the repository a sandboxed runtime may write, from ladstack.json's writableRoots. */
    writableDirectories: string[];
    /** Private controller-owned scratch directory (TMPDIR) for read-only turns. */
    scratchDirectory?: string;
    /** Controller-owned per-task persistent runtime state directory (e.g. isolated CODEX_HOME) for read-only turns. */
    runtimeStateDirectory?: string;
    /** Explicit read-only source->dest bind pairs inside kernel bwrap confinement (e.g. ignored .env). */
    roBindPairs?: BwrapBindPair[];
    /** Explicit read-write scratch overlay bind pairs inside kernel bwrap confinement (e.g. Laravel storage/cache). */
    rwBindPairs?: BwrapBindPair[];
    /** Host paths masked with an empty tmpfs inside the kernel read-only mount namespace (e.g. canonical checkout) (AU-1). */
    maskedPaths?: string[];
    caps: Caps;
    feed: (event: FeedEvent) => void;
    /** Receives every raw line the runtime prints. */
    transcript: (line: string) => void;
    /** Aborted when the runner must stop the turn before the agent ends it. The driver then stops the runtime; its session can be resumed. */
    signal?: AbortSignal;
    /**
     * A driver whose runtime takes a message while a turn runs calls this once with a function that
     * sends one. The runner calls that function for each message the user sends during the turn.
     */
    onLive?: (send: (text: string) => void) => void;
    /** The driver calls this when the runtime shows that the agent received a message sent during the turn. */
    delivered?: (text: string) => void;
    /** Bound endpoint scope supplied by the controller when dispatching a qualified `endpoint` runtime turn (PL-2 R-1). */
    endpointScope?: unknown;
}

export interface TurnOutcome {
    sessionId: string | null;
    /** The structured result, or null when the runtime returned none. */
    output: unknown;
    error: string | null;
}

export interface Driver {
    /** Whether this driver enforces read-only confinement; false marks an unqualified runtime for read-only roles. */
    canEnforceReadOnly?: boolean;
    turn(request: TurnRequest): Promise<TurnOutcome>;
}

/** Strict allowlist of non-secret base environment keys and explicit POSIX locale keys forwarded to read-only native sessions (AU-1). */
const READ_ONLY_ALLOWED_ENV_KEYS = new Set([
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'LANG',
    'LANGUAGE',
    'LC_ALL',
    'LC_CTYPE',
    'LC_COLLATE',
    'LC_MESSAGES',
    'LC_MONETARY',
    'LC_NUMERIC',
    'LC_TIME',
    'LC_PAPER',
    'LC_NAME',
    'LC_ADDRESS',
    'LC_TELEPHONE',
    'LC_MEASUREMENT',
    'LC_IDENTIFICATION',
    'TERM',
    'COLORTERM',
    'TZ',
    'NO_COLOR',
    'FORCE_COLOR',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
]);

/** Runtime-specific model API credential keys allowed ONLY for their matching runtime (AU-1). */
const RUNTIME_AUTH_ENV_KEYS: Record<Runtime, readonly string[]> = {
    claude: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
    codex: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
    grok: ['XAI_API_KEY'],
    agy: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    endpoint: [],
};

/**
 * Builds a strictly allowlisted child environment for read-only native sessions so arbitrary host
 * credentials (including synthetic `LC_*` keys like `LC_VERIFIER_SECRET`) and host service bus
 * sockets (`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`) never leak into read-only turns (AU-1).
 */
export function restrictedReadOnlyEnv(
    baseEnv: NodeJS.ProcessEnv = process.env,
    overrides: Record<string, string> = {},
    runtime?: Runtime,
): NodeJS.ProcessEnv {
    const allowedRuntimeKeys = new Set(runtime === undefined ? [] : RUNTIME_AUTH_ENV_KEYS[runtime]);
    const filtered: NodeJS.ProcessEnv = {};

    for (const [key, value] of Object.entries(baseEnv)) {
        if (value === undefined) continue;

        if (READ_ONLY_ALLOWED_ENV_KEYS.has(key) || allowedRuntimeKeys.has(key)) {
            filtered[key] = value;
        }
    }

    return { ...filtered, ...overrides };
}

function existingRealPaths(paths: readonly (string | undefined)[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];

    for (const entry of paths) {
        if (entry === undefined || entry === '' || !existsSync(entry)) continue;

        try {
            const real = realpathSync(entry);

            if (!seen.has(real)) {
                seen.add(real);
                result.push(real);
            }
        } catch {
            // Skip paths that cannot be resolved.
        }
    }

    return result;
}

/**
 * Runs a runtime's CLI in a capped scope (and inside a Linux kernel `bwrap --ro-bind` mount
 * namespace for every read-only native turn), writes the message to its stdin, and hands each
 * stdout line to the parser (AU-1).
 */
export function streamRuntime(
    command: string[],
    request: TurnRequest,
    onRecord: (record: Record<string, unknown>) => void,
    options: {
        /** Variables added to the runtime's environment. */
        environment?: Record<string, string>;
        /** Additional read-only paths mounted inside kernel bwrap confinement (e.g. driver-owned schema dir). */
        roBinds?: string[];
        /** Additional private read-write paths mounted inside kernel bwrap confinement (e.g. isolated CODEX_HOME). */
        rwBinds?: string[];
        /** Takes over the runtime's input. Without it, the input is the request's message and then its end. stop ends the runtime. */
        input?: (stdin: Writable, stop: () => void) => void;
        /** The signal that stops the runtime in a way its session survives. The default is SIGTERM. */
        stopSignal?: NodeJS.Signals;
    } = {},
): Promise<{ exitCode: number; stderr: string }> {
    const isReadOnly = request.allowed === 'read-only' || request.readOnly === true;
    let effectiveCommand = command;
    const readOnlyChildEnv = isReadOnly
        ? restrictedReadOnlyEnv(
            process.env,
            { ...(request.scratchDirectory === undefined ? {} : { TMPDIR: request.scratchDirectory }), ...options.environment },
            request.profile.runtime,
        )
        : undefined;

    if (isReadOnly) {
        if (!bwrapReadOnlyWorks()) {
            return Promise.resolve({
                exitCode: 126,
                stderr: 'kernel read-only mount (bwrap) is unavailable; refusing unconfined read-only runtime launch',
            });
        }

        const roCwd = existsSync(request.cwd) ? realpathSync(request.cwd) : request.cwd;
        const roBinds = existingRealPaths([roCwd, ...request.readDirectories, ...(options.roBinds ?? [])]);
        const rwBinds = existingRealPaths([request.scratchDirectory, request.runtimeStateDirectory, ...request.writableDirectories, ...(options.rwBinds ?? [])]);
        // Mask canonical checkout plus host user/system D-Bus and systemd manager sockets inside the read-only mount namespace (AU-1).
        const xdgRuntime = process.env['XDG_RUNTIME_DIR'];
        const extraXdgRuntime = xdgRuntime !== undefined && xdgRuntime !== '' && !xdgRuntime.startsWith('/run/user/') && xdgRuntime !== '/run/user'
            ? [xdgRuntime]
            : [];
        const tmpfsMasks = existingRealPaths([
            ...(request.maskedPaths ?? []),
            '/run/user',
            '/run/dbus',
            '/run/systemd',
            ...extraXdgRuntime,
        ]);

        effectiveCommand = bwrapReadOnlyArgs(command, {
            cwd: roCwd,
            roBinds,
            roBindPairs: request.roBindPairs,
            rwBinds,
            rwBindPairs: request.rwBindPairs,
            tmpfsMasks,
            env: readOnlyChildEnv,
        });
    }

    const [file, ...args] = capped(request.caps, effectiveCommand);
    // Keep outer host bus env when systemd-run wraps bwrap (bwrap applies `--clearenv` + `--setenv` before exec'ing the child).
    const childEnv = isReadOnly
        ? (file === 'systemd-run' ? process.env : readOnlyChildEnv)
        : { ...process.env, ...options.environment };

    return new Promise((resolve) => {
        const child = spawn(file!, args, { cwd: request.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv });
        let stderr = '';
        // systemd-run --scope replaces itself with the runtime, so this signal reaches the runtime.
        const stop = (): void => void child.kill(options.stopSignal ?? 'SIGTERM');

        if (request.signal?.aborted === true) stop();
        request.signal?.addEventListener('abort', stop, { once: true });

        child.stderr.on('data', (chunk: Buffer) => {
            stderr = (stderr + chunk.toString('utf8')).slice(-20_000);
        });
        createInterface({ input: child.stdout }).on('line', (line) => {
            request.transcript(line);

            try {
                const record = JSON.parse(line) as unknown;

                if (record !== null && typeof record === 'object') {
                    onRecord(record as Record<string, unknown>);
                }
            } catch {
                // A line that isn't JSON stays in the transcript only.
            }
        });
        child.on('error', (error) => resolve({ exitCode: 127, stderr: `${stderr}${error.message}` }));
        child.on('close', (code) => {
            request.signal?.removeEventListener('abort', stop);
            resolve({ exitCode: code ?? 1, stderr });
        });
        // A runtime that exits early closes its input; the exit is reported above.
        child.stdin.on('error', () => undefined);

        if (options.input === undefined) child.stdin.end(request.message);
        else options.input(child.stdin, stop);
    });
}

/** A number from a runtime's record, or null when it's missing. */
export function numberOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function firstLine(text: string, limit = 200): string {
    const line = text.trim().split('\n')[0] ?? '';

    return line.length > limit ? `${line.slice(0, limit)}…` : line;
}
