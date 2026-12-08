import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstLine, numberOrNull, streamRuntime } from './driver.ts';
import type { Driver, TurnOutcome, TurnRequest } from './driver.ts';

/** Host Codex files seeded into an isolated writable CODEX_HOME for kernel read-only bwrap turns. */
const READ_ONLY_CODEX_SEED_FILES: readonly string[] = [
    'auth.json',
    '.credentials.json',
    'config.toml',
    'hooks.json',
    'models_cache.json',
    'installation_id',
    'version.json',
];

const CODEX_SECRET_FILES = new Set(['auth.json', '.credentials.json']);

/**
 * Prepares a private writable `CODEX_HOME` for a read-only `bwrap --ro-bind / /` turn by copying
 * auth/config files from the host Codex home while keeping host `~/.codex` strictly read-only and
 * preserving any existing session state across multi-turn blind audits or resumes.
 */
export function prepareReadOnlyCodexHome(
    targetDir: string,
    hostCodexHome = process.env['CODEX_HOME'] !== undefined && process.env['CODEX_HOME'].trim() !== ''
        ? process.env['CODEX_HOME']
        : join(homedir(), '.codex'),
): string {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });

    if (!existsSync(hostCodexHome)) {
        return targetDir;
    }

    for (const name of READ_ONLY_CODEX_SEED_FILES) {
        const src = join(hostCodexHome, name);
        const dst = join(targetDir, name);

        if (!existsSync(src)) continue;

        try {
            const stat = lstatSync(src);

            if (!stat.isFile() || stat.isSymbolicLink()) continue;
            copyFileSync(src, dst);
            if (CODEX_SECRET_FILES.has(name)) {
                chmodSync(dst, 0o600);
            }
        } catch {
            // Skip unreadable optional seed files; Codex surfaces a clear auth error if auth.json is missing.
        }
    }

    return targetDir;
}

/** Prefers the first non-warning stderr line so fatal errors aren't hidden behind Codex PATH-alias warnings. */
export function codexDiagnosticLine(stderr: string, limit = 400): string {
    const lines = stderr.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    const fatal = lines.find((line) => !/^warning:/i.test(line));

    if (fatal !== undefined) {
        return fatal.length > limit ? `${fatal.slice(0, limit - 1)}…` : fatal;
    }

    return firstLine(stderr, limit);
}

function schemaAllowsNull(schema: Record<string, unknown>, defs: Record<string, unknown>): boolean {
    if (typeof schema['$ref'] === 'string' && schema['$ref'].startsWith('#/$defs/')) {
        const target = defs[schema['$ref'].slice('#/$defs/'.length)];

        if (target !== null && typeof target === 'object') {
            return schemaAllowsNull(target as Record<string, unknown>, defs);
        }
    }

    const type = schema['type'];

    if (type === 'null' || (Array.isArray(type) && type.includes('null'))) return true;
    if (Array.isArray(schema['enum']) && schema['enum'].includes(null)) return true;
    for (const key of ['anyOf', 'oneOf'] as const) {
        const branches = schema[key];

        if (Array.isArray(branches) && branches.some((b) => b !== null && typeof b === 'object' && schemaAllowsNull(b as Record<string, unknown>, defs))) {
            return true;
        }
    }

    return false;
}

function makeNullableForCodex(schema: Record<string, unknown>, defs: Record<string, unknown>): Record<string, unknown> {
    if (schemaAllowsNull(schema, defs)) return schema;
    if (typeof schema['$ref'] === 'string') {
        return { anyOf: [schema, { type: 'null' }] };
    }
    if (Array.isArray(schema['anyOf'])) {
        return { ...schema, anyOf: [...schema['anyOf'], { type: 'null' }] };
    }
    if (Array.isArray(schema['enum'])) {
        const allStrings = schema['enum'].every((v) => typeof v === 'string');

        return allStrings
            ? { ...schema, type: ['string', 'null'], enum: [...schema['enum'], null] }
            : { anyOf: [schema, { type: 'null' }] };
    }
    if (typeof schema['type'] === 'string') {
        return { ...schema, type: [schema['type'], 'null'] };
    }
    if (Array.isArray(schema['type'])) {
        return { ...schema, type: [...schema['type'], 'null'] };
    }

    return { anyOf: [schema, { type: 'null' }] };
}

/**
 * Converts a canonical LAD Stack JSON Schema into OpenAI's strict Structured Outputs subset
 * required by `codex exec --output-schema`: every object sets `additionalProperties: false` and
 * lists every property key in `required` (widening optional keys to nullable), converts `oneOf`
 * to `anyOf`, rewrites tuple `prefixItems` to `items`, and strips unsupported keywords.
 */
