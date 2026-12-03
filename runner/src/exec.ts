import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { Caps } from './config.ts';

/** Finite default wall-clock deadline (30 minutes) applied to every shell command unless overridden (AU-29). */
export const DEFAULT_SHELL_TIMEOUT_MS = 1_800_000;

/**
 * Wraps a command in its own systemd user scope, so a runaway agent, package,
 * or test hits the memory and CPU caps instead of taking the machine down.
 * Work a wrapper hands to Docker runs in its containers, outside the scope.
 */
export function capped(caps: Caps, command: string[], unit?: string): string[] {
    return [
        'systemd-run', '--user', '--scope', '--quiet',
        ...(unit === undefined ? [] : [`--unit=${unit}`]),
        '-p', `MemoryMax=${caps.memoryMax}`, '-p', `CPUQuota=${caps.cpuQuota}`,
        '--', ...command,
    ];
}

export interface ShellOutcome {
    exitCode: number;
    /** The combined output, keeping the end when it is long. */
    output: string;
    /** Bounded stdout captured independently of stderr. */
    stdout: string;
    /** Bounded stderr captured independently of stdout. */
    stderr: string;
    /** True when stdout, stderr, or combined output was truncated at the byte/char limit. */
    truncated: boolean;
    /** Termination signal if killed by signal, else null. */
    signal: NodeJS.Signals | null;
    /** True when the wall-clock deadline expired and terminated the process tree. */
    timedOut: boolean;
    /** Unique identifier for this command invocation. */
    invocationId: string;
    /** True when process group and systemd scope unit termination were both confirmed before returning (AU-29). */
    cleanupConfirmed?: boolean;
    /** Owned systemd scope unit name when executed under systemd-run. */
    unit?: string;
}

export interface BwrapBindPair {
    src: string;
    dst: string;
}

export interface BwrapReadOnlyMountOptions {
    /** Working directory inside the mount namespace (must be an existing real path). */
    cwd: string;
    /** Paths bind-mounted read-only (`--ro-bind`) on top of the root read-only mount. */
    roBinds?: readonly string[];
    /** Explicit source -> destination read-only bind pairs (`--ro-bind src dst`). */
    roBindPairs?: readonly BwrapBindPair[];
    /** Paths bind-mounted read-write (`--bind`), e.g. private TMPDIR / scratch / note-box. */
    rwBinds?: readonly string[];
    /** Explicit source -> destination read-write scratch bind pairs (`--bind src dst`). */
    rwBindPairs?: readonly BwrapBindPair[];
    /** Paths masked with an empty tmpfs (`--tmpfs`), e.g. canonical repository checkout or host service sockets during read-only turns. */
    tmpfsMasks?: readonly string[];
    /** Exact child environment applied inside `bwrap` via `--clearenv` + `--setenv` so outer cgroup wrappers keep host bus access while the child cannot see host secrets or sockets (AU-1). */
    env?: NodeJS.ProcessEnv;
    /** Terminate child if parent dies (`--die-with-parent`). Defaults to true. */
    dieWithParent?: boolean;
}

/**
 * Wraps `command` in a Linux kernel mount namespace via `bwrap` where the entire filesystem (including
 * candidate inputs and parent directories) is mounted `MS_RDONLY` (`--ro-bind / /`) and ONLY explicit
 * private output paths (`rwBinds`) and an isolated private `/tmp` are writable (AU-3, AU-1).
 */
export function bwrapReadOnlyArgs(command: string[], options: BwrapReadOnlyMountOptions): string[] {
    const args: string[] = [
        'bwrap',
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--proc', '/proc',
        '--tmpfs', '/tmp',
    ];

    if (options.dieWithParent !== false) {
        args.push('--die-with-parent');
    }

    for (const path of options.tmpfsMasks ?? []) {
        args.push('--tmpfs', path);
    }

    for (const path of options.roBinds ?? []) {
        args.push('--ro-bind', path, path);
    }

    for (const pair of options.roBindPairs ?? []) {
        args.push('--ro-bind', pair.src, pair.dst);
    }

    for (const path of options.rwBinds ?? []) {
        args.push('--bind', path, path);
    }

    for (const pair of options.rwBindPairs ?? []) {
        args.push('--bind', pair.src, pair.dst);
    }

    if (options.env !== undefined) {
        args.push('--clearenv');

        for (const [key, value] of Object.entries(options.env)) {
            if (value !== undefined) {
                args.push('--setenv', key, value);
            }
        }
    }

    args.push('--chdir', options.cwd, '--', ...command);

    return args;
}

let cachedBwrapWorks: boolean | null = null;

