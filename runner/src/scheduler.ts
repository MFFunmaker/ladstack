import { accessSync, constants as fsConstants, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digestOfJson, sha256Hex } from './kernel.ts';
import type { Digest } from './kernel.ts';
import { acquireFileLock } from './ownership.ts';
import type { FileLock } from './ownership.ts';

const MIB = 1024 * 1024;

export interface WorkstationMemorySnapshot {
    /** Physical GPU UUID (e.g. `GPU-xxxxxxxx-xxxx-...`), required to key the machine-wide local lease. */
    gpuUuid: string;
    freeVramBytes: number;
    availableHostBytes: number;
    outstandingDbPeakBytes: number;
}

export interface LocalAdmissionRequest {
    incrementalPeakVramBytes: number;
    incrementalPeakHostBytes: number;
    gpuReserveMiB: number;
    hostReserveMiB: number;
}

export type WorkstationAdmissionDecision =
    | {
        admitted: true;
        vramHeadroomBytes: number;
        hostHeadroomBytes: number;
    }
    | {
        admitted: false;
        serializeWithDb: boolean;
        reason: string;
    };

/**
 * Evaluates byte-exact workstation GPU VRAM and host RAM admission (PL-2 R-2):
 * - Free VRAM must cover incremental peak (weights + quantization + KV + scratch + graph + allocator) + GPU reserve.
 * - Available host RAM must cover incremental host peak + outstanding DB/Lando peak + host reserve.
 * If host RAM fails only because of `outstandingDbPeakBytes`, signals `serializeWithDb: true`.
 */
export function admitWorkstationMemory(
    snapshot: WorkstationMemorySnapshot,
    request: LocalAdmissionRequest,
): WorkstationAdmissionDecision {
    if (snapshot.gpuUuid.trim() === '') {
        return { admitted: false, serializeWithDb: false, reason: 'missing physical GPU UUID' };
    }

    const numericFields = [
        snapshot.freeVramBytes,
        snapshot.availableHostBytes,
        snapshot.outstandingDbPeakBytes,
        request.incrementalPeakVramBytes,
        request.incrementalPeakHostBytes,
        request.gpuReserveMiB,
        request.hostReserveMiB,
    ];

    if (!numericFields.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) {
        return { admitted: false, serializeWithDb: false, reason: 'invalid negative or non-finite memory measurement' };
    }

    const gpuReserveBytes = request.gpuReserveMiB * MIB;
    const hostReserveBytes = request.hostReserveMiB * MIB;
    const requiredVram = request.incrementalPeakVramBytes + gpuReserveBytes;
    const requiredHostWithDb = request.incrementalPeakHostBytes + snapshot.outstandingDbPeakBytes + hostReserveBytes;
    const requiredHostAlone = request.incrementalPeakHostBytes + hostReserveBytes;

    if (snapshot.freeVramBytes < requiredVram) {
        return {
            admitted: false,
            serializeWithDb: false,
            reason: `insufficient GPU VRAM: free ${snapshot.freeVramBytes} bytes < required ${requiredVram} bytes`,
        };
    }

    if (snapshot.availableHostBytes < requiredHostWithDb) {
        const fitsWithoutDb = snapshot.outstandingDbPeakBytes > 0 && snapshot.availableHostBytes >= requiredHostAlone;

        return {
            admitted: false,
            serializeWithDb: fitsWithoutDb,
            reason: fitsWithoutDb
                ? `host RAM envelope exceeded with active DB (${snapshot.availableHostBytes} < ${requiredHostWithDb}); serialize local inference with PostgreSQL/Lando`
                : `insufficient host RAM: available ${snapshot.availableHostBytes} bytes < required ${requiredHostWithDb} bytes`,
        };
    }

    return {
        admitted: true,
        vramHeadroomBytes: snapshot.freeVramBytes - requiredVram,
        hostHeadroomBytes: snapshot.availableHostBytes - requiredHostWithDb,
    };
}

/** Resolves a canonical machine-wide GPU lock directory (independent of per-process TMPDIR). */
function defaultMachineGpuLockDir(): string {
    for (const candidate of ['/run/lock/ladstack-gpu', '/var/lock/ladstack-gpu', '/tmp/ladstack-gpu-leases']) {
        try {
            mkdirSync(candidate, { recursive: true, mode: 0o1777 });
            accessSync(candidate, fsConstants.R_OK | fsConstants.W_OK);

            return candidate;
        } catch {
            // Fall through to next machine-wide directory.
        }
    }

    return join('/tmp', 'ladstack-gpu-leases');
}

