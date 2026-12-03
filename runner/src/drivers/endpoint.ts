import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { freemem } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import * as tls from 'node:tls';
import type { AttemptKey, Digest } from '../kernel.ts';
import { sha256Hex } from '../kernel.ts';
import { atomicWriteFile } from '../ownership.ts';
import type { EndpointBinding, OpenWeightsConfig, Profile, QualificationRecord } from '../profiles.ts';
import { compileSchema, describeSchemaErrors } from '../schemas.ts';
import {
    admitWorkstationMemory,
    buildByteStablePrefix,
    CancellationController,
    compactContextAtThreshold,
    GpuSlotLease,
} from '../scheduler.ts';
import type {
    CancellationAdapter,
    PrefixKeyInputs,
    StablePromptParts,
    WorkstationMemorySnapshot,
} from '../scheduler.ts';
import type { Driver, TurnOutcome, TurnRequest } from './driver.ts';

export const MAX_ENDPOINT_RESPONSE_BYTES = 128 * 1024;
export const MAX_TOOL_READ_BYTES = 32 * 1024;
export const MAX_TOOL_SEARCH_LITERAL_BYTES = 128;
export const MAX_TOOL_SEARCH_HITS = 16;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const APPROVED_FINISH_REASONS = new Set(['stop', 'tool_calls']);
const MAX_SYNTAX_CORRECTIONS = 1;

// ============================================================================
// Strict UTF-8 + Duplicate-Key-Rejecting JSON Parser (PL-2 R-1)
// ============================================================================

/**
 * Checks whether a syntactically valid JSON string contains ANY duplicate object keys
 * at any nesting depth (decoding JSON string escapes so `"\u0061"` vs `"a"` is caught!).
 */
export function hasDuplicateJsonKeys(source: string): boolean {
    let i = 0;
    const len = source.length;

    const skipWs = (): void => {
        while (i < len) {
            const c = source.charCodeAt(i);

            if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
                i += 1;
            } else {
                break;
            }
        }
    };

    const readString = (): string => {
        const start = i;

        i += 1; // opening quote
        while (i < len) {
            const ch = source[i]!;

            if (ch === '\\') {
                i += 2;
            } else if (ch === '"') {
                i += 1;

                return JSON.parse(source.slice(start, i)) as string;
            } else {
                i += 1;
            }
        }

        throw new Error('unterminated JSON string');
    };

    const scanValue = (): boolean => {
        skipWs();
        if (i >= len) throw new Error('unexpected end of JSON');
        const ch = source[i]!;

        if (ch === '{') {
            i += 1;
            skipWs();
            const keys = new Set<string>();

            if (source[i] === '}') {
                i += 1;

                return false;
            }

            while (i < len) {
                skipWs();
                if (source[i] !== '"') throw new Error('expected JSON object key');
                const key = readString();

                if (keys.has(key)) return true;
                keys.add(key);
                skipWs();
                if (source[i] !== ':') throw new Error('expected colon after JSON key');
                i += 1;
                if (scanValue()) return true;
                skipWs();
                if (source[i] === ',') {
                    i += 1;
                } else if (source[i] === '}') {
                    i += 1;

                    return false;
                } else {
                    throw new Error('expected comma or closing brace in JSON object');
                }
            }

            throw new Error('unterminated JSON object');
        }

        if (ch === '[') {
            i += 1;
            skipWs();
            if (source[i] === ']') {
                i += 1;

                return false;
            }

            while (i < len) {
                if (scanValue()) return true;
                skipWs();
                if (source[i] === ',') {
                    i += 1;
                } else if (source[i] === ']') {
                    i += 1;

                    return false;
                } else {
                    throw new Error('expected comma or closing bracket in JSON array');
                }
            }

            throw new Error('unterminated JSON array');
        }

        if (ch === '"') {
            readString();

            return false;
        }

        while (i < len) {
            const c = source[i]!;

            if (c === ',' || c === '}' || c === ']' || c === ' ' || c === '\t' || c === '\n' || c === '\r') {
                break;
            }
            i += 1;
        }

        return false;
    };

    return scanValue();
}

export function parseStrictJsonBytes(
    bytes: Uint8Array,
    maxBytes = MAX_ENDPOINT_RESPONSE_BYTES,
): { ok: true; value: unknown; text: string } | { ok: false; reason: string } {
    if (bytes.byteLength > maxBytes) {
        return { ok: false, reason: `response exceeded ${maxBytes}-byte cap (${bytes.byteLength} bytes)` };
    }

    let text: string;

    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return { ok: false, reason: 'response contains invalid UTF-8 bytes' };
    }

    let value: unknown;

    try {
        value = JSON.parse(text);
    } catch (error) {
        return { ok: false, reason: `malformed JSON frame: ${(error as Error).message}` };
    }

    try {
        if (hasDuplicateJsonKeys(text)) {
            return { ok: false, reason: 'JSON frame contains duplicate object keys' };
        }
    } catch (error) {
        return { ok: false, reason: `JSON duplicate-key check failed: ${(error as Error).message}` };
    }

    return { ok: true, value, text };
}

// ============================================================================
// DCG Mediation (`dcg test --robot --dialect posix --stdin`, shell: false)
// ============================================================================

export function renderPosixArgv(argv: readonly string[]): { ok: true; command: string } | { ok: false; reason: string } {
    if (argv.length === 0 || argv[0]!.trim() === '') {
        return { ok: false, reason: 'executable argv must be non-empty' };
    }

    const quoted: string[] = [];

    for (const arg of argv) {
        if (arg.includes('\0') || arg.includes('\n') || arg.includes('\r')) {
            return { ok: false, reason: 'argv contains NUL or newline characters that cannot be losslessly mediated' };
        }

        if (/^[A-Za-z0-9._/:=@+-]+$/.test(arg)) {
            quoted.push(arg);
        } else {
            quoted.push(`'${arg.replace(/'/g, "'\\''")}'`);
        }
    }

    return { ok: true, command: quoted.join(' ') };
}

export interface DcgMediationResult {
    allowed: boolean;
    command: string | null;
    reason: string;
    ruleId?: string;
}

/**
 * Mediates an executable argv through the pinned `dcg` binary BEFORE dispatch (`shell: false`).
 * Denial, timeout, malformed robot JSON, unmediatable argv, or missing guard ALL fail closed (PL-2 R-1).
 */
export function evaluateDcgMediation(
    argv: readonly string[],
    options: { dcgPath?: string; timeoutMs?: number } = {},
): DcgMediationResult {
    const rendered = renderPosixArgv(argv);

    if (!rendered.ok) {
        return { allowed: false, command: null, reason: rendered.reason };
    }

    const dcgPath = options.dcgPath ?? 'dcg';
    const timeoutMs = options.timeoutMs ?? 5000;
    const res = spawnSync(dcgPath, ['test', '--robot', '--dialect', 'posix', '--stdin'], {
        input: `${rendered.command}\n`,
        encoding: 'utf8',
        shell: false,
        timeout: timeoutMs,
    });

    if (res.error !== undefined) {
        return {
            allowed: false,
            command: rendered.command,
            reason: `DCG guard unavailable or timed out: ${res.error.message}`,
        };
    }

    let parsed: Record<string, unknown>;

    try {
        const raw = JSON.parse((res.stdout || '').trim()) as unknown;

        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            return { allowed: false, command: rendered.command, reason: 'DCG returned non-object robot output' };
        }
        parsed = raw as Record<string, unknown>;
    } catch {
        return { allowed: false, command: rendered.command, reason: 'DCG returned malformed JSON output' };
    }

    if (parsed['schema_version'] !== 1 || parsed['robot_mode'] !== true) {
        return { allowed: false, command: rendered.command, reason: 'DCG output missing recognized robot schema_version=1' };
    }

    if (res.status === 0 && parsed['decision'] === 'allow') {
        return { allowed: true, command: rendered.command, reason: 'allowed by DCG' };
    }

    const ruleId = typeof parsed['rule_id'] === 'string' ? parsed['rule_id'] : undefined;
    const reason = typeof parsed['reason'] === 'string'
        ? parsed['reason']
        : `DCG denied command (decision=${String(parsed['decision'] ?? 'unknown')}, exit=${String(res.status)})`;

    return { allowed: false, command: rendered.command, reason, ...(ruleId === undefined ? {} : { ruleId }) };
}

// ============================================================================
// Broker-Only Egress Validation, Direct HTTP Client, & Atomic Budget Ledger
// ============================================================================

/**
 * Validates canonical origin pinning: `binding.origin` MUST be an exact canonical origin
 * (`scheme://host[:port]` with NO path, query, hash, or trailing slash), listed in
 * `allowedOrigins`, HTTPS for non-loopback, and strictly loopback-only in `offline` mode (PL-2 R-1).
 */
export function validateEndpointEgress(
    binding: EndpointBinding,
    openWeights: OpenWeightsConfig,
): { ok: true; url: URL; isLoopback: boolean } | { ok: false; reason: string } {
    if (!openWeights.allowedOrigins.includes(binding.origin)) {
        return { ok: false, reason: `egress denied: origin "${binding.origin}" is not in allowedOrigins` };
    }

    let originUrl: URL;

    try {
        originUrl = new URL(binding.origin);
    } catch {
        return { ok: false, reason: `egress denied: malformed origin "${binding.origin}"` };
    }

    // Reject origins containing paths, queries, fragments, or trailing slashes (must be canonical origin!).
    if (
        originUrl.origin !== binding.origin
        || originUrl.pathname !== '/'
        || originUrl.search !== ''
        || originUrl.hash !== ''
    ) {
        return {
            ok: false,
            reason: `egress denied: binding origin "${binding.origin}" must be a canonical origin without path, query, or fragment`,
        };
    }

    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
        return { ok: false, reason: `egress denied: unsupported scheme "${originUrl.protocol}"` };
    }

    if (originUrl.username !== '' || originUrl.password !== '') {
        return { ok: false, reason: 'egress denied: embedded URL credentials are forbidden' };
    }

    const isLoopback = LOOPBACK_HOSTS.has(originUrl.hostname.toLowerCase());

    if (openWeights.mode === 'offline' && !isLoopback) {
        return { ok: false, reason: `egress denied in offline mode: remote host "${originUrl.hostname}" is forbidden` };
    }

    if (!isLoopback && originUrl.protocol !== 'https:') {
        return { ok: false, reason: `egress denied: non-loopback origin "${binding.origin}" must use https:` };
    }

    const url = new URL('/v1/chat/completions', originUrl.origin);

    if (url.origin !== originUrl.origin) {
        return { ok: false, reason: 'egress denied: route escaped pinned origin' };
    }

    return { ok: true, url, isLoopback };
}

/**
 * Broker-owned direct HTTP/HTTPS transport bypassing ambient `HTTP_PROXY`/`HTTPS_PROXY` env,
 * refusing redirects, enforcing hard decompressed byte cap during streaming, and supporting
 * TLS certificate fingerprint pinning (PL-2 R-1).
 */