export function codexStrictSchema(schema: Record<string, unknown>): Record<string, unknown> {
    const rootDefs = (schema['$defs'] !== null && typeof schema['$defs'] === 'object' ? schema['$defs'] : {}) as Record<string, unknown>;

    const transform = (node: unknown): unknown => {
        if (Array.isArray(node)) return node.map(transform);
        if (node === null || typeof node !== 'object') return node;

        const src = node as Record<string, unknown>;
        const out: Record<string, unknown> = {};

        for (const [key, value] of Object.entries(src)) {
            if (key === '$schema' || key === '$id' || key === 'uniqueItems') continue;
            if (key === 'oneOf' && Array.isArray(value)) {
                out['anyOf'] = value.map(transform);
                continue;
            }
            if (key === 'prefixItems' && Array.isArray(value)) {
                const branches = value.map(transform);

                out['items'] = branches.length === 1 ? branches[0] : { anyOf: branches };
                continue;
            }
            if (key === 'items' && value === false && Array.isArray(src['prefixItems'])) {
                continue;
            }
            if (key === '$defs' && value !== null && typeof value === 'object') {
                out['$defs'] = Object.fromEntries(
                    Object.entries(value as Record<string, unknown>).map(([defName, defVal]) => [defName, transform(defVal)]),
                );
                continue;
            }
            if (key === 'properties' && value !== null && typeof value === 'object') {
                const origReq = new Set(Array.isArray(src['required']) ? (src['required'] as string[]) : []);
                const nextProps: Record<string, unknown> = {};

                for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
                    const transformed = transform(propVal);

                    nextProps[propKey] = !origReq.has(propKey) && transformed !== null && typeof transformed === 'object'
                        ? makeNullableForCodex(transformed as Record<string, unknown>, rootDefs)
                        : transformed;
                }

                out['properties'] = nextProps;
                out['required'] = Object.keys(nextProps);
                out['additionalProperties'] = false;
                continue;
            }
            if (key === 'required' && src['properties'] !== undefined) {
                // Rebuilt deterministically from `properties` above so every property is required.
                continue;
            }

            out[key] = transform(value);
        }

        return out;
    };

    return transform(schema) as Record<string, unknown>;
}

/**
 * Strips `null` values that Codex emitted for properties that were originally optional and
 * non-nullable in `originalSchema`, restoring strict canonical AJV compatibility.
 */
export function normalizeCodexOutput(value: unknown, originalSchema: Record<string, unknown>): unknown {
    const rootDefs = (originalSchema['$defs'] !== null && typeof originalSchema['$defs'] === 'object'
        ? originalSchema['$defs']
        : {}) as Record<string, unknown>;

    const resolveRef = (schema: Record<string, unknown>): Record<string, unknown> => {
        if (typeof schema['$ref'] === 'string' && schema['$ref'].startsWith('#/$defs/')) {
            const target = rootDefs[schema['$ref'].slice('#/$defs/'.length)];

            if (target !== null && typeof target === 'object') {
                return resolveRef(target as Record<string, unknown>);
            }
        }

        return schema;
    };

    const normalize = (val: unknown, rawSchema: unknown): unknown => {
        if (val === null || rawSchema === null || typeof rawSchema !== 'object') return val;

        const schema = resolveRef(rawSchema as Record<string, unknown>);

        for (const unionKey of ['anyOf', 'oneOf'] as const) {
            const branches = schema[unionKey];

            if (Array.isArray(branches) && val !== null && typeof val === 'object' && !Array.isArray(val)) {
                const record = val as Record<string, unknown>;
                const matching = branches
                    .filter((b): b is Record<string, unknown> => b !== null && typeof b === 'object')
                    .map(resolveRef)
                    .find((branch) => {
                        const props = branch['properties'] as Record<string, Record<string, unknown>> | undefined;

                        if (props === undefined) return false;
                        const statusProp = props['status'];

                        if (statusProp !== undefined && Array.isArray(statusProp['enum']) && typeof record['status'] === 'string') {
                            return statusProp['enum'].includes(record['status']);
                        }
                        const req = Array.isArray(branch['required']) ? (branch['required'] as string[]) : [];

                        return req.every((k) => k in record);
                    });

                if (matching !== undefined) {
                    return normalize(val, matching);
                }
            }
        }

        if (Array.isArray(val)) {
            if (schema['items'] !== undefined && schema['items'] !== false) {
                return val.map((item) => normalize(item, schema['items']));
            }

            return val;
        }

        if (typeof val === 'object' && schema['properties'] !== null && typeof schema['properties'] === 'object') {
            const props = schema['properties'] as Record<string, Record<string, unknown>>;
            const origReq = new Set(Array.isArray(schema['required']) ? (schema['required'] as string[]) : []);
            const next: Record<string, unknown> = {};

            for (const [key, propVal] of Object.entries(val as Record<string, unknown>)) {
                const propSchema = props[key];

                if (propSchema !== undefined && !origReq.has(key) && propVal === null && !schemaAllowsNull(propSchema, rootDefs)) {
                    continue;
                }

                next[key] = propSchema !== undefined ? normalize(propVal, propSchema) : propVal;
            }

            return next;
        }

        return val;
    };

    return normalize(value, originalSchema);
}