/**
 * Machine-wide kernel `flock` lease keyed by SHA-256 of the canonical physical GPU UUID
 * (so distinct UUID strings can NEVER collide), allowing at most ONE local inference job
 * at a time (covering load, active decode, cancellation, and orphan recovery) (PL-2 R-2).
 */
export class GpuSlotLease {
    readonly gpuUuid: string;
    readonly lockPath: string;
    private readonly lock: FileLock;
    private released = false;

    private constructor(gpuUuid: string, lockPath: string, lock: FileLock) {
        this.gpuUuid = gpuUuid;
        this.lockPath = lockPath;
        this.lock = lock;
    }

    static acquire(
        gpuUuid: string,
        options: { leaseDir?: string; waitMs?: number } = {},
    ): GpuSlotLease | null {
        const clean = gpuUuid.trim();

        if (clean === '') {
            throw new Error('GpuSlotLease requires a non-blank physical GPU UUID');
        }

        const dir = options.leaseDir ?? defaultMachineGpuLockDir();

        mkdirSync(dir, { recursive: true });
        const uuidHash = sha256Hex(clean);
        const lockPath = join(dir, `gpu-${uuidHash}.lock`);
        const lock = acquireFileLock(lockPath, { waitMs: options.waitMs ?? 0 });

        if (lock === null) {
            return null;
        }

        return new GpuSlotLease(clean, lockPath, lock);
    }

    get isHeld(): boolean {
        return !this.released;
    }

    release(): void {
        if (this.released) return;
        this.released = true;
        this.lock.release();
    }
}

export interface BackendCancelStatus {
    /** True only when the backend confirms the request reached a terminal state (stopped/cancelled/completed). */
    terminal: boolean;
    /** Number of currently active decode slots reported by backend status (must be 0). */
    activeSlots: number;
    /** True when backend decode counters have stopped incrementing across status checks. */
    decodeCountersStopped: boolean;
    /** Observed GPU VRAM bytes after abort; REQUIRED when `preLoadBaselineVramBytes` is supplied! */
    observedVramBytes?: number;
}

export interface CancellationAdapter {
    /** Sends authenticated backend stop/abort for `requestId`. */
    stopRequest(requestId: string): Promise<void>;
    /** Probes backend active/status endpoint (or worker supervisor) for terminal state & counters. */
    probeStatus(requestId: string): Promise<BackendCancelStatus>;
    /** Optional worker unload/kill escalation when soft stop does not confirm within target window. */
    unloadWorker?(): Promise<void>;
}

export interface CancellationOutcome {
    confirmed: boolean;
    quarantined: boolean;
    retainChargeReservation: boolean;
    fenced: boolean;
    elapsedMs: number;
    reason: string;
}

async function withCallDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    if (timeoutMs <= 0) {
        throw new Error('cancellation call deadline exceeded');
    }

    let timer: ReturnType<typeof setTimeout> | null = null;

    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`cancellation adapter call timed out after ${timeoutMs}ms`)), timeoutMs);
                timer.unref();
            }),
        ]);
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

/**
 * Enforces the Wave 2 verified cancellation protocol (PL-2 R-2):
 * 1. Immediately fences effects so late replies cannot mutate private candidate state.
 * 2. Sends backend stop and polls for terminal state + zero active slots + stopped decode counters
 *    + REQUIRED VRAM release observation when `preLoadBaselineVramBytes` is specified, bounding every
 *    individual adapter call by the remaining deadline.
 * 3. A disconnected HTTP client NEVER proves cancellation; if confirmation fails, the worker is
 *    quarantined and its charge reservation is retained!
 */
export class CancellationController {
    private fencedRequests = new Set<string>();
    private quarantinedWorkers = new Set<string>();

    isFenced(requestId: string): boolean {
        return this.fencedRequests.has(requestId);
    }

    isQuarantined(workerId: string): boolean {
        return this.quarantinedWorkers.has(workerId);
    }

    fence(requestId: string): void {
        this.fencedRequests.add(requestId);
    }

    confirmQuiescence(workerId: string): void {
        this.quarantinedWorkers.delete(workerId);
    }