export function postDirectBroker(
    url: URL,
    options: {
        headers: Record<string, string>;
        body: string;
        signal: AbortSignal;
        maxResponseBytes: number;
        pinnedCertSha256?: string;
    },
): Promise<{ status: number; bytes: Buffer }> {
    return new Promise((resolvePromise, rejectPromise) => {
        const isHttps = url.protocol === 'https:';
        const mod = isHttps ? https : http;
        const bodyBuf = Buffer.from(options.body, 'utf8');
        const req = mod.request(
            {
                protocol: url.protocol,
                hostname: url.hostname,
                port: url.port !== '' ? Number(url.port) : (isHttps ? 443 : 80),
                path: url.pathname + url.search,
                method: 'POST',
                headers: {
                    ...options.headers,
                    'content-length': String(bodyBuf.byteLength),
                },
                agent: false, // Direct connection: never reuse ambient proxy agents.
                ...(isHttps
                    ? {
                        rejectUnauthorized: true,
                        checkServerIdentity: (hostname: string, cert: tls.PeerCertificate): Error | undefined => {
                            const baseErr = tls.checkServerIdentity(hostname, cert);

                            if (baseErr !== undefined) return baseErr;

                            if (options.pinnedCertSha256 !== undefined) {
                                const actual = (cert.fingerprint256 ?? '').replace(/:/g, '').toLowerCase();

                                if (actual === '' || actual !== options.pinnedCertSha256.toLowerCase()) {
                                    return new Error('TLS certificate pin mismatch');
                                }
                            }

                            return undefined;
                        },
                    }
                    : {}),
                signal: options.signal,
            },
            (res) => {
                if (isHttps && options.pinnedCertSha256 !== undefined) {
                    const sock = res.socket as { getPeerCertificate?: () => { fingerprint256?: string } };
                    const peer = sock.getPeerCertificate?.();
                    const actual = (peer?.fingerprint256 ?? '').replace(/:/g, '').toLowerCase();

                    if (actual === '' || actual !== options.pinnedCertSha256.toLowerCase()) {
                        res.destroy();
                        rejectPromise(new Error('TLS certificate pin mismatch'));

                        return;
                    }
                }

                const chunks: Buffer[] = [];
                let total = 0;

                res.on('data', (chunk: Buffer) => {
                    total += chunk.byteLength;
                    if (total > options.maxResponseBytes) {
                        res.destroy();
                        rejectPromise(new Error(`response body exceeded ${options.maxResponseBytes}-byte cap`));

                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('end', () => {
                    resolvePromise({ status: res.statusCode ?? 0, bytes: Buffer.concat(chunks) });
                });
                res.on('error', (err) => rejectPromise(err));
            },
        );

        req.on('error', (err) => rejectPromise(err));
        req.end(bodyBuf);
    });
}

export interface BudgetReservation {
    reservationId: string;
    bindingName: string;
    reservedMicroUsd: number;
    settled: boolean;
}

/**
 * Atomic spend, call-count, elapsed-time, and per-binding RPM ledger shared across
 * candidates (PL-2 R-1). Reserves worst-case call spend BEFORE dispatch; unknown settlement,
 * redirect, or settlement exceeding the reserved bound retains the reservation!
 */
export class EndpointBudgetLedger {
    private readonly config: OpenWeightsConfig;
    private startedAtMs: number;
    private callsUsed = 0;
    private settledMicroUsd = 0;
    private readonly openReservations = new Map<string, BudgetReservation>();
    private readonly rpmTimestamps = new Map<string, number[]>();
    private readonly seenIds = new Set<string>();
    private readonly statePath: string | null;
    private corruptStateError: string | null = null;

    constructor(config: OpenWeightsConfig, nowMs = Date.now(), options: { statePath?: string } = {}) {
        this.config = config;
        this.startedAtMs = nowMs;
        this.statePath = options.statePath ?? null;

        if (this.statePath !== null && existsSync(this.statePath)) {
            this.loadFromDisk();
        }
    }

    private loadFromDisk(): void {
        if (this.statePath === null || !existsSync(this.statePath)) return;

        try {
            const raw = JSON.parse(readFileSync(this.statePath, 'utf8')) as {
                startedAtMs?: unknown;
                callsUsed?: unknown;
                settledMicroUsd?: unknown;
                openReservations?: unknown;
                rpmTimestamps?: unknown;
                seenRequestIds?: unknown;
            };

            if (
                raw === null
                || typeof raw !== 'object'
                || typeof raw.startedAtMs !== 'number'
                || !Number.isFinite(raw.startedAtMs)
                || typeof raw.callsUsed !== 'number'
                || !Number.isInteger(raw.callsUsed)
                || raw.callsUsed < 0
                || typeof raw.settledMicroUsd !== 'number'
                || !Number.isFinite(raw.settledMicroUsd)
                || raw.settledMicroUsd < 0
                || !Array.isArray(raw.openReservations)
            ) {
                this.corruptStateError = `corrupt persisted endpoint budget state at ${this.statePath}`;

                return;
            }

            this.startedAtMs = raw.startedAtMs;
            this.callsUsed = raw.callsUsed;
            this.settledMicroUsd = raw.settledMicroUsd;
            this.openReservations.clear();

            for (const entry of raw.openReservations) {
                const rec = entry as Partial<BudgetReservation>;

                if (
                    typeof rec.reservationId !== 'string'
                    || typeof rec.bindingName !== 'string'
                    || typeof rec.reservedMicroUsd !== 'number'
                    || !Number.isFinite(rec.reservedMicroUsd)
                    || rec.reservedMicroUsd < 0
                ) {
                    this.corruptStateError = `corrupt open reservation entry in ${this.statePath}`;

                    return;
                }

                this.openReservations.set(rec.reservationId, {
                    reservationId: rec.reservationId,
                    bindingName: rec.bindingName,
                    reservedMicroUsd: rec.reservedMicroUsd,
                    settled: false,
                });
            }

            this.rpmTimestamps.clear();
            if (raw.rpmTimestamps !== null && typeof raw.rpmTimestamps === 'object' && !Array.isArray(raw.rpmTimestamps)) {
                for (const [k, v] of Object.entries(raw.rpmTimestamps as Record<string, unknown>)) {
                    if (Array.isArray(v)) {
                        this.rpmTimestamps.set(k, v.filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts)));
                    }
                }
            }

            this.seenIds.clear();
            if (Array.isArray(raw.seenRequestIds)) {
                for (const id of raw.seenRequestIds) {
                    if (typeof id === 'string' && id !== '') this.seenIds.add(id);
                }
            }
        } catch (error) {
            this.corruptStateError = `unreadable persisted endpoint budget state at ${this.statePath}: ${(error as Error).message}`;
        }
    }

    private persistToDisk(): void {
        // NEVER overwrite a corrupt persisted budget ledger with zeroed/partial counters!
        if (this.statePath === null || this.corruptStateError !== null) return;

        mkdirSync(dirname(this.statePath), { recursive: true });
        atomicWriteFile(this.statePath, `${JSON.stringify({
            startedAtMs: this.startedAtMs,
            callsUsed: this.callsUsed,
            settledMicroUsd: this.settledMicroUsd,
            openReservations: [...this.openReservations.values()],
            rpmTimestamps: Object.fromEntries(this.rpmTimestamps.entries()),
            seenRequestIds: [...this.seenIds],
        }, null, 2)}\n`);
    }

    /** Returns a Set view of seen request IDs whose `.add()` persists durably to `statePath` (PL-2 R-1). */
    createPersistentSeenRequestIds(): Set<string> {
        const ledger = this;
        const backing = new Set<string>(this.seenIds);
        const origAdd = backing.add.bind(backing);

        backing.add = (value: string): Set<string> => {
            origAdd(value);
            if (!ledger.seenIds.has(value)) {
                ledger.seenIds.add(value);
                ledger.persistToDisk();
            }

            return backing;
        };

        return backing;
    }

    get totalCommittedMicroUsd(): number {
        let open = 0;

        for (const r of this.openReservations.values()) {
            open += r.reservedMicroUsd;
        }

        return this.settledMicroUsd + open;
    }

    get remainingMicroUsd(): number {
        return Math.max(0, this.config.maxSpendMicroUsd - this.totalCommittedMicroUsd);
    }

    get callsDispatched(): number {
        return this.callsUsed;
    }

    get openReservationCount(): number {
        return this.openReservations.size;
    }

    reserve(input: {
        bindingName: string;
        requestsPerMinute: number;
        maxCallMicroUsd: number;
        nowMs?: number;
    }): { ok: true; reservation: BudgetReservation } | { ok: false; reason: string } {
        if (this.corruptStateError !== null) {
            return { ok: false, reason: this.corruptStateError };
        }

        const now = input.nowMs ?? Date.now();

        if (now - this.startedAtMs > this.config.maxElapsedMs) {
            return { ok: false, reason: `elapsed budget exceeded (${now - this.startedAtMs}ms > ${this.config.maxElapsedMs}ms)` };
        }

        if (this.callsUsed >= this.config.maxCalls) {
            return { ok: false, reason: `call budget exhausted (${this.callsUsed}/${this.config.maxCalls})` };
        }

        if (!Number.isFinite(input.maxCallMicroUsd) || input.maxCallMicroUsd < 0) {
            return { ok: false, reason: 'invalid maxCallMicroUsd reservation amount' };
        }

        if (this.totalCommittedMicroUsd + input.maxCallMicroUsd > this.config.maxSpendMicroUsd) {
            return {
                ok: false,
                reason: `spend budget exceeded: committed ${this.totalCommittedMicroUsd} + reserve ${input.maxCallMicroUsd} > cap ${this.config.maxSpendMicroUsd} microUSD`,
            };
        }

        const windowStart = now - 60_000;
        const recent = (this.rpmTimestamps.get(input.bindingName) ?? []).filter((ts) => ts > windowStart);

        if (recent.length >= input.requestsPerMinute) {
            return {
                ok: false,
                reason: `rate limit exceeded for binding "${input.bindingName}" (${recent.length}/${input.requestsPerMinute} rpm)`,
            };
        }

        recent.push(now);
        this.rpmTimestamps.set(input.bindingName, recent);
        this.callsUsed += 1;

        const reservation: BudgetReservation = {
            reservationId: randomUUID(),
            bindingName: input.bindingName,
            reservedMicroUsd: input.maxCallMicroUsd,
            settled: false,
        };

        this.openReservations.set(reservation.reservationId, reservation);
        this.persistToDisk();

        return { ok: true, reservation };
    }

    /**
     * Settles an open reservation to the actual observed cost.
     * Unknown settlement OR a reported cost exceeding `reservedMicroUsd` retains the reservation
     * (never allowing a settlement to overshoot the reserved cap!).
     */
    settle(reservationId: string, actualMicroUsd: number | 'unknown'): { ok: boolean; reason?: string } {
        const rec = this.openReservations.get(reservationId);

        if (rec === undefined) return { ok: true };
        if (actualMicroUsd === 'unknown' || !Number.isFinite(actualMicroUsd) || actualMicroUsd < 0) {
            return { ok: false, reason: 'unknown settlement retained worst-case reservation' };
        }

        if (actualMicroUsd > rec.reservedMicroUsd) {
            return {
                ok: false,
                reason: `reported settlement ${actualMicroUsd} exceeded reserved upper bound ${rec.reservedMicroUsd}; reservation retained`,
            };
        }

        this.openReservations.delete(reservationId);
        this.settledMicroUsd += actualMicroUsd;
        rec.settled = true;
        this.persistToDisk();

        return { ok: true };
    }
}

export function estimateCallMicroUsd(
    qualification: QualificationRecord,
    inputTokens: number,
    cachedInputTokens: number,
    outputTokens: number,
): number {
    const uncached = Math.max(0, inputTokens - cachedInputTokens);
    const inCost = (uncached * qualification.inputMicroUsdPerMillion) / 1_000_000;
    const cachedCost = (cachedInputTokens * qualification.cachedInputMicroUsdPerMillion) / 1_000_000;
    const outCost = (outputTokens * qualification.outputMicroUsdPerMillion) / 1_000_000;

    return Math.ceil(inCost + cachedCost + outCost);
}

// ============================================================================
// Closed Tool Vocabulary & Endpoint Turn Execution (PL-2 R-1 / R-2)
// ============================================================================

export type EndpointToolAction =
    | { tool: 'read'; ticket: string; startByte: number; endByte: number }
    | { tool: 'search'; scopeId: string; literal: string }
    | { tool: 'edit'; proposal: Record<string, unknown> }
    | { tool: 'run_check'; check_id: string }
    | { tool: 'need_context'; symbol: string; relation: string; reason: string }
    | { tool: 'finish'; output: Record<string, unknown> };

const ALLOWED_TOOL_NAMES = new Set(['read', 'search', 'edit', 'run_check', 'need_context', 'finish']);

const CLOSED_TOOL_CALL_DEFINITIONS = [
    {
        type: 'function',
        function: {
            name: 'read',
            strict: true,
            parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['ticket', 'startByte', 'endByte'],
                properties: {
                    ticket: { type: 'string', minLength: 1 },
                    startByte: { type: 'integer', minimum: 0 },
                    endByte: { type: 'integer', minimum: 0 },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'search',
            strict: true,
            parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['scopeId', 'literal'],
                properties: {
                    scopeId: { type: 'string', minLength: 1 },
                    literal: { type: 'string', minLength: 1, maxLength: MAX_TOOL_SEARCH_LITERAL_BYTES },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'edit',
            strict: true,
            parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['proposal'],
                properties: { proposal: { type: 'object' } },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'run_check',
            strict: true,
            parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['check_id'],
                properties: { check_id: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9._:-]{0,95}$' } },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'need_context',
            strict: true,
            parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['symbol', 'relation', 'reason'],
                properties: {
                    symbol: { type: 'string', minLength: 1 },
                    relation: { type: 'string', minLength: 1 },
                    reason: { type: 'string', minLength: 1 },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'finish',
            strict: true,
            parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['output'],
                properties: { output: { type: 'object' } },
            },
        },
    },
];

function buildActionOrFinishSchema(finishSchema: Record<string, unknown>): Record<string, unknown> {
    // Hoist `$defs` from `finishSchema` to the root wrapper so `#/$defs/...` references always resolve under strict AJV!
    const { $defs: finishDefs, $schema: _s, $id: _id, ...finishBody } = finishSchema;

    return {
        ...(finishDefs !== undefined && typeof finishDefs === 'object' && finishDefs !== null ? { $defs: finishDefs } : {}),
        anyOf: [
            finishBody,
            {
                type: 'object',
                additionalProperties: false,
                required: ['tool', 'ticket', 'startByte', 'endByte'],
                properties: {
                    tool: { const: 'read' },
                    ticket: { type: 'string', minLength: 1 },
                    startByte: { type: 'integer', minimum: 0 },
                    endByte: { type: 'integer', minimum: 0 },
                },
            },
            {
                type: 'object',
                additionalProperties: false,
                required: ['tool', 'scopeId', 'literal'],
                properties: {
                    tool: { const: 'search' },
                    scopeId: { type: 'string', minLength: 1 },
                    literal: { type: 'string', minLength: 1, maxLength: MAX_TOOL_SEARCH_LITERAL_BYTES },
                },
            },
            {
                type: 'object',
                additionalProperties: false,
                required: ['tool', 'proposal'],
                properties: {
                    tool: { const: 'edit' },
                    proposal: { type: 'object' },
                },
            },
            {
                type: 'object',
                additionalProperties: false,
                required: ['tool', 'check_id'],
                properties: {
                    tool: { const: 'run_check' },
                    check_id: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9._:-]{0,95}$' },
                },
            },
            {
                type: 'object',
                additionalProperties: false,
                required: ['tool', 'symbol', 'relation', 'reason'],
                properties: {
                    tool: { const: 'need_context' },
                    symbol: { type: 'string', minLength: 1 },
                    relation: { type: 'string', minLength: 1 },
                    reason: { type: 'string', minLength: 1 },
                },
            },
            {
                type: 'object',
                additionalProperties: false,
                required: ['tool', 'output'],
                properties: {
                    tool: { const: 'finish' },
                    output: finishSchema,
                },
            },
        ],
    };
}

export function validateToolAction(raw: unknown): { ok: true; action: EndpointToolAction } | { ok: false; reason: string } {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, reason: 'action must be a closed JSON object' };
    }

    const obj = raw as Record<string, unknown>;
    const tool = obj['tool'];

    if (typeof tool !== 'string' || !ALLOWED_TOOL_NAMES.has(tool)) {
        return { ok: false, reason: `unknown or unauthorized tool "${String(tool)}"` };
    }

    const keys = Object.keys(obj);

    if (tool === 'read') {
        if (keys.length !== 4 || !('ticket' in obj) || !('startByte' in obj) || !('endByte' in obj)) {
            return { ok: false, reason: 'read action accepts only { tool, ticket, startByte, endByte }' };
        }
        const { ticket, startByte, endByte } = obj;

        if (typeof ticket !== 'string' || ticket.trim() === '') return { ok: false, reason: 'read.ticket must be non-blank' };
        if (typeof startByte !== 'number' || !Number.isInteger(startByte) || startByte < 0) return { ok: false, reason: 'read.startByte must be >= 0' };
        if (typeof endByte !== 'number' || !Number.isInteger(endByte) || endByte < startByte) return { ok: false, reason: 'read.endByte must be >= startByte' };
        if (endByte - startByte > MAX_TOOL_READ_BYTES) {
            return { ok: false, reason: `read span ${endByte - startByte} exceeds 32 KiB cap` };
        }

        return { ok: true, action: { tool: 'read', ticket, startByte, endByte } };
    }

    if (tool === 'search') {
        if (keys.length !== 3 || !('scopeId' in obj) || !('literal' in obj)) {
            return { ok: false, reason: 'search action accepts only { tool, scopeId, literal }' };
        }
        const { scopeId, literal } = obj;

        if (typeof scopeId !== 'string' || scopeId.trim() === '') return { ok: false, reason: 'search.scopeId must be non-blank' };
        if (typeof literal !== 'string' || literal.length === 0) return { ok: false, reason: 'search.literal must be non-empty' };
        if (Buffer.byteLength(literal, 'utf8') > MAX_TOOL_SEARCH_LITERAL_BYTES) {
            return { ok: false, reason: `search.literal exceeds ${MAX_TOOL_SEARCH_LITERAL_BYTES} UTF-8 bytes` };
        }

        return { ok: true, action: { tool: 'search', scopeId, literal } };
    }

    if (tool === 'edit') {
        if (keys.length !== 2 || !('proposal' in obj) || obj['proposal'] === null || typeof obj['proposal'] !== 'object' || Array.isArray(obj['proposal'])) {
            return { ok: false, reason: 'edit action accepts only { tool, proposal }' };
        }

        return { ok: true, action: { tool: 'edit', proposal: obj['proposal'] as Record<string, unknown> } };
    }

    if (tool === 'run_check') {
        if (keys.length !== 2 || typeof obj['check_id'] !== 'string' || !/^[A-Za-z][A-Za-z0-9._:-]{0,95}$/.test(obj['check_id'])) {
            return { ok: false, reason: 'run_check action accepts only { tool, check_id }' };
        }

        return { ok: true, action: { tool: 'run_check', check_id: obj['check_id'] } };
    }

    if (tool === 'need_context') {
        if (keys.length !== 4 || typeof obj['symbol'] !== 'string' || typeof obj['relation'] !== 'string' || typeof obj['reason'] !== 'string') {
            return { ok: false, reason: 'need_context action accepts only { tool, symbol, relation, reason }' };
        }
        if (obj['symbol'].trim() === '' || obj['relation'].trim() === '' || obj['reason'].trim() === '') {
            return { ok: false, reason: 'need_context fields must be non-blank' };
        }

        return { ok: true, action: { tool: 'need_context', symbol: obj['symbol'], relation: obj['relation'], reason: obj['reason'] } };
    }

    // finish
    if (keys.length !== 2 || obj['output'] === null || typeof obj['output'] !== 'object' || Array.isArray(obj['output'])) {
        return { ok: false, reason: 'finish action accepts only { tool, output }' };
    }

    return { ok: true, action: { tool: 'finish', output: obj['output'] as Record<string, unknown> } };
}