/**
 * The repository's git directory, and its common directory when that differs, as in a worktree. A directory that
 * isn't a repository gives cwd/.git.
 */
export function gitDirectories(cwd: string): string[] {
    const ask = (flag: string): string | null => {
        const result = spawnSync('git', ['rev-parse', '--path-format=absolute', flag], { cwd, encoding: 'utf8' });

        return result.status === 0 ? result.stdout.trim() : null;
    };
    const own = ask('--git-dir') ?? join(cwd, '.git');
    const common = ask('--git-common-dir');

    return common === null || common === own ? [own] : [own, common];
}

/** Codex reports each command wrapped in a login shell; the feed shows the command itself. */
export function unwrapShell(command: string): string {
    const match = /^(?:\/bin\/)?(?:ba|z)?sh -lc (['"])([\s\S]*)\1$/.exec(command.trim());

    return match === null ? command : (match[2] ?? command);
}

/** Codex returns the structured result as its last agent message. */
export function parseFinalMessage(text: string | null): unknown {
    if (text === null) {
        return null;
    }

    try {
        return JSON.parse(text.trim().replace(/^```(?:json)?\n?|\n?```$/g, '')) as unknown;
    } catch {
        return null;
    }
}

/**
 * Codex exec with JSON events, the workspace-write sandbox, and approvals off.
 * Network access is on so agents can install packages; DCG's hook in
 * ~/.codex/hooks.json guards commands. The sandbox can write the repository,
 * its git directory, and ladstack.json's writableRoots; without ~/.lando there,
 * every lando command fails. workspace-write keeps .git read-only unless it is
 * a writable root; with it, the agent commits each fix itself, as Claude Code
 * and agy agents do, and DCG still refuses a destructive git command.
 */
export function codexCommand(request: TurnRequest, schemaPath: string): string[] {
    const { profile } = request;
    const isReadOnly = request.allowed === 'read-only' || request.readOnly === true;
    // On read-only turns, `streamRuntime` ALWAYS wraps Codex in an outer Linux kernel `bwrap --ro-bind / /`
    // mount namespace (fail-closed if bwrap is unavailable) where the entire filesystem, repo snapshot, `.git`,
    // canonical checkout, and host `~/.codex` are kernel-enforced MS_RDONLY and ONLY the private note-box,
    // scratch dir, isolated CODEX_HOME, and scratch runtime overlays are writable. Codex's inner `--sandbox
    // read-only` blocks `$LAD_NOTES` writes with EROFS, and Codex's inner `--sandbox workspace-write` runs a
    // nested bwrap that fails trying to create `.aws`/protected stubs inside the MS_RDONLY snapshot. Passing
    // `--sandbox danger-full-access` disables only Codex's redundant nested bwrap while keeping LAD Stack's
    // outer kernel `bwrap --ro-bind / /` confinement active.
    const writable = isReadOnly ? [] : [...gitDirectories(request.cwd), ...request.writableDirectories];

    return [
        request.program ?? 'codex', 'exec', '--json',
        '--output-schema', schemaPath,
        '--model', profile.model ?? '',
        '--sandbox', isReadOnly ? 'danger-full-access' : 'workspace-write',
        '--cd', request.cwd,
        '--config', 'approval_policy="never"',
        ...(isReadOnly
            ? []
            : [
                '--config', 'sandbox_workspace_write.network_access=true',
                '--config', `sandbox_workspace_write.writable_roots=${JSON.stringify(writable)}`,
            ]),
        '--config', `model_reasoning_effort="${request.effort}"`,
        // Defaults for the agents this one starts. Without them, a subagent takes this agent's model and effort.
        ...(request.subagentModel === null ? [] : ['--config', `agents.default_subagent_model="${request.subagentModel}"`]),
        ...(request.subagentEffort === null ? [] : ['--config', `agents.default_subagent_reasoning_effort="${request.subagentEffort}"`]),
        ...(request.sessionId === null ? [] : ['resume', request.sessionId]),
        '-',
    ];
}

export const codexDriver: Driver = {
    canEnforceReadOnly: true,
    async turn(request: TurnRequest): Promise<TurnOutcome> {
        const isReadOnly = request.allowed === 'read-only' || request.readOnly === true;
        const schemaParent = isReadOnly
            ? (request.scratchDirectory ?? request.runtimeStateDirectory ?? tmpdir())
            : tmpdir();
        const schemaDirectory = mkdtempSync(join(schemaParent, 'ladstack-schema-'));
        const schemaPath = join(schemaDirectory, 'result.schema.json');
        const readOnlyCodexHome = isReadOnly
            ? prepareReadOnlyCodexHome(join(request.runtimeStateDirectory ?? request.scratchDirectory ?? schemaDirectory, 'codex-home'))
            : null;
        let sessionId = request.sessionId;
        let lastMessage: string | null = null;
        let error: string | null = null;
        let finished = false;

        writeFileSync(schemaPath, JSON.stringify(codexStrictSchema(request.schema)));

        try {
            const exit = await streamRuntime(codexCommand(request, schemaPath), request, (event) => {
                const item = (event['item'] ?? {}) as Record<string, unknown>;

                if (event['type'] === 'thread.started' && typeof event['thread_id'] === 'string') {
                    sessionId = event['thread_id'];
                    request.feed({ kind: 'session', sessionId });
                } else if (event['type'] === 'item.completed' && item['type'] === 'command_execution') {
                    const exitCode = typeof item['exit_code'] === 'number' ? item['exit_code'] : null;
                    request.feed({ kind: 'command', command: unwrapShell(String(item['command'] ?? '')), exitCode });
                } else if (event['type'] === 'item.completed' && item['type'] === 'file_change') {
                    for (const change of (item['changes'] ?? []) as { path?: string; kind?: string }[]) {
                        request.feed({ kind: 'file', path: change.path ?? '', change: change.kind ?? 'change' });
                    }
                } else if (event['type'] === 'item.completed' && item['type'] === 'agent_message' && typeof item['text'] === 'string') {
                    lastMessage = item['text'];
                    request.feed({ kind: 'message', text: firstLine(item['text']) });
                } else if (event['type'] === 'item.completed' && item['type'] === 'mcp_tool_call') {
                    request.feed({ kind: 'tool', name: `${String(item['server'])}.${String(item['tool'])}`, detail: '' });
                } else if (event['type'] === 'turn.completed') {
                    finished = true;
                    const usage = (event['usage'] ?? {}) as Record<string, unknown>;
                    const inputTokens = numberOrNull(usage['input_tokens']);
                    const outputTokens = numberOrNull(usage['output_tokens']);

                    // Codex counts the cached tokens inside input_tokens, as the other drivers' inputTokens do.
                    request.feed({ kind: 'usage', detail: `${inputTokens ?? '?'} input and ${outputTokens ?? '?'} output tokens`, costUsd: null, inputTokens, cachedInputTokens: numberOrNull(usage['cached_input_tokens']), outputTokens, durationMs: null });
                } else if (event['type'] === 'turn.failed') {
                    error = `Codex turn failed: ${firstLine(String((event['error'] as { message?: string } | undefined)?.message ?? ''), 400)}`;
                } else if (event['type'] === 'error') {
                    error = `Codex error: ${firstLine(String(event['message'] ?? ''), 400)}`;
                }
                // codex exec handles SIGINT: it interrupts the turn and exits, and exec resume continues the session.
            }, {
                stopSignal: 'SIGINT',
                environment: {
                    ...(request.environment ?? {}),
                    ...(readOnlyCodexHome === null ? {} : { CODEX_HOME: readOnlyCodexHome }),
                },
                ...(isReadOnly ? { roBinds: [schemaDirectory] } : {}),
                ...(readOnlyCodexHome === null ? {} : { rwBinds: [readOnlyCodexHome] }),
            });

            if (!finished && error === null) {
                error = `Codex exited ${exit.exitCode} without finishing its turn: ${codexDiagnosticLine(exit.stderr, 400)}`;
            }
        } finally {
            rmSync(schemaDirectory, { recursive: true, force: true });
        }

        return { sessionId, output: normalizeCodexOutput(parseFinalMessage(lastMessage), request.schema), error };
    },
};