    async cancelAndVerify(input: {
        workerId: string;
        requestId: string;
        adapter: CancellationAdapter;
        maxConfirmMs?: number;
        pollIntervalMs?: number;
        preLoadBaselineVramBytes?: number;
        vramToleranceBytes?: number;
    }): Promise<CancellationOutcome> {
        const started = performance.now();
        const maxConfirmMs = input.maxConfirmMs ?? 2000;
        const pollMs = input.pollIntervalMs ?? 50;
        const vramTolerance = input.vramToleranceBytes ?? 128 * MIB;
        const remainingMs = (): number => Math.max(0, maxConfirmMs - (performance.now() - started));

        this.fence(input.requestId);

        try {
            await withCallDeadline(input.adapter.stopRequest(input.requestId), Math.min(remainingMs(), Math.max(100, Math.floor(maxConfirmMs / 2))));
        } catch {
            // Continue into status verification & unload escalation within remaining deadline.
        }

        let unloaded = false;
        let lastStatus: BackendCancelStatus | null = null;

        while (remainingMs() > 0) {
            const callBudget = Math.min(remainingMs(), Math.max(50, Math.floor(maxConfirmMs / 2)));

            try {
                lastStatus = await withCallDeadline(input.adapter.probeStatus(input.requestId), callBudget);
            } catch {
                lastStatus = null;
            }

            // PL-2 R-2: Cancellation NEVER confirms without BOTH a finite non-negative pre-load VRAM baseline
            // AND a measured observedVramBytes within tolerance!
            const hasValidBaseline = input.preLoadBaselineVramBytes !== undefined
                && Number.isFinite(input.preLoadBaselineVramBytes)
                && input.preLoadBaselineVramBytes >= 0;
            const vramOk = hasValidBaseline
                && lastStatus?.observedVramBytes !== undefined
                && Number.isFinite(lastStatus.observedVramBytes)
                && lastStatus.observedVramBytes >= 0
                && lastStatus.observedVramBytes <= input.preLoadBaselineVramBytes! + vramTolerance;

            if (
                lastStatus !== null
                && lastStatus.terminal
                && lastStatus.activeSlots === 0
                && lastStatus.decodeCountersStopped
                && vramOk
            ) {
                return {
                    confirmed: true,
                    quarantined: false,
                    retainChargeReservation: false,
                    fenced: true,
                    elapsedMs: performance.now() - started,
                    reason: 'cancellation confirmed: terminal state, zero active slots, stopped decode counters, and VRAM baseline verified',
                };
            }

            if (!unloaded && input.adapter.unloadWorker !== undefined && performance.now() - started >= maxConfirmMs / 2 && remainingMs() > 0) {
                unloaded = true;
                try {
                    await withCallDeadline(input.adapter.unloadWorker(), remainingMs());
                } catch {
                    // Status probe will confirm whether unload succeeded.
                }
            }

            const sleepFor = Math.min(pollMs, remainingMs());

            if (sleepFor <= 0) break;
            await new Promise((res) => setTimeout(res, sleepFor));
        }

        this.quarantinedWorkers.add(input.workerId);

        return {
            confirmed: false,
            quarantined: true,
            retainChargeReservation: true,
            fenced: true,
            elapsedMs: performance.now() - started,
            reason: `unconfirmed cancellation after ${maxConfirmMs}ms (terminal=${lastStatus?.terminal ?? false}, activeSlots=${lastStatus?.activeSlots ?? 'unknown'}, decodeStopped=${lastStatus?.decodeCountersStopped ?? false}, observedVram=${lastStatus?.observedVramBytes ?? 'missing'}); worker "${input.workerId}" quarantined and charge reservation retained`,
        };
    }
}

// ============================================================================
// Byte-Stable Prompt Prefix & 75%-Threshold Deterministic Context Compaction
// ============================================================================

export interface PrefixKeyInputs {
    modelBuild: string;
    tokenizerDigest: Digest;
    chatTemplateDigest: Digest;
    toolsDigest: Digest;
    grammarDigest: Digest;
    backendSettingsDigest: Digest;
    visibilityNamespace: string;
}

export interface StablePromptParts {
    securityPolicy: string;
    toolVocabulary: string;
    phaseGrammar: string;
    frozenContract: string;
    sourceTickets: readonly { id: string; content: string; optional?: boolean }[];
    deltaRequest: string;
}