export interface EndpointAuditLogEntry {
    deploymentDigest: Digest;
    attempt: AttemptKey;
    requestId: string;
    contentDigest: Digest;
    bytes: number;
    disposition: 'ok' | 'syntax_retry' | 'rejected' | 'cancelled' | 'budget_denied' | 'egress_denied' | 'dcg_denied';
    chargedMicroUsd: number | null;
    reason?: string;
}

export interface EndpointScope {
    attempt: AttemptKey;
    epoch: number;
    sessionId: string;
    expectedSessionId?: string | null;
    /** Optional phase name checked against `qualification.roles`. */
    phase?: string;
    bindingName: string;
    binding: EndpointBinding;
    openWeights: OpenWeightsConfig;
    qualification: QualificationRecord;
    budget: EndpointBudgetLedger;
    /** Set of already-seen request IDs to reject duplicate submissions. */
    seenRequestIds: Set<string>;
    /** Optional base request ID override for the first submission. */
    requestId?: string;
    /** Registered ticket IDs permitted for `read`/`edit` actions (when supplied, unauthorized tickets are denied). */
    permittedTickets?: ReadonlySet<string>;
    /** Registered check IDs permitted for `run_check` actions (when supplied, unauthorized checks are denied). */
    permittedCheckIds?: ReadonlySet<string>;
    /** Optional local workstation admission + GPU lease parameters (enforced for `tier === '2B'`). */
    localWorkstation?: {
        memorySnapshot: WorkstationMemorySnapshot;
        leaseDir?: string;
        preLoadBaselineVramBytes?: number;
    };
    /** Optional byte-stable prompt parts + prefix key (builds canonical messages + 75% compaction). */
    promptParts?: {
        keyInputs: PrefixKeyInputs;
        parts: StablePromptParts;
    };
    /** Optional cancellation controller + adapter to verify decode stop and fence late replies. */
    cancellation?: {
        controller: CancellationController;
        workerId: string;
        adapter: CancellationAdapter;
    };
    /** Optional DCG mediation binary path (defaults to `dcg`). */
    dcgPath?: string;
    /**
     * Pure (side-effect-free) resolver returning the exact executable argv for any action that
     * will spawn a subprocess; evaluated by DCG BEFORE `onAction` is EVER invoked!
     */
    resolveExecutableArgv?: (action: EndpointToolAction) => readonly string[] | null;
    /** Effect dispatcher invoked ONLY after frame, AJV, authorization, AND DCG approval pass! */
    onAction?: (action: EndpointToolAction) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
    /** Optional custom fetch transport (for unit tests); production defaults to broker-owned `postDirectBroker`. */
    fetchImpl?: typeof fetch;
    /** Optional TLS certificate SHA-256 fingerprint pin for direct HTTPS connections. */
    pinnedCertSha256?: string;
    /** Audit log sink (records every request/disposition without secrets). */
    auditLog?: EndpointAuditLogEntry[];
    /** Per-request HTTP deadline in milliseconds. */
    requestTimeoutMs?: number;
}

/**
 * Executes a single bounded non-streaming `POST /v1/chat/completions` turn against a qualified
 * open-weights endpoint (PL-2 R-1 / R-2), enforcing:
 * - Local GPU UUID kernel lease + byte-exact VRAM/host RAM admission (for tier 2B)
 * - Canonical origin egress + direct broker transport (no ambient proxies, no redirects)
 * - Unique request ID per POST + atomic full-body spend/RPM reservation
 * - Strict alignment with `qualification.structuredMode`
 * - DCG mediation BEFORE any executable effect callback runs
 * - Full-lifecycle deadline/abort fencing through body reading and effect dispatch
 * - Byte-stable prefix construction + 75% compaction when `promptParts` is provided
 */