/** Probes once whether `bwrap --ro-bind / /` kernel read-only mounts work on this host. */
export function bwrapReadOnlyWorks(timeoutMs = 5000): boolean {
    if (cachedBwrapWorks !== null) return cachedBwrapWorks;

    const clampedTimeout = Math.max(1, Math.min(5000, timeoutMs));
    const probe = spawnSync('bwrap', [
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--proc', '/proc',
        '--tmpfs', '/tmp',
        '--', 'true',
    ], { encoding: 'utf8', timeout: clampedTimeout });

    if (probe.status === 0) {
        cachedBwrapWorks = true;

        return true;
    }

    const timedOut = (probe.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';

    // Never poison the process-wide capability cache with a short-budget timeout!
    if (!timedOut && clampedTimeout >= 1000) {
        cachedBwrapWorks = false;
    }

    return false;
}

export interface RunShellOptions {
    /** Explicit wall-clock deadline in milliseconds; terminates the process group when exceeded. */
    timeoutMs?: number;
    /** Grace period in milliseconds between SIGTERM and SIGKILL when stopping a process group. */
    killGraceMs?: number;
    /** Maximum characters retained per stream before marking `truncated: true`. */
    maxOutputChars?: number;
    /** Skip systemd-run wrapping when running direct bounded child commands (used by unit tests or direct exec). */
    direct?: boolean;
    /** Optional explicit environment for the spawned command (defaults to inherited process.env). */
    env?: NodeJS.ProcessEnv;
    /** Optional kernel read-only mount confinement via `bwrap --ro-bind` (AU-3). */
    readOnlyMount?: BwrapReadOnlyMountOptions;
}

const outputLimit = 200_000;

function isLiveProcess(pid: number): boolean {
    try {
        process.kill(pid, 0);
    } catch {
        return false;
    }

    // On Linux, kill(pid, 0) succeeds on already-terminated zombie ('Z') processes waiting for init to reap them.
    try {
        const statPath = `/proc/${pid}/stat`;

        if (existsSync(statPath)) {
            const raw = readFileSync(statPath, 'utf8');
            const closeParen = raw.lastIndexOf(')');

            if (closeParen !== -1) {
                const state = raw.slice(closeParen + 2).trimStart()[0];

                if (state === 'Z' || state === 'X' || state === 'x') return false;
            }
        }
    } catch {
        return false;
    }

    return true;
}

function groupAlive(pgid: number): boolean {
    try {
        process.kill(-pgid, 0);
    } catch {
        return false;
    }

    // Check /proc on Linux so already-dead zombies reparented to init do not appear live.
    if (existsSync('/proc')) {
        try {
            let foundLive = false;

            for (const entry of readdirSync('/proc')) {
                if (!/^\d+$/.test(entry)) continue;

                try {
                    const raw = readFileSync(`/proc/${entry}/stat`, 'utf8');
                    const closeParen = raw.lastIndexOf(')');

                    if (closeParen === -1) continue;

                    const fields = raw.slice(closeParen + 2).trimStart().split(/\s+/);
                    const state = fields[0];
                    const procPgid = Number(fields[2]);

                    if (procPgid === pgid && state !== 'Z' && state !== 'X' && state !== 'x') {
                        foundLive = true;
                        break;
                    }
                } catch {
                    // Process exited while scanning.
                }
            }

            return foundLive;
        } catch {
            // Fall back to kill(-pgid, 0) result above.
        }
    }

    return isLiveProcess(pgid);
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
    try {
        process.kill(-pgid, signal);
    } catch {
        // Process group already exited.
    }
}

export type SystemdUnitState = 'inactive' | 'active' | 'unknown';

/**
 * Queries the systemd user manager for the state of a transient scope unit (AU-29).
 * Distinguishes confirmed inactivity (`inactive`/`failed` with exit 0 from `systemctl --user show`)
 * from still-active units AND from failed/unreachable bus observations (`unknown`).
 */
export function systemdUnitState(unit: string | undefined, env?: NodeJS.ProcessEnv): SystemdUnitState {
    if (unit === undefined) return 'inactive';

    const res = spawnSync(
        'systemctl',
        ['--user', 'show', '-p', 'ActiveState', '--value', unit],
        { encoding: 'utf8', timeout: 3000, ...(env === undefined ? {} : { env }) },
    );

    if (res.error !== undefined || res.status !== 0) {
        return 'unknown';
    }

    const state = (res.stdout ?? '').trim();

    if (state === 'inactive' || state === 'failed') {
        return 'inactive';
    }

    if (state === 'active' || state === 'activating' || state === 'deactivating' || state === 'reloading' || state === 'maintenance') {
        return 'active';
    }

    return 'unknown';
}

function stopSystemdUnit(unit: string | undefined, force = false, env?: NodeJS.ProcessEnv): void {
    if (unit === undefined) return;

    const args = force
        ? ['--user', 'kill', '--signal=SIGKILL', unit]
        : ['--user', 'stop', unit];

    spawnSync('systemctl', args, { encoding: 'utf8', timeout: 3000, ...(env === undefined ? {} : { env }) });
}

/** Confirms every owned descendant in the child process group AND systemd scope unit has exited before returning control (AU-29). */
async function confirmGroupStopped(pgid: number | undefined, graceMs: number, unit?: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
    const inspect = (): { pgidAlive: boolean; unitState: SystemdUnitState } => ({
        pgidAlive: pgid !== undefined && pgid > 0 && groupAlive(pgid),
        unitState: systemdUnitState(unit, env),
    });

    const initial = inspect();

    if (!initial.pgidAlive && initial.unitState === 'inactive') return true;
    if (!initial.pgidAlive && initial.unitState === 'unknown') return false;

    if (pgid !== undefined && pgid > 0) signalGroup(pgid, 'SIGTERM');
    stopSystemdUnit(unit, false, env);

    const deadline = Date.now() + Math.max(50, graceMs);

    while (Date.now() < deadline) {
        const cur = inspect();

        if (!cur.pgidAlive && cur.unitState === 'inactive') return true;
        if (!cur.pgidAlive && cur.unitState === 'unknown') return false;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const afterTerm = inspect();

    if (afterTerm.pgidAlive || afterTerm.unitState === 'active') {
        if (pgid !== undefined && pgid > 0) signalGroup(pgid, 'SIGKILL');
        stopSystemdUnit(unit, true, env);

        const killDeadline = Date.now() + 500;

        while (Date.now() < killDeadline) {
            const cur = inspect();

            if (!cur.pgidAlive && cur.unitState === 'inactive') return true;
            if (!cur.pgidAlive && cur.unitState === 'unknown') return false;
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
    }

    const finalState = inspect();

    return !finalState.pgidAlive && finalState.unitState === 'inactive';
}

/**
 * Runs a shell command line in a capped scope (or direct child group when requested), capturing
 * separate bounded stdout/stderr, truncation metadata, exit code, signal, and enforcing a
 * finite wall-clock deadline (defaulting to DEFAULT_SHELL_TIMEOUT_MS) with confirmed cleanup
 * of owned descendant processes and systemd scope units (AU-29).
 */
export function runShell(command: string, cwd: string, caps: Caps, options: RunShellOptions = {}): Promise<ShellOutcome> {
    const invocationId = randomUUID();
    const limit = options.maxOutputChars ?? outputLimit;
    const graceMs = options.killGraceMs ?? 1500;
    const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_SHELL_TIMEOUT_MS;
    const unit = options.direct === true ? undefined : `lad-cmd-${invocationId.slice(0, 12)}.scope`;
    let innerCommand: string[] = ['bash', '-c', command];

    if (options.readOnlyMount !== undefined) {
        if (!bwrapReadOnlyWorks()) {
            const msg = '[lad] kernel read-only mount (bwrap) is unavailable; refusing writable gate execution\n';

            return Promise.resolve({
                exitCode: 126,
                output: msg,
                stdout: '',
                stderr: msg,
                truncated: false,
                signal: null,
                timedOut: false,
                invocationId,
                cleanupConfirmed: true,
            });
        }

        innerCommand = bwrapReadOnlyArgs(innerCommand, options.readOnlyMount);
    }

    const [file, ...args] = options.direct === true ? innerCommand : capped(caps, innerCommand, unit);

    return new Promise((resolve) => {
        const child = spawn(file!, args, {
            cwd,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            ...(options.env === undefined ? {} : { env: options.env }),
        });
        const pgid = child.pid;
        let output = '';
        let stdout = '';
        let stderr = '';
        let truncated = false;
        let timedOut = false;
        let resolved = false;
        let timeoutTimer: NodeJS.Timeout | null = null;
        let killTimer: NodeJS.Timeout | null = null;
        let exitFlushTimer: NodeJS.Timeout | null = null;

        const append = (current: string, text: string): string => {
            const next = current + text;

            if (next.length > limit) {
                truncated = true;

                return next.slice(-limit);
            }

            return next;
        };

        child.stdout.on('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8');

            stdout = append(stdout, text);
            output = append(output, text);
        });
        child.stderr.on('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8');

            stderr = append(stderr, text);
            output = append(output, text);
        });

        const clearTimers = (): void => {
            if (timeoutTimer !== null) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }

            if (killTimer !== null) {
                clearTimeout(killTimer);
                killTimer = null;
            }

            if (exitFlushTimer !== null) {
                clearTimeout(exitFlushTimer);
                exitFlushTimer = null;
            }
        };

        timeoutTimer = setTimeout(() => {
            timedOut = true;

            if (pgid !== undefined) signalGroup(pgid, 'SIGTERM');
            else child.kill('SIGTERM');
            stopSystemdUnit(unit, false, options.env);

            killTimer = setTimeout(() => {
                if (pgid !== undefined) signalGroup(pgid, 'SIGKILL');
                else child.kill('SIGKILL');
                stopSystemdUnit(unit, true, options.env);
            }, graceMs);
        }, timeoutMs);

        const waitStreamDrain = (stream: NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean; destroy: () => void }, maxWaitMs: number): Promise<void> => {
            if (stream.readableEnded === true || stream.destroyed === true) {
                return Promise.resolve();
            }

            return new Promise((done) => {
                let settled = false;
                const finishWait = (): void => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    stream.removeListener('end', finishWait);
                    stream.removeListener('close', finishWait);
                    stream.removeListener('error', finishWait);
                    done();
                };
                const timer = setTimeout(finishWait, maxWaitMs);

                stream.once('end', finishWait);
                stream.once('close', finishWait);
                stream.once('error', finishWait);
            });
        };

        const finish = async (rawCode: number | null, signal: NodeJS.Signals | null, extraErr?: string): Promise<void> => {
            if (resolved) return;

            resolved = true;
            clearTimers();
            // Ensure no background descendant or systemd scope unit outlives this invocation (AU-29).
            const cleanupConfirmed = await confirmGroupStopped(pgid, graceMs, unit, options.env);

            // Once every writer in the process group/scope has exited, allow Node to drain all
            // bytes already buffered in the kernel stdout/stderr pipes before destroying streams.
            await Promise.all([
                waitStreamDrain(child.stdout, cleanupConfirmed ? 250 : 50),
                waitStreamDrain(child.stderr, cleanupConfirmed ? 250 : 50),
            ]);
            if (!child.stdout.destroyed) child.stdout.destroy();
            if (!child.stderr.destroyed) child.stderr.destroy();

            const exitCode = timedOut ? 124 : (rawCode ?? (signal === null ? 1 : 128));

            if (extraErr !== undefined) {
                stderr = append(stderr, extraErr);
                output = append(output, extraErr);
            }

            if (!cleanupConfirmed) {
                const msg = `\n[lad] unconfirmed descendant process cleanup for invocation ${invocationId}\n`;

                stderr = append(stderr, msg);
                output = append(output, msg);
            }

            resolve({
                exitCode,
                output,
                stdout,
                stderr,
                truncated,
                signal,
                timedOut,
                invocationId,
                cleanupConfirmed,
                ...(unit === undefined ? {} : { unit }),
            });
        };

        child.on('error', (error) => {
            void finish(127, null, `${error.message}\n`);
        });
        child.on('exit', (code, signal) => {
            if (resolved || exitFlushTimer !== null) return;

            // Allow stdout/stderr pipes to flush normally; if a detached descendant (such as Pest's
            // `playwright run-server`) keeps inherited stdio FDs open after the command exits, trigger
            // `finish()` so `confirmGroupStopped` reaps the scope instead of deadlocking until timeout.
            // Re-evaluate `timedOut` inside `finish()` so a timeout firing before the timer still yields 124.
            exitFlushTimer = setTimeout(() => {
                exitFlushTimer = null;
                void finish(code, signal ?? null);
            }, 250);
        });
        child.on('close', (code, signal) => {
            void finish(code, signal ?? null);
        });
    });
}

/** The last lines of a command's output, for a failure message. */
export function tail(output: string, lines = 60): string {
    return output.trimEnd().split('\n').slice(-lines).join('\n');
}

/**
 * The full path of a program, found the way a shell finds it on PATH, or null. A name that has a slash is
 * checked as it is. lad run stores what this finds, so a later process with a shorter PATH, such as a
 * systemd service, still starts the same program.
 */
export function findProgram(name: string, path: string = process.env['PATH'] ?? ''): string | null {
    const candidates = name.includes('/') ? [name] : path.split(delimiter).filter((directory) => directory !== '').map((directory) => join(directory, name));

    return candidates.find((candidate) => {
        try {
            accessSync(candidate, constants.X_OK);

            return statSync(candidate).isFile();
        } catch {
            return false;
        }
    }) ?? null;
}

/**
 * A program's full path: the stored one while it is still there, or else the one found on PATH.
 * null when neither exists.
 */
export function programPath(name: string, stored: Record<string, string>, path?: string): string | null {
    const known = stored[name];

    return (known !== undefined ? findProgram(known) : null) ?? findProgram(name, path);
}

export function systemdScopesWork(): boolean {
    return spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--', 'true']).status === 0;
}