function normalizeLf(text: string): string {
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function containsEphemeralPrefixData(text: string): boolean {
    if (/(?:\b20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\b)/.test(text)) return true;
    if (/(?:^|[\s"'`=:(])\/(?:tmp|var\/tmp|private\/tmp)\/[^\s"'`]+/.test(text)) return true;

    const sysTmp = tmpdir().replace(/\/+$/, '');

    if (sysTmp !== '' && text.includes(`${sysTmp}/`)) return true;

    return false;
}

/**
 * Builds canonical UTF-8/LF messages in fixed reusable prefix order (PL-2 R-2):
 * 1. Security namespace & profile policy
 * 2. Fixed tool vocabulary
 * 3. Applicable phase grammar
 * 4. Frozen contract
 * 5. Authorized source tickets
 * 6. Prediction/observation delta & request
 *
 * Rejects timestamps or temporary session paths anywhere in the static prefix so KV prefix caching stays byte-stable.
 */
export function buildByteStablePrefix(
    keyInputs: PrefixKeyInputs,
    parts: StablePromptParts,
): {
    prefixKey: Digest;
    staticPrefix: string;
    staticPrefixDigest: Digest;
    messages: { role: 'system' | 'user'; content: string }[];
} {
    const staticSegments = [
        normalizeLf(parts.securityPolicy),
        normalizeLf(parts.toolVocabulary),
        normalizeLf(parts.phaseGrammar),
        normalizeLf(parts.frozenContract),
    ];

    for (const seg of staticSegments) {
        if (containsEphemeralPrefixData(seg)) {
            throw new Error('byte-stable static prefix must not contain timestamps or ephemeral /tmp paths');
        }
    }

    const staticPrefix = staticSegments.join('\n\n---\n\n');
    const ticketBlock = parts.sourceTickets
        .map((t) => `[TICKET ${t.id}]\n${normalizeLf(t.content)}`)
        .join('\n\n');
    const userBody = [ticketBlock, normalizeLf(parts.deltaRequest)].filter((s) => s.length > 0).join('\n\n---\n\n');

    return {
        prefixKey: digestOfJson({
            version: 1,
            modelBuild: keyInputs.modelBuild,
            tokenizerDigest: keyInputs.tokenizerDigest,
            chatTemplateDigest: keyInputs.chatTemplateDigest,
            toolsDigest: keyInputs.toolsDigest,
            grammarDigest: keyInputs.grammarDigest,
            backendSettingsDigest: keyInputs.backendSettingsDigest,
            visibilityNamespace: keyInputs.visibilityNamespace,
        }),
        staticPrefix,
        staticPrefixDigest: sha256Hex(Buffer.from(staticPrefix, 'utf8')),
        messages: [
            { role: 'system', content: staticPrefix },
            { role: 'user', content: userBody },
        ],
    };
}

/**
 * Rebuilds prompt parts deterministically AT OR ABOVE 75% of usable context (`est >= thresholdTokens`)
 * after reserving `reserveOutputTokens`, evicting optional tickets in deterministic reverse order
 * while retaining required obligations, tickets, decisions, failures, and budgets (PL-2 R-2).
 */
export function compactContextAtThreshold(
    parts: StablePromptParts,
    options: {
        maxContextTokens: number;
        reserveOutputTokens: number;
        estimateTokens?: (text: string) => number;
    },
): { compacted: boolean; parts: StablePromptParts; evictedTicketIds: string[]; estimatedTokens: number; thresholdTokens: number } {
    const estimate = options.estimateTokens ?? ((text: string) => Math.ceil(Buffer.byteLength(text, 'utf8') / 4));
    const usable = Math.max(0, options.maxContextTokens - options.reserveOutputTokens);
    const thresholdTokens = Math.floor(usable * 0.75);
    const measure = (p: StablePromptParts): number => estimate(
        [
            p.securityPolicy,
            p.toolVocabulary,
            p.phaseGrammar,
            p.frozenContract,
            ...p.sourceTickets.map((t) => `${t.id}\n${t.content}`),
            p.deltaRequest,
        ].join('\n'),
    );

    const current = { ...parts, sourceTickets: [...parts.sourceTickets] };
    let est = measure(current);
    const evictedTicketIds: string[] = [];

    // Trigger AT 75% (`est >= thresholdTokens`), evicting optional tickets until strictly below threshold.
    if (est < thresholdTokens) {
        return { compacted: false, parts: current, evictedTicketIds, estimatedTokens: est, thresholdTokens };
    }

    for (let i = current.sourceTickets.length - 1; i >= 0 && est >= thresholdTokens; i -= 1) {
        if (current.sourceTickets[i]!.optional === true) {
            const [removed] = current.sourceTickets.splice(i, 1);

            evictedTicketIds.push(removed!.id);
            est = measure(current);
        }
    }

    return {
        compacted: evictedTicketIds.length > 0,
        parts: current,
        evictedTicketIds,
        estimatedTokens: est,
        thresholdTokens,
    };
}