export async function runEndpointTurn(
    scope: EndpointScope,
    request: TurnRequest,
): Promise<TurnOutcome> {
    const profile: Profile = request.profile;
    const audit = scope.auditLog ?? [];
    const recordLog = (entry: Omit<EndpointAuditLogEntry, 'deploymentDigest' | 'attempt'>): void => {
        audit.push({
            deploymentDigest: scope.qualification.deploymentDigest,
            attempt: scope.attempt,
            ...entry,
        });
    };

    // 1. Stale session check before issuing any network request.
    if (request.sessionId !== null && scope.expectedSessionId !== undefined && request.sessionId !== scope.expectedSessionId) {
        recordLog({
            requestId: scope.requestId ?? 'stale-session',
            contentDigest: sha256Hex(''),
            bytes: 0,
            disposition: 'rejected',
            chargedMicroUsd: 0,
            reason: `stale session "${request.sessionId}" != expected "${String(scope.expectedSessionId)}"`,
        });

        return { sessionId: null, output: null, error: `stale session "${request.sessionId}" rejected before dispatch` };
    }

    // 2. Role/phase eligibility check against qualification record.
    if (scope.phase !== undefined && !scope.qualification.roles.includes(scope.phase)) {
        return {
            sessionId: scope.sessionId,
            output: null,
            error: `deployment "${scope.qualification.model}" is not qualified for phase "${scope.phase}" (roles: ${scope.qualification.roles.join(', ')})`,
        };
    }

    // 3. Quarantined worker check.
    if (scope.cancellation?.controller.isQuarantined(scope.cancellation.workerId)) {
        return { sessionId: scope.sessionId, output: null, error: `worker "${scope.cancellation.workerId}" is quarantined pending quiescence` };
    }

    // 4. Egress validation (canonical origin, allowedOrigins, offline loopback-only).
    const egress = validateEndpointEgress(scope.binding, scope.openWeights);

    if (!egress.ok) {
        recordLog({
            requestId: scope.requestId ?? 'egress-denied',
            contentDigest: sha256Hex(''),
            bytes: 0,
            disposition: 'egress_denied',
            chargedMicroUsd: 0,
            reason: egress.reason,
        });

        return { sessionId: scope.sessionId, output: null, error: egress.reason };
    }

    // 5. Build, compact, and validate the 75% usable-context threshold BEFORE acquiring any local GPU lease
    // so an oversized schema or prompt NEVER strands a machine-wide GPU lease (PL-2 R-2)!
    const validateFinishSchema = compileSchema(request.schema);
    const schemaJson = JSON.stringify(request.schema);
    const usableTokens = Math.max(0, scope.qualification.maxContextTokens - scope.openWeights.maxOutputTokensPerCall);
    const thresholdTokens = Math.floor(usableTokens * 0.75);
    const hasBuiltPromptParts = scope.promptParts !== undefined;
    const estimateMessagesTokens = (msgs: readonly { role: string; content: string }[]): number => Math.ceil(
        Buffer.byteLength(
            (hasBuiltPromptParts
                ? msgs.map((m) => m.content)
                : ['', '', schemaJson, '', ...msgs.map((m) => m.content)]
            ).join('\n'),
            'utf8',
        ) / 4,
    );
    const compactTextToBytes = (text: string, maxBytes: number): string => {
        if (maxBytes <= 0) return '';
        if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

        const marker = '\n...[compacted to stay below 75% context threshold]...\n';
        const markerBytes = Buffer.byteLength(marker, 'utf8');
        let out: string;

        if (maxBytes > markerBytes + 16) {
            const keepBytes = maxBytes - markerBytes;
            const headChars = Math.max(8, Math.floor(keepBytes * 0.6));
            const tailChars = Math.max(8, keepBytes - headChars);

            out = `${text.slice(0, headChars)}${marker}${text.slice(-tailChars)}`;
        } else {
            out = text.slice(0, maxBytes);
        }

        while (Buffer.byteLength(out, 'utf8') > maxBytes && out.length > 0) {
            out = out.slice(0, Math.min(out.length - 1, Math.floor(out.length * 0.85)));
        }

        return out;
    };

    let messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
    let activePromptParts: StablePromptParts | null = null;

    if (scope.promptParts !== undefined) {
        const compacted = compactContextAtThreshold(scope.promptParts.parts, {
            maxContextTokens: scope.qualification.maxContextTokens,
            reserveOutputTokens: scope.openWeights.maxOutputTokensPerCall,
        });

        // PL-2 R-2: Never dispatch transport if context still meets or exceeds the 75% compaction threshold!
        if (compacted.estimatedTokens >= compacted.thresholdTokens) {
            return {
                sessionId: scope.sessionId,
                output: null,
                error: `request exceeds 75% context compaction threshold even after evicting optional tickets (${compacted.estimatedTokens} >= ${compacted.thresholdTokens} tokens)`,
            };
        }

        activePromptParts = { ...compacted.parts, sourceTickets: [...compacted.parts.sourceTickets] };
        const built = buildByteStablePrefix(scope.promptParts.keyInputs, activePromptParts);

        messages = [...built.messages];
    } else {
        const baseParts = {
            securityPolicy: '',
            toolVocabulary: '',
            phaseGrammar: schemaJson,
            frozenContract: '',
            sourceTickets: [] as { id: string; content: string; optional?: boolean }[],
            deltaRequest: request.message,
        };
        const compacted = compactContextAtThreshold(baseParts, {
            maxContextTokens: scope.qualification.maxContextTokens,
            reserveOutputTokens: scope.openWeights.maxOutputTokensPerCall,
        });

        let userPrompt = compacted.parts.deltaRequest;

        // PL-2 R-2: Enforce the 75% usable-context compaction threshold strictly even when `promptParts` is absent!
        // Never allow an artificial prompt floor to push total estimated tokens >= thresholdTokens!
        if (compacted.estimatedTokens >= compacted.thresholdTokens) {
            const maxTotalBytes = Math.max(0, (compacted.thresholdTokens - 1) * 4);
            const fixedEnvelopeBytes = Buffer.byteLength(
                [baseParts.securityPolicy, baseParts.toolVocabulary, baseParts.phaseGrammar, baseParts.frozenContract, ''].join('\n'),
                'utf8',
            );
            const maxPromptBytes = maxTotalBytes - fixedEnvelopeBytes;

            if (maxPromptBytes <= 0) {
                return {
                    sessionId: scope.sessionId,
                    output: null,
                    error: `request schema alone exceeds 75% context compaction threshold (${compacted.estimatedTokens} >= ${compacted.thresholdTokens} tokens)`,
                };
            }

            userPrompt = compactTextToBytes(userPrompt, maxPromptBytes);

            const rechecked = compactContextAtThreshold(
                { ...baseParts, deltaRequest: userPrompt },
                {
                    maxContextTokens: scope.qualification.maxContextTokens,
                    reserveOutputTokens: scope.openWeights.maxOutputTokensPerCall,
                },
            );

            if (rechecked.estimatedTokens >= rechecked.thresholdTokens) {
                return {
                    sessionId: scope.sessionId,
                    output: null,
                    error: `request exceeds 75% context compaction threshold even after compaction (${rechecked.estimatedTokens} >= ${rechecked.thresholdTokens} tokens)`,
                };
            }
        }

        messages = [{ role: 'user', content: userPrompt }];
    }

    // 6. Local workstation GPU lease + measured memory admission + baseline VRAM requirement (PL-2 R-2).
    let gpuLease: GpuSlotLease | null = null;
    let holdLeaseForQuarantine = false;

    if (profile.tier === '2B') {
        if (scope.localWorkstation === undefined) {
            return {
                sessionId: scope.sessionId,
                output: null,
                error: 'workstation admission denied: tier 2B local endpoint requires localWorkstation memory snapshot, GPU lease, and preLoadBaselineVramBytes',
            };
        }

        if (
            scope.localWorkstation.preLoadBaselineVramBytes === undefined
            || !Number.isFinite(scope.localWorkstation.preLoadBaselineVramBytes)
            || scope.localWorkstation.preLoadBaselineVramBytes < 0
        ) {
            return {
                sessionId: scope.sessionId,
                output: null,
                error: 'workstation admission denied: tier 2B local endpoint requires finite non-negative preLoadBaselineVramBytes',
            };
        }

        const admit = admitWorkstationMemory(scope.localWorkstation.memorySnapshot, {
            incrementalPeakVramBytes: scope.qualification.measuredPeakVramBytes,
            incrementalPeakHostBytes: scope.qualification.measuredPeakHostBytes,
            gpuReserveMiB: scope.openWeights.gpuReserveMiB,
            hostReserveMiB: scope.openWeights.hostReserveMiB,
        });

        if (!admit.admitted) {
            return { sessionId: scope.sessionId, output: null, error: `workstation admission denied: ${admit.reason}` };
        }

        gpuLease = GpuSlotLease.acquire(scope.localWorkstation.memorySnapshot.gpuUuid, {
            leaseDir: scope.localWorkstation.leaseDir,
            waitMs: 0,
        });

        if (gpuLease === null) {
            return {
                sessionId: scope.sessionId,
                output: null,
                error: `local GPU slot "${scope.localWorkstation.memorySnapshot.gpuUuid}" is already held by another inference job`,
            };
        }
    }

    let syntaxRetries = 0;
    let postOrdinal = 0;
    let contextExpansions = 0;

    try {
        while (true) {
            postOrdinal += 1;
            const activeRequestId = postOrdinal === 1 && scope.requestId !== undefined
                ? scope.requestId
                : (scope.requestId !== undefined ? `${scope.requestId}-post-${postOrdinal}` : `req-${randomUUID()}`);

            if (scope.seenRequestIds.has(activeRequestId)) {
                recordLog({
                    requestId: activeRequestId,
                    contentDigest: sha256Hex(''),
                    bytes: 0,
                    disposition: 'rejected',
                    chargedMicroUsd: 0,
                    reason: `duplicate request ID "${activeRequestId}"`,
                });

                return { sessionId: scope.sessionId, output: null, error: `duplicate request ID "${activeRequestId}" rejected` };
            }
            scope.seenRequestIds.add(activeRequestId);

            // PL-2 R-2: Re-enforce the 75% usable-context threshold before EVERY POST (including syntax-correction
            // retries and tool-result continuations!) WITHOUT EVER discarding the original assignment or any
            // required prompt parts/source tickets! Drop ONLY intermediate history strictly between the protected
            // initial prompt messages and the latest message; if required context + latest message still cannot
            // fit strictly below thresholdTokens, FAIL CLOSED before transport!
            if (estimateMessagesTokens(messages) >= thresholdTokens) {
                const protectedPrefixCount = hasBuiltPromptParts ? 2 : 1;

                // 1. Evict optional source tickets in deterministic reverse order (preserving assignment + required tickets!).
                if (scope.promptParts !== undefined && activePromptParts !== null) {
                    for (let i = activePromptParts.sourceTickets.length - 1; i >= 0 && estimateMessagesTokens(messages) >= thresholdTokens; i -= 1) {
                        if (activePromptParts.sourceTickets[i]!.optional === true) {
                            activePromptParts = {
                                ...activePromptParts,
                                sourceTickets: activePromptParts.sourceTickets.filter((_, idx) => idx !== i),
                            };
                            const rebuilt = buildByteStablePrefix(scope.promptParts.keyInputs, activePromptParts);

                            messages = [...rebuilt.messages, ...messages.slice(protectedPrefixCount)];
                        }
                    }
                }

                // 2. Drop only intermediate history strictly between the protected prefix and the latest turn message.
                while (messages.length > protectedPrefixCount + 1 && estimateMessagesTokens(messages) >= thresholdTokens) {
                    messages.splice(protectedPrefixCount, 1);
                }

                const postCompactEst = estimateMessagesTokens(messages);

                if (postCompactEst >= thresholdTokens) {
                    const reason = `request exceeds 75% context compaction threshold on POST ${postOrdinal} without discarding required context (${postCompactEst} >= ${thresholdTokens} tokens)`;

                    recordLog({
                        requestId: activeRequestId,
                        contentDigest: sha256Hex(''),
                        bytes: 0,
                        disposition: 'rejected',
                        chargedMicroUsd: 0,
                        reason,
                    });

                    return { sessionId: scope.sessionId, output: null, error: reason };
                }
            }

            if (request.signal?.aborted || scope.cancellation?.controller.isFenced(activeRequestId)) {
                if (scope.cancellation !== undefined) {
                    const cancelRes = await scope.cancellation.controller.cancelAndVerify({
                        workerId: scope.cancellation.workerId,
                        requestId: activeRequestId,
                        adapter: scope.cancellation.adapter,
                        preLoadBaselineVramBytes: scope.localWorkstation?.preLoadBaselineVramBytes,
                    });

                    if (cancelRes.quarantined) holdLeaseForQuarantine = true;
                }

                return { sessionId: scope.sessionId, output: null, error: 'request cancelled before dispatch' };
            }

            // Build exact bounded non-streaming payload aligned strictly with `qualification.structuredMode`.
            const body: Record<string, unknown> = {
                model: scope.qualification.model,
                n: 1,
                stream: false,
                [scope.qualification.maxOutputTokensField]: scope.openWeights.maxOutputTokensPerCall,
                messages,
            };

            if (profile.inference === 'native-effort' && request.effort !== 'fixed') {
                body['reasoning_effort'] = request.effort;
            }

            if (scope.qualification.structuredMode === 'json_schema') {
                body['response_format'] = {
                    type: 'json_schema',
                    json_schema: {
                        name: 'lad_endpoint_action',
                        strict: true,
                        schema: buildActionOrFinishSchema(request.schema),
                    },
                };
            } else if (scope.qualification.structuredMode === 'tool_call') {
                body['tools'] = CLOSED_TOOL_CALL_DEFINITIONS;
                body['tool_choice'] = 'required';
            } else {
                const closedGrammarSchema = buildActionOrFinishSchema(request.schema);

                body['response_format'] = {
                    type: 'grammar',
                    grammar: JSON.stringify(closedGrammarSchema),
                };
            }

            const serializedBody = JSON.stringify(body);
            // Proven conservative upper bound on input tokens: 1 byte <= 1 token, capped at maxContextTokens!
            const worstCaseInputTokens = Math.min(
                scope.qualification.maxContextTokens,
                Buffer.byteLength(serializedBody, 'utf8') + 256,
            );
            const maxCallMicroUsd = estimateCallMicroUsd(
                scope.qualification,
                worstCaseInputTokens,
                0,
                scope.openWeights.maxOutputTokensPerCall,
            );
            const reservation = scope.budget.reserve({
                bindingName: scope.bindingName,
                requestsPerMinute: scope.binding.requestsPerMinute,
                maxCallMicroUsd,
            });

            if (!reservation.ok) {
                recordLog({
                    requestId: activeRequestId,
                    contentDigest: sha256Hex(''),
                    bytes: 0,
                    disposition: 'budget_denied',
                    chargedMicroUsd: 0,
                    reason: reservation.reason,
                });

                return { sessionId: scope.sessionId, output: null, error: reservation.reason };
            }

            const headers: Record<string, string> = {
                'content-type': 'application/json',
                'x-lad-request-id': activeRequestId,
            };

            if (scope.binding.credentialEnv !== null) {
                const secret = process.env[scope.binding.credentialEnv];

                if (secret !== undefined && secret !== '') {
                    headers['authorization'] = `Bearer ${secret}`;
                }
            }

            const timeoutMs = scope.requestTimeoutMs ?? Math.min(30_000, scope.openWeights.maxElapsedMs);
            const abortController = new AbortController();
            let requestTimedOut = false;
            const onParentAbort = (): void => {
                scope.cancellation?.controller.fence(activeRequestId);
                abortController.abort();
            };

            request.signal?.addEventListener('abort', onParentAbort, { once: true });
            const timer = setTimeout(() => {
                requestTimedOut = true;
                scope.cancellation?.controller.fence(activeRequestId);
                abortController.abort();
            }, timeoutMs);

            timer.unref();

            let httpStatus = 0;
            let rawBytes: Buffer;

            try {
                if (scope.fetchImpl !== undefined) {
                    const response = await scope.fetchImpl(egress.url.toString(), {
                        method: 'POST',
                        headers,
                        body: serializedBody,
                        redirect: 'manual',
                        signal: abortController.signal,
                    });

                    httpStatus = response.status;

                    // PL-2 R-2: If an abort/deadline raced with ANY HTTP response (including 3xx/4xx/5xx such as 503),
                    // route through the cancellation fence BEFORE returning so `cancelAndVerify` and GPU lease retention run!
                    if (request.signal?.aborted || abortController.signal.aborted || requestTimedOut || scope.cancellation?.controller.isFenced(activeRequestId)) {
                        try { await response.body?.cancel(); } catch { /* ignore */ }
                        throw new Error(`request aborted while handling HTTP ${httpStatus} response`);
                    }

                    // Reject redirects BEFORE reading body, RETAINING reservation because server charge is unproven!
                    if (httpStatus >= 300 && httpStatus < 400) {
                        scope.budget.settle(reservation.reservation.reservationId, 'unknown');
                        const reason = `egress redirect (${httpStatus}) rejected by broker`;

                        recordLog({
                            requestId: activeRequestId,
                            contentDigest: sha256Hex(''),
                            bytes: 0,
                            disposition: 'egress_denied',
                            chargedMicroUsd: null,
                            reason,
                        });

                        return { sessionId: scope.sessionId, output: null, error: reason };
                    }

                    if (!response.ok) {
                        scope.budget.settle(reservation.reservation.reservationId, 'unknown');
                        const reason = `endpoint returned HTTP ${httpStatus}`;

                        recordLog({
                            requestId: activeRequestId,
                            contentDigest: sha256Hex(''),
                            bytes: 0,
                            disposition: 'rejected',
                            chargedMicroUsd: null,
                            reason,
                        });

                        return { sessionId: scope.sessionId, output: null, error: reason };
                    }

                    const chunks: Uint8Array[] = [];
                    let totalBytes = 0;

                    if (response.body !== null) {
                        const reader = response.body.getReader();

                        while (true) {
                            if (abortController.signal.aborted) {
                                await reader.cancel();
                                throw new Error('request aborted while reading response body');
                            }
                            const { done, value } = await reader.read();

                            if (done) break;
                            totalBytes += value.byteLength;
                            if (totalBytes > MAX_ENDPOINT_RESPONSE_BYTES) {
                                await reader.cancel();
                                scope.budget.settle(reservation.reservation.reservationId, 'unknown');
                                const reason = `response body exceeded ${MAX_ENDPOINT_RESPONSE_BYTES}-byte cap`;

                                recordLog({
                                    requestId: activeRequestId,
                                    contentDigest: sha256Hex(''),
                                    bytes: totalBytes,
                                    disposition: 'rejected',
                                    chargedMicroUsd: null,
                                    reason,
                                });

                                return { sessionId: scope.sessionId, output: null, error: reason };
                            }
                            chunks.push(value);
                        }
                    }

                    rawBytes = Buffer.concat(chunks);
                } else {
                    const direct = await postDirectBroker(egress.url, {
                        headers,
                        body: serializedBody,
                        signal: abortController.signal,
                        maxResponseBytes: MAX_ENDPOINT_RESPONSE_BYTES,
                        pinnedCertSha256: scope.pinnedCertSha256,
                    });

                    httpStatus = direct.status;
                    rawBytes = direct.bytes;

                    // PL-2 R-2: If an abort/deadline raced with ANY direct-broker HTTP response (including 3xx/4xx/5xx such as 503),
                    // route through the cancellation fence BEFORE returning so `cancelAndVerify` and GPU lease retention run!
                    if (request.signal?.aborted || abortController.signal.aborted || requestTimedOut || scope.cancellation?.controller.isFenced(activeRequestId)) {
                        throw new Error(`request aborted while handling HTTP ${httpStatus} response`);
                    }

                    if (httpStatus >= 300 && httpStatus < 400) {
                        scope.budget.settle(reservation.reservation.reservationId, 'unknown');
                        const reason = `egress redirect (${httpStatus}) rejected by broker`;

                        recordLog({
                            requestId: activeRequestId,
                            contentDigest: sha256Hex(''),
                            bytes: 0,
                            disposition: 'egress_denied',
                            chargedMicroUsd: null,
                            reason,
                        });

                        return { sessionId: scope.sessionId, output: null, error: reason };
                    }

                    if (httpStatus < 200 || httpStatus >= 300) {
                        scope.budget.settle(reservation.reservation.reservationId, 'unknown');
                        const reason = `endpoint returned HTTP ${httpStatus}`;

                        recordLog({
                            requestId: activeRequestId,
                            contentDigest: sha256Hex(''),
                            bytes: rawBytes.byteLength,
                            disposition: 'rejected',
                            chargedMicroUsd: null,
                            reason,
                        });

                        return { sessionId: scope.sessionId, output: null, error: reason };
                    }
                }
            } catch (error) {
                // PL-2 R-2: Fence and verify cancellation on EVERY post-submission abort, deadline timeout,
                // or disconnect! NEVER release a local GPU lease or spend reservation while backend work is unconfirmed.
                scope.cancellation?.controller.fence(activeRequestId);

                if (scope.cancellation !== undefined) {
                    const cancelRes = await scope.cancellation.controller.cancelAndVerify({
                        workerId: scope.cancellation.workerId,
                        requestId: activeRequestId,
                        adapter: scope.cancellation.adapter,
                        preLoadBaselineVramBytes: scope.localWorkstation?.preLoadBaselineVramBytes,
                    });

                    if (!cancelRes.confirmed || cancelRes.quarantined) {
                        holdLeaseForQuarantine = true;
                    }
                    scope.budget.settle(
                        reservation.reservation.reservationId,
                        cancelRes.retainChargeReservation || !cancelRes.confirmed ? 'unknown' : 0,
                    );
                    recordLog({
                        requestId: activeRequestId,
                        contentDigest: sha256Hex(''),
                        bytes: 0,
                        disposition: request.signal?.aborted || requestTimedOut ? 'cancelled' : 'rejected',
                        chargedMicroUsd: cancelRes.retainChargeReservation || !cancelRes.confirmed ? null : 0,
                        reason: requestTimedOut ? `request deadline exceeded: ${cancelRes.reason}` : cancelRes.reason,
                    });

                    return {
                        sessionId: scope.sessionId,
                        output: null,
                        error: requestTimedOut ? `request deadline exceeded: ${cancelRes.reason}` : cancelRes.reason,
                    };
                }

                if (profile.tier === '2B') {
                    // No cancellation adapter to confirm local worker quiescence -> retain GPU lease for quarantine!
                    holdLeaseForQuarantine = true;
                }

                scope.budget.settle(reservation.reservation.reservationId, 'unknown');
                const msg = requestTimedOut
                    ? `endpoint request deadline exceeded (${timeoutMs}ms): ${(error as Error).message}`
                    : `endpoint transport error: ${(error as Error).message}`;

                recordLog({
                    requestId: activeRequestId,
                    contentDigest: sha256Hex(''),
                    bytes: 0,
                    disposition: 'rejected',
                    chargedMicroUsd: null,
                    reason: msg,
                });

                return { sessionId: scope.sessionId, output: null, error: msg };
            } finally {
                clearTimeout(timer);
                request.signal?.removeEventListener('abort', onParentAbort);
            }

            // Fence late reply arriving after cancellation AND verify backend cancellation before ever releasing local GPU lease (PL-2 R-2)!
            if (request.signal?.aborted || scope.cancellation?.controller.isFenced(activeRequestId)) {
                scope.cancellation?.controller.fence(activeRequestId);

                if (scope.cancellation !== undefined) {
                    const cancelRes = await scope.cancellation.controller.cancelAndVerify({
                        workerId: scope.cancellation.workerId,
                        requestId: activeRequestId,
                        adapter: scope.cancellation.adapter,
                        preLoadBaselineVramBytes: scope.localWorkstation?.preLoadBaselineVramBytes,
                    });

                    if (!cancelRes.confirmed || cancelRes.quarantined) {
                        holdLeaseForQuarantine = true;
                    }
                    scope.budget.settle(
                        reservation.reservation.reservationId,
                        cancelRes.retainChargeReservation || !cancelRes.confirmed ? 'unknown' : 0,
                    );
                } else {
                    if (profile.tier === '2B') {
                        holdLeaseForQuarantine = true;
                    }
                    scope.budget.settle(reservation.reservation.reservationId, 'unknown');
                }

                recordLog({
                    requestId: activeRequestId,
                    contentDigest: sha256Hex(''),
                    bytes: rawBytes.byteLength,
                    disposition: 'cancelled',
                    chargedMicroUsd: null,
                    reason: 'late reply fenced after cancellation',
                });

                return { sessionId: scope.sessionId, output: null, error: 'late reply fenced after cancellation' };
            }

            const contentDigest = sha256Hex(rawBytes);
            const parsedOuter = parseStrictJsonBytes(rawBytes, MAX_ENDPOINT_RESPONSE_BYTES);

            if (!parsedOuter.ok) {
                scope.budget.settle(reservation.reservation.reservationId, 'unknown');
                recordLog({
                    requestId: activeRequestId,
                    contentDigest,
                    bytes: rawBytes.byteLength,
                    disposition: 'rejected',
                    chargedMicroUsd: null,
                    reason: parsedOuter.reason,
                });

                return { sessionId: scope.sessionId, output: null, error: parsedOuter.reason };
            }

            const envelope = parsedOuter.value as Record<string, unknown>;

            if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
                scope.budget.settle(reservation.reservation.reservationId, 'unknown');

                return { sessionId: scope.sessionId, output: null, error: 'endpoint response envelope must be an object' };
            }

            if (envelope['model'] !== scope.qualification.model) {
                scope.budget.settle(reservation.reservation.reservationId, 'unknown');
                const reason = `wrong response model "${String(envelope['model'] ?? 'missing')}", expected "${scope.qualification.model}"`;

                recordLog({
                    requestId: activeRequestId,
                    contentDigest,
                    bytes: rawBytes.byteLength,
                    disposition: 'rejected',
                    chargedMicroUsd: null,
                    reason,
                });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            // Settle usage cost if reported and within reserved bound; otherwise retain reservation!
            const usage = envelope['usage'] as { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | undefined;
            let chargedMicroUsd: number | null = null;

            if (
                usage !== undefined
                && typeof usage.prompt_tokens === 'number' && Number.isFinite(usage.prompt_tokens) && usage.prompt_tokens >= 0
                && typeof usage.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens) && usage.completion_tokens >= 0
            ) {
                const cached = typeof usage.prompt_tokens_details?.cached_tokens === 'number' ? usage.prompt_tokens_details.cached_tokens : 0;
                const actual = estimateCallMicroUsd(scope.qualification, usage.prompt_tokens, cached, usage.completion_tokens);
                const settled = scope.budget.settle(reservation.reservation.reservationId, actual);

                if (settled.ok) {
                    chargedMicroUsd = actual;
                } else {
                    recordLog({
                        requestId: activeRequestId,
                        contentDigest,
                        bytes: rawBytes.byteLength,
                        disposition: 'budget_denied',
                        chargedMicroUsd: null,
                        reason: settled.reason,
                    });

                    return { sessionId: scope.sessionId, output: null, error: settled.reason ?? 'settlement exceeded reservation' };
                }
            } else {
                scope.budget.settle(reservation.reservation.reservationId, 'unknown');
            }

            const choices = envelope['choices'];

            if (!Array.isArray(choices) || choices.length !== 1) {
                const reason = `expected exactly 1 choice, got ${Array.isArray(choices) ? choices.length : 'none'}`;

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            const choice = choices[0] as Record<string, unknown>;
            const finishReason = choice['finish_reason'];

            if (typeof finishReason !== 'string' || !APPROVED_FINISH_REASONS.has(finishReason)) {
                const reason = `unapproved finish_reason "${String(finishReason ?? 'missing')}" (truncated or filtered)`;

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            const msg = choice['message'] as Record<string, unknown> | undefined;

            if (msg === undefined || msg === null || typeof msg !== 'object') {
                const reason = 'choice missing message object';

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            const rawContent = typeof msg['content'] === 'string' ? msg['content'].trim() : '';
            const rawToolCalls = Array.isArray(msg['tool_calls']) ? msg['tool_calls'] as Record<string, unknown>[] : [];

            if (rawToolCalls.length > 1) {
                const reason = `multiple actions (${rawToolCalls.length} tool_calls) in one frame are forbidden`;

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            if (rawToolCalls.length === 1 && rawContent !== '') {
                const reason = 'mixed prose content and tool_call action in one frame is forbidden';

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            // Enforce strict protocol match against `qualification.structuredMode`!
            if (scope.qualification.structuredMode === 'tool_call' && rawToolCalls.length !== 1) {
                const reason = 'structuredMode="tool_call" requires exactly one native tool_call (content rejected)';

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            if (scope.qualification.structuredMode !== 'tool_call' && rawToolCalls.length > 0) {
                const reason = `structuredMode="${scope.qualification.structuredMode}" does not accept native tool_calls`;

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            let rawActionCandidate: unknown;
            let innerParseError: string | null = null;

            if (rawToolCalls.length === 1) {
                const tc = rawToolCalls[0]!;
                const fn = tc['function'] as { name?: unknown; arguments?: unknown } | undefined;
                const fnName = typeof fn?.name === 'string' ? fn.name : '';
                const fnArgs = typeof fn?.arguments === 'string' ? fn.arguments : '';
                const parsedArgs = parseStrictJsonBytes(Buffer.from(fnArgs, 'utf8'), MAX_ENDPOINT_RESPONSE_BYTES);

                if (!parsedArgs.ok) {
                    innerParseError = parsedArgs.reason;
                } else if (parsedArgs.value === null || typeof parsedArgs.value !== 'object' || Array.isArray(parsedArgs.value)) {
                    innerParseError = 'tool_call arguments must be a JSON object';
                } else if (Object.hasOwn(parsedArgs.value as Record<string, unknown>, 'tool')) {
                    innerParseError = 'tool_call arguments must not override declared function name with "tool"';
                } else {
                    rawActionCandidate = { ...(parsedArgs.value as Record<string, unknown>), tool: fnName };
                }
            } else if (rawContent !== '') {
                const parsedInner = parseStrictJsonBytes(Buffer.from(rawContent, 'utf8'), MAX_ENDPOINT_RESPONSE_BYTES);

                if (!parsedInner.ok) {
                    innerParseError = parsedInner.reason;
                } else {
                    rawActionCandidate = parsedInner.value;
                }
            } else {
                innerParseError = 'empty message content and no tool_call';
            }

            let action: EndpointToolAction | null = null;

            if (innerParseError === null) {
                const obj = rawActionCandidate as Record<string, unknown> | null;

                if (obj !== null && typeof obj === 'object' && !Array.isArray(obj) && 'tool' in obj) {
                    const validated = validateToolAction(obj);

                    if (validated.ok) {
                        action = validated.action;
                    } else {
                        innerParseError = validated.reason;
                    }
                } else if (validateFinishSchema(rawActionCandidate)) {
                    action = { tool: 'finish', output: rawActionCandidate as Record<string, unknown> };
                } else {
                    innerParseError = `ignored grammar / schema mismatch: ${describeSchemaErrors(validateFinishSchema.errors, (p) => p || 'output').join('; ')}`;
                }
            }

            if (innerParseError !== null || action === null) {
                if (syntaxRetries < MAX_SYNTAX_CORRECTIONS) {
                    syntaxRetries += 1;
                    recordLog({
                        requestId: activeRequestId,
                        contentDigest,
                        bytes: rawBytes.byteLength,
                        disposition: 'syntax_retry',
                        chargedMicroUsd,
                        reason: innerParseError ?? 'invalid frame',
                    });
                    messages.push({
                        role: 'user',
                        content: `Your previous frame was rejected (${innerParseError ?? 'invalid'}). No effect was executed. Emit one valid closed JSON action matching the schema.`,
                    });
                    continue;
                }

                const reason = innerParseError ?? 'invalid action frame';

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            // Authorize tickets, checks, read-only restrictions, and single context expansion BEFORE any effect!
            if ((request.readOnly === true || request.allowed === 'read-only') && action.tool === 'edit') {
                const reason = 'read-only task denied edit action';

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            if (action.tool === 'read' && scope.permittedTickets !== undefined && !scope.permittedTickets.has(action.ticket)) {
                const reason = `unauthorized read ticket "${action.ticket}"`;

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            if (action.tool === 'edit' && scope.permittedTickets !== undefined) {
                const prop = action.proposal;
                const ticketIds: string[] = [];

                if (typeof prop['ticket'] === 'string') ticketIds.push(prop['ticket']);
                if (Array.isArray(prop['files'])) {
                    for (const f of prop['files']) {
                        if (f !== null && typeof f === 'object' && typeof (f as Record<string, unknown>)['ticket'] === 'string') {
                            ticketIds.push((f as Record<string, unknown>)['ticket'] as string);
                        }
                    }
                }
                const unauth = ticketIds.find((t) => !scope.permittedTickets!.has(t));

                if (unauth !== undefined) {
                    const reason = `unauthorized edit ticket "${unauth}"`;

                    recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                    return { sessionId: scope.sessionId, output: null, error: reason };
                }
            }

            if (action.tool === 'run_check' && scope.permittedCheckIds !== undefined && !scope.permittedCheckIds.has(action.check_id)) {
                const reason = `unauthorized check_id "${action.check_id}"`;

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                return { sessionId: scope.sessionId, output: null, error: reason };
            }

            if (action.tool === 'need_context') {
                if (contextExpansions >= 1) {
                    const reason = 'only one bounded context expansion per locate/diagnose step is permitted';

                    recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                    return { sessionId: scope.sessionId, output: null, error: reason };
                }
                contextExpansions += 1;
            }

            const authorizeAndDispatchEffect = async (
                effectAction: EndpointToolAction,
            ): Promise<{ ok: true; result?: unknown } | { ok: false; error: string }> => {
                // DCG MEDIATION STRICTLY BEFORE EFFECT EXECUTION (shared by standalone AND embedded finish edits)!
                if (scope.resolveExecutableArgv !== undefined) {
                    const argv = scope.resolveExecutableArgv(effectAction);

                    if (argv !== null) {
                        const dcg = evaluateDcgMediation(argv, { dcgPath: scope.dcgPath });

                        if (!dcg.allowed) {
                            recordLog({
                                requestId: activeRequestId,
                                contentDigest,
                                bytes: rawBytes.byteLength,
                                disposition: 'dcg_denied',
                                chargedMicroUsd,
                                reason: dcg.reason,
                            });

                            return { ok: false, error: `DCG denied executable effect before dispatch: ${dcg.reason}` };
                        }
                    }
                }

                // Re-check cancellation fence immediately before dispatching any effect!
                if (request.signal?.aborted || scope.cancellation?.controller.isFenced(activeRequestId)) {
                    return { ok: false, error: 'action fenced after cancellation' };
                }

                if (scope.onAction === undefined) {
                    return { ok: true };
                }

                const res = await scope.onAction(effectAction);

                if (!res.ok) {
                    const reason = res.error ?? `tool ${effectAction.tool} failed`;

                    recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                    return { ok: false, error: reason };
                }

                return { ok: true, result: res.result };
            };

            // Handle `finish`: validate against schema, route any embedded edit delta through the SHARED authorized dispatcher!
            if (action.tool === 'finish') {
                if (!validateFinishSchema(action.output)) {
                    const reason = `finish output failed schema: ${describeSchemaErrors(validateFinishSchema.errors, (p) => p || 'output').join('; ')}`;

                    recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'rejected', chargedMicroUsd, reason });

                    return { sessionId: scope.sessionId, output: null, error: reason };
                }

                if (request.signal?.aborted || scope.cancellation?.controller.isFenced(activeRequestId)) {
                    return { sessionId: scope.sessionId, output: null, error: 'late finish fenced after cancellation' };
                }

                // If finish carries an effect-bearing edit delta (`proposal`), route it through the SAME DCG + fence + onAction dispatcher!
                const embeddedDelta = action.output['proposal'];

                if (embeddedDelta !== undefined && embeddedDelta !== null && typeof embeddedDelta === 'object' && !Array.isArray(embeddedDelta)) {
                    if (request.readOnly === true || request.allowed === 'read-only') {
                        return { sessionId: scope.sessionId, output: null, error: 'read-only task denied finish edit delta' };
                    }
                    const deltaRes = await authorizeAndDispatchEffect({ tool: 'edit', proposal: embeddedDelta as Record<string, unknown> });

                    if (!deltaRes.ok) {
                        return { sessionId: scope.sessionId, output: null, error: deltaRes.error };
                    }
                }

                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'ok', chargedMicroUsd });

                return { sessionId: scope.sessionId, output: action.output, error: null };
            }

            const dispatched = await authorizeAndDispatchEffect(action);

            if (!dispatched.ok) {
                return { sessionId: scope.sessionId, output: null, error: dispatched.error };
            }

            if (scope.onAction === undefined) {
                recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'ok', chargedMicroUsd });

                return { sessionId: scope.sessionId, output: action, error: null };
            }

            // Enforce 16-hit cap on `search` tool results before feeding back to the model!
            let sanitizedResult = dispatched.result ?? null;

            if (action.tool === 'search' && Array.isArray(sanitizedResult) && sanitizedResult.length > MAX_TOOL_SEARCH_HITS) {
                sanitizedResult = sanitizedResult.slice(0, MAX_TOOL_SEARCH_HITS);
            }

            recordLog({ requestId: activeRequestId, contentDigest, bytes: rawBytes.byteLength, disposition: 'ok', chargedMicroUsd });
            messages.push({
                role: 'user',
                content: JSON.stringify({ toolResult: action.tool, result: sanitizedResult }),
            });
        }
    } finally {
        if (gpuLease !== null && !holdLeaseForQuarantine) {
            gpuLease.release();
        }
    }
}

function parseDockerMemBytes(raw: string): number {
    const first = raw.split('/')[0]?.trim() ?? '';
    const match = /^([0-9]+(?:\.[0-9]+)?)\s*(B|KiB|MiB|GiB|TiB|kB|MB|GB|TB)?$/i.exec(first);

    if (match === null) return 0;

    const val = Number(match[1]);

    if (!Number.isFinite(val) || val < 0) return 0;

    const unit = (match[2] ?? 'B').toLowerCase();
    const scale: Record<string, number> = {
        b: 1,
        kb: 1000,
        kib: 1024,
        mb: 1000 ** 2,
        mib: 1024 ** 2,
        gb: 1000 ** 3,
        gib: 1024 ** 3,
        tb: 1000 ** 4,
        tib: 1024 ** 4,
    };

    return Math.floor(val * (scale[unit] ?? 1));
}

/**
 * Measures real active database / Lando memory demand in bytes across running Docker DB containers
 * and native PostgreSQL/MySQL/MariaDB processes (honoring `LAD_OUTSTANDING_DB_PEAK_BYTES` when
 * explicitly provided for deterministic host accounting) (PL-2 R-2).
 */
export function measureOutstandingDbPeakBytes(env: NodeJS.ProcessEnv = process.env): number {
    const explicit = env['LAD_OUTSTANDING_DB_PEAK_BYTES'];

    if (explicit !== undefined && explicit.trim() !== '') {
        const parsed = Number(explicit.trim());

        if (Number.isFinite(parsed) && parsed >= 0) {
            return Math.floor(parsed);
        }
    }

    let totalBytes = 0;

    // 1. Measure active Docker DB / Lando containers (`postgres`, `mysql`, `mariadb`, `lando`, `redis`).
    // Filter matching containers via fast `docker ps` first so hosts with zero DB containers skip
    // `docker stats`, and grant a full 5s deadline when DB containers ARE running so real memory
    // figures are never dropped by a 1.5s timeout!
    const dockerPs = spawnSync(
        'docker',
        ['ps', '--format', '{{.ID}}\t{{.Names}}'],
        { encoding: 'utf8', timeout: 2000 },
    );

    if (dockerPs.error === undefined && dockerPs.status === 0) {
        const dbContainerIds: string[] = [];

        for (const line of (dockerPs.stdout ?? '').split('\n')) {
            const trimmed = line.trim();

            if (trimmed === '') continue;
            const [id = '', name = ''] = trimmed.split('\t');

            if (id !== '' && /(?:postgres|pg|mysql|mariadb|lando|database|db|redis)/i.test(name)) {
                dbContainerIds.push(id);
            }
        }

        if (dbContainerIds.length > 0) {
            const dockerStats = spawnSync(
                'docker',
                ['stats', '--no-stream', '--format', '{{.Name}}\t{{.MemUsage}}', ...dbContainerIds],
                { encoding: 'utf8', timeout: 5000 },
            );

            if (dockerStats.error === undefined && dockerStats.status === 0) {
                for (const line of (dockerStats.stdout ?? '').split('\n')) {
                    const trimmed = line.trim();

                    if (trimmed === '') continue;
                    const [, mem = ''] = trimmed.split('\t');

                    totalBytes += parseDockerMemBytes(mem);
                }
            }
        }
    }

    // 2. Measure native host DB server processes (`postgres`, `mysqld`, `mariadbd`).
    const psOut = spawnSync('ps', ['-eo', 'comm=,rss='], { encoding: 'utf8', timeout: 1000 });

    if (psOut.error === undefined && psOut.status === 0) {
        for (const line of (psOut.stdout ?? '').split('\n')) {
            const m = /^\s*(\S+)\s+(\d+)\s*$/.exec(line);

            if (m !== null && /^(?:postgres|mysqld|mariadbd)$/i.test(m[1]!)) {
                const rssKiB = Number(m[2]);

                if (Number.isFinite(rssKiB) && rssKiB > 0) {
                    totalBytes += rssKiB * 1024;
                }
            }
        }
    }

    return totalBytes;
}

/**
 * Probes real local GPU, host RAM, and active DB/Lando memory telemetry via `nvidia-smi` +
 * `os.freemem()` + `measureOutstandingDbPeakBytes()` for Tier 2B workstation admission and VRAM
 * baseline checks (PL-2 R-1 / R-2). Returns `undefined` when no physical NVIDIA GPU telemetry is
 * available (causing Tier 2B admission to fail closed).
 */
export function probeLocalWorkstationSnapshot(env: NodeJS.ProcessEnv = process.env): {
    memorySnapshot: WorkstationMemorySnapshot;
    preLoadBaselineVramBytes: number;
} | undefined {
    const res = spawnSync(
        'nvidia-smi',
        ['--query-gpu=uuid,memory.free,memory.used', '--format=csv,noheader,nounits'],
        { encoding: 'utf8', timeout: 3000 },
    );

    if (res.error !== undefined || res.status !== 0) return undefined;

    const firstLine = (res.stdout ?? '').split('\n').map((l) => l.trim()).find((l) => l !== '');

    if (firstLine === undefined) return undefined;

    const parts = firstLine.split(',').map((p) => p.trim());

    if (parts.length < 3) return undefined;

    const gpuUuid = parts[0]!;
    const freeMiB = Number(parts[1]);
    const usedMiB = Number(parts[2]);

    if (gpuUuid === '' || !Number.isFinite(freeMiB) || freeMiB < 0 || !Number.isFinite(usedMiB) || usedMiB < 0) {
        return undefined;
    }

    const MIB = 1024 * 1024;

    return {
        memorySnapshot: {
            gpuUuid,
            freeVramBytes: Math.floor(freeMiB * MIB),
            availableHostBytes: freemem(),
            outstandingDbPeakBytes: measureOutstandingDbPeakBytes(env),
        },
        preLoadBaselineVramBytes: Math.floor(usedMiB * MIB),
    };
}

/** Maps a punch-list task mode to its canonical endpoint qualification role/phase matching `phaseContractForTask` (PL-2 R-1). */
export function modeToEndpointPhase(mode: string): string {
    switch (mode) {
        case 'AUDIT':
        case 'CLOSING_AUDIT':
        case 'AUDIT_BRIEF':
            return 'audit';
        case 'REMEDIATION':
            return 'remediate';
        case 'NOTES_REVIEW':
            return 'notesReview';
        default:
            return 'edit';
    }
}

/**
 * Executes a bounded, read-only literal search strictly contained inside `workspaceRoot`, skipping
 * `.git`, `node_modules`, symlinks escaping `workspaceRoot`, and binary/oversized files (PL-2 R-1).
 * A nonexistent relative `scopeId` returns `[]` and NEVER silently widens to `workspaceRoot`.
 */
export function executeBoundedLiteralSearch(
    workspaceRoot: string,
    scopeId: string,
    literal: string,
    maxHits = MAX_TOOL_SEARCH_HITS,
): { path: string; line: number; excerpt: string }[] {
    if (literal === '' || Buffer.byteLength(literal, 'utf8') > MAX_TOOL_SEARCH_LITERAL_BYTES) {
        return [];
    }

    let rootReal: string;

    try {
        rootReal = realpathSync(workspaceRoot);
    } catch {
        return [];
    }

    const cleanScope = scopeId.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    let startDir = rootReal;

    if (cleanScope !== '' && cleanScope !== '.') {
        if (cleanScope.startsWith('/') || cleanScope.split('/').includes('..')) {
            return [];
        }
        const candidate = resolve(rootReal, cleanScope);

        if (!existsSync(candidate)) {
            return [];
        }
        let candidateReal: string;

        try {
            candidateReal = realpathSync(candidate);
        } catch {
            return [];
        }

        if (candidateReal !== rootReal && !candidateReal.startsWith(`${rootReal}/`)) {
            return [];
        }
        startDir = candidateReal;
    }
    const hits: { path: string; line: number; excerpt: string }[] = [];
    const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', '.ladstack']);

    const scanFile = (filePath: string): void => {
        if (hits.length >= maxHits) return;

        try {
            const st = lstatSync(filePath);

            if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) return;
            const real = realpathSync(filePath);

            if (real !== rootReal && !real.startsWith(`${rootReal}/`)) return;

            const buf = readFileSync(real);

            if (buf.includes(0)) return;
            const text = buf.toString('utf8');
            const lines = text.split('\n');
            const rel = relative(rootReal, real).replaceAll('\\', '/');

            for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
                if (lines[i]!.includes(literal)) {
                    hits.push({ path: rel, line: i + 1, excerpt: lines[i]!.slice(0, 200) });
                }
            }
        } catch {
            // Skip unreadable entries safely.
        }
    };

    const walk = (dirPath: string): void => {
        if (hits.length >= maxHits) return;

        let st;

        try {
            st = lstatSync(dirPath);
        } catch {
            return;
        }

        if (st.isSymbolicLink()) return;
        if (st.isFile()) {
            scanFile(dirPath);

            return;
        }
        if (!st.isDirectory()) return;

        let entries: string[];

        try {
            entries = readdirSync(dirPath).sort();
        } catch {
            return;
        }

        for (const name of entries) {
            if (hits.length >= maxHits) break;
            if (SKIP_DIRS.has(name)) continue;

            const full = join(dirPath, name);

            try {
                const est = lstatSync(full);

                if (est.isSymbolicLink()) continue;
                if (est.isDirectory()) walk(full);
                else if (est.isFile()) scanFile(full);
            } catch {
                // Skip unreadable entries.
            }
        }
    };

    walk(startDir);

    return hits;
}

function probeHttpDirect(
    url: URL,
    options: { method: 'GET' | 'POST'; body?: string; headers?: Record<string, string>; timeoutMs?: number },
): Promise<{ ok: true; status: number; text: string } | { ok: false; code: string; message: string }> {
    const transport = url.protocol === 'https:' ? https : http;
    const timeoutMs = options.timeoutMs ?? 1000;

    return new Promise((resolveReq) => {
        let settled = false;
        const finish = (val: { ok: true; status: number; text: string } | { ok: false; code: string; message: string }): void => {
            if (settled) return;
            settled = true;
            resolveReq(val);
        };
        const baseHeaders: Record<string, string> = { ...(options.headers ?? {}) };

        if (options.body !== undefined) {
            baseHeaders['content-type'] = 'application/json';
            baseHeaders['content-length'] = String(Buffer.byteLength(options.body, 'utf8'));
        }
        const req = transport.request(
            {
                protocol: url.protocol,
                hostname: url.hostname,
                port: url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port),
                path: `${url.pathname}${url.search}`,
                method: options.method,
                agent: false,
                timeout: timeoutMs,
                headers: baseHeaders,
            },
            (res) => {
                const chunks: Buffer[] = [];
                let total = 0;

                res.on('data', (c: Buffer) => {
                    total += c.byteLength;
                    if (total <= 64 * 1024) chunks.push(c);
                });
                res.on('end', () => {
                    finish({ ok: true, status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') });
                });
                res.on('error', (err: NodeJS.ErrnoException) => {
                    finish({ ok: false, code: err.code ?? 'RESPONSE_ERROR', message: err.message });
                });
            },
        );

        req.on('timeout', () => {
            req.destroy();
            finish({ ok: false, code: 'ETIMEDOUT', message: 'status probe timed out' });
        });
        req.on('error', (err: NodeJS.ErrnoException) => {
            finish({ ok: false, code: err.code ?? 'REQUEST_ERROR', message: err.message });
        });

        if (options.body !== undefined) {
            req.write(options.body);
        }
        req.end();
    });
}

/**
 * Creates a real HTTP cancellation adapter for open-weights endpoints (PL-2 R-2):
 * - `stopRequest` issues a bounded direct `POST /v1/cancel` to the bound origin.
 * - `probeStatus` queries `/slots` (llama-server standard) or `/health` directly, handles
 *   genuinely exited loopback backends (`ECONNREFUSED`), and attaches live GPU VRAM telemetry
 *   for Tier 2B so `CancellationController.cancelAndVerify` can genuinely verify a stopped worker
 *   while still failing closed on active, hung, or ambiguous backends!
 */
export function createDefaultCancellationAdapter(options: {
    binding: EndpointBinding;
    tier?: '2A' | '2B';
    probeLocal?: () => ReturnType<typeof probeLocalWorkstationSnapshot>;
    env?: NodeJS.ProcessEnv;
}): CancellationAdapter {
    const probeLocal = options.probeLocal ?? probeLocalWorkstationSnapshot;
    const env = options.env ?? process.env;
    const authHeaders = (): Record<string, string> => {
        if (options.binding.credentialEnv === null) return {};
        const token = env[options.binding.credentialEnv];

        return token !== undefined && token !== '' ? { authorization: `Bearer ${token}` } : {};
    };

    return {
        stopRequest: async (requestId: string): Promise<void> => {
            try {
                const cancelUrl = new URL('/v1/cancel', options.binding.origin);

                await probeHttpDirect(cancelUrl, {
                    method: 'POST',
                    body: JSON.stringify({ request_id: requestId }),
                    headers: authHeaders(),
                    timeoutMs: 1000,
                });
            } catch {
                // Best-effort explicit stop; probeStatus confirms whether backend actually stopped.
            }
        },
        probeStatus: async (requestId: string) => {
            const live = options.tier === '2B' ? probeLocal() : undefined;
            const vramField = live === undefined ? {} : { observedVramBytes: live.preLoadBaselineVramBytes };

            const parseStatusBody = (text: string): { terminal: boolean; activeSlots: number; decodeCountersStopped: boolean } | null => {
                try {
                    const parsed = JSON.parse(text) as unknown;

                    // Standard llama-server `/slots` JSON array: require a non-empty array where EVERY
                    // slot explicitly carries a boolean `is_processing` field (never confirm on ambiguous rows!).
                    if (Array.isArray(parsed)) {
                        if (
                            parsed.length === 0
                            || !parsed.every((slot) => slot !== null && typeof slot === 'object' && typeof (slot as Record<string, unknown>)['is_processing'] === 'boolean')
                        ) {
                            return null;
                        }
                        const active = parsed.filter((slot) => (slot as Record<string, unknown>)['is_processing'] === true).length;

                        return { terminal: active === 0, activeSlots: active, decodeCountersStopped: active === 0 };
                    }

                    if (parsed !== null && typeof parsed === 'object') {
                        const obj = parsed as Record<string, unknown>;

                        if (typeof obj['terminal'] === 'boolean' && typeof obj['activeSlots'] === 'number' && typeof obj['decodeCountersStopped'] === 'boolean') {
                            return {
                                terminal: obj['terminal'],
                                activeSlots: obj['activeSlots'],
                                decodeCountersStopped: obj['decodeCountersStopped'],
                            };
                        }

                        if (typeof obj['slots_processing'] === 'number' && Number.isFinite(obj['slots_processing'])) {
                            const active = Math.max(0, Math.floor(obj['slots_processing']));

                            return { terminal: active === 0, activeSlots: active, decodeCountersStopped: active === 0 };
                        }

                        if (obj['status'] === 'idle' || obj['status'] === 'stopped') {
                            return { terminal: true, activeSlots: 0, decodeCountersStopped: true };
                        }
                    }
                } catch {
                    // Malformed JSON fails closed below.
                }

                return null;
            };

            try {
                const headers = authHeaders();
                const slotsUrl = new URL(`/slots?request_id=${encodeURIComponent(requestId)}`, options.binding.origin);
                const slotsRes = await probeHttpDirect(slotsUrl, { method: 'GET', headers, timeoutMs: 1000 });

                if (!slotsRes.ok) {
                    // Loopback backend genuinely exited (connection refused) -> worker process is stopped;
                    // Tier 2B still checks `observedVramBytes <= preLoadBaselineVramBytes + tolerance`!
                    if (slotsRes.code === 'ECONNREFUSED') {
                        return { terminal: true, activeSlots: 0, decodeCountersStopped: true, ...vramField };
                    }

                    return { terminal: false, activeSlots: 1, decodeCountersStopped: false, ...vramField };
                }

                if (slotsRes.status >= 200 && slotsRes.status < 300) {
                    const parsed = parseStatusBody(slotsRes.text);

                    if (parsed !== null) {
                        return { ...parsed, ...vramField };
                    }
                }

                if (slotsRes.status === 404) {
                    const healthUrl = new URL('/health', options.binding.origin);
                    const healthRes = await probeHttpDirect(healthUrl, { method: 'GET', headers, timeoutMs: 1000 });

                    if (healthRes.ok && healthRes.status >= 200 && healthRes.status < 300) {
                        const parsed = parseStatusBody(healthRes.text);

                        if (parsed !== null) {
                            return { ...parsed, ...vramField };
                        }
                    }
                }
            } catch {
                // Any unexpected probe error fails closed.
            }

            return { terminal: false, activeSlots: 1, decodeCountersStopped: false, ...vramField };
        },
    };
}

/**
 * Builds the default CLI `EndpointScope` factory for `lad run`, `lad resume`, `lad extend`, and
 * `lad bench` so qualified endpoint profiles dispatch through the real bounded broker transport
 * with durable per-run budget accounting, request-ID replay guard, enforced qualification roles,
 * bounded read-only action handling, real GPU/DB workstation telemetry, and real cancellation
 * verification (PL-2 R-1 / R-2).
 */
export function createDefaultEndpointScopeFactory(options: {
    runId: string;
    openWeights: OpenWeightsConfig;
    storeDirectory?: string;
    workspaceRoot?: string;
}): (input: {
    profile: Profile;
    binding: EndpointBinding;
    qualification: QualificationRecord;
    run: { id: string };
    task: { id: string; mode: string };
    taskRun: { sessionId: string | null; attempt?: number; turns: number };
    occurrence: number;
    cwd?: string;
}) => EndpointScope {
    const budgetStatePath = options.storeDirectory === undefined
        ? undefined
        : join(options.storeDirectory, 'endpoint-budget.json');
    const budget = new EndpointBudgetLedger(
        options.openWeights,
        Date.now(),
        budgetStatePath === undefined ? {} : { statePath: budgetStatePath },
    );
    const seenRequestIds = budget.createPersistentSeenRequestIds();
    const cancellationController = new CancellationController();
    const auditLog: EndpointAuditLogEntry[] = [];

    return ({ profile, binding, qualification, run, task, taskRun, occurrence, cwd }): EndpointScope => {
        const attemptNum = Math.max(1, taskRun.attempt ?? 1);
        const sessionId = taskRun.sessionId ?? `ep-${run.id}-${task.id}-a${attemptNum}`;
        const localProbe = profile.tier === '2B' ? probeLocalWorkstationSnapshot() : undefined;
        const workerId = `${profile.binding ?? profile.id}:${qualification.deploymentDigest.slice(0, 12)}`;
        const actionRoot = cwd ?? options.workspaceRoot ?? process.cwd();

        return {
            attempt: [options.runId, occurrence, task.id, attemptNum],
            epoch: Math.max(1, taskRun.turns + 1),
            sessionId,
            ...(taskRun.sessionId === null ? {} : { expectedSessionId: taskRun.sessionId }),
            phase: modeToEndpointPhase(task.mode),
            bindingName: profile.binding ?? profile.id,
            binding,
            openWeights: options.openWeights,
            qualification,
            budget,
            seenRequestIds,
            auditLog,
            ...(localProbe === undefined ? {} : { localWorkstation: localProbe }),
            cancellation: {
                controller: cancellationController,
                workerId,
                adapter: createDefaultCancellationAdapter({ binding, tier: profile.tier }),
            },
            onAction: async (action) => {
                if (action.tool === 'search') {
                    const normScope = action.scopeId.trim().replaceAll('\\', '/').replace(/^\.\//, '');

                    if (normScope.startsWith('/') || normScope.split('/').includes('..')) {
                        return { ok: false, error: `search.scopeId "${action.scopeId}" escapes workspace root` };
                    }

                    if (normScope !== '' && normScope !== '.') {
                        const rootReal = realpathSync(actionRoot);
                        const candidate = resolve(rootReal, normScope);

                        if (!existsSync(candidate)) {
                            return { ok: false, error: `search.scopeId "${action.scopeId}" does not exist inside workspace` };
                        }

                        const candidateReal = realpathSync(candidate);

                        if (candidateReal !== rootReal && !candidateReal.startsWith(`${rootReal}/`)) {
                            return { ok: false, error: `search.scopeId "${action.scopeId}" escapes workspace root` };
                        }
                    }

                    const hits = executeBoundedLiteralSearch(actionRoot, normScope, action.literal, MAX_TOOL_SEARCH_HITS);

                    return { ok: true, result: hits };
                }

                if (action.tool === 'need_context') {
                    const hits = executeBoundedLiteralSearch(actionRoot, '', action.symbol, MAX_TOOL_SEARCH_HITS);

                    return { ok: true, result: { symbol: action.symbol, relation: action.relation, hits } };
                }

                if (action.tool === 'read') {
                    return { ok: false, error: `unregistered read ticket "${action.ticket}" in default CLI endpoint scope` };
                }

                if (action.tool === 'edit') {
                    return { ok: false, error: 'direct endpoint edit requires a bound PrivateEditExecutor with registered tickets' };
                }

                if (action.tool === 'run_check') {
                    return { ok: false, error: `check_id "${action.check_id}" is not bound in default CLI endpoint scope` };
                }

                return { ok: true };
            },
        };
    };
}

/** Factory binding an `EndpointScope` to a standard `Driver` for `runTask` dispatch (PL-2 R-1). */
export function createEndpointDriver(scope: EndpointScope): Driver {
    return {
        canEnforceReadOnly: true,
        turn: (request: TurnRequest): Promise<TurnOutcome> => runEndpointTurn(scope, request),
    };
}

/**
 * Registered endpoint driver entry point used by `runTask`: dispatches via the bound
 * `request.endpointScope` prepared from the qualified repository binding (PL-2 R-1).
 */
export const endpointDriver: Driver = {
    canEnforceReadOnly: true,
    async turn(request: TurnRequest): Promise<TurnOutcome> {
        if (request.endpointScope !== undefined && request.endpointScope !== null && typeof request.endpointScope === 'object') {
            return runEndpointTurn(request.endpointScope as EndpointScope, request);
        }

        return {
            sessionId: request.sessionId,
            output: null,
            error: `endpoint profile "${request.profile.id}" requires a bound EndpointScope (via RunContext.endpointScopeFactory or createEndpointDriver)`,
        };
    },
};
