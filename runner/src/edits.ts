import { createHash } from 'node:crypto';
import {
    closeSync,
    constants,
    existsSync,
    ftruncateSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    realpathSync,
    writeSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { digestOfJson, sha256Hex } from './kernel.ts';
import type { AttemptKey, Digest, Oid } from './kernel.ts';
import { atomicWriteFile, withFileLock } from './ownership.ts';

export const MAX_WHOLE_FILE_EDIT_BYTES = 32 * 1024;
export const MAX_HOSTED_PATCH_FILES = 3;
export const MAX_HOSTED_PATCH_HUNKS = 8;
export const MAX_HOSTED_PATCH_BYTES = 64 * 1024;

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export type Span = readonly [startByte: number, endByteExclusive: number];

export interface Preimage {
    ticket: string;
    blobSha: Oid;
}

export type LocalEdit = Preimage & (
    | { kind: 'span'; span: Span; old: string; replacement: string }
    | { kind: 'anchor'; before: string; old: string; after: string; replacement: string }
    | { kind: 'member' | 'file'; replacement: string }
);

export interface HostedEdit {
    kind: 'patch';
    files: readonly Preimage[];
    unifiedDiff: string;
}

export type EditProposal = LocalEdit | HostedEdit;

export type EffectKey = readonly [
    attempt: AttemptKey,
    candidate: number,
    epoch: number,
    ordinal: number,
];

export interface RegisteredTicket {
    ticket: string;
    /** Workspace-relative POSIX path of the tracked regular file. */
    path: string;
    /** Exact expected Git blob SHA-1 of the tracked file at ticket issuance. */
    blobSha: Oid;
    /** Authorized byte span (e.g. member span) for local edits. */
    authorizedSpan: Span;
    /** Whether the model completed a full read of the authorized member. */
    completeMemberRead?: boolean;
    /** Whether the model completed a full read of the entire file. */
    completeFileRead?: boolean;
    /** Qualified symbol name (for diagnostic feedback on ambiguous anchors). */
    qualifiedSymbol?: string;
    /** Optional candidate members in the file for ambiguous-anchor diagnostics. */
    candidateMembers?: readonly { qualifiedSymbol: string; span: Span }[];
    /** REQUIRED parser validation hook for whole-member replacement (`kind: 'member'`). */
    verifyReparse?: (newContent: string) => { ok: boolean; error?: string };
}

export interface EditReceipt {
    effectKey: EffectKey;
    effectKeyString: string;
    bodyDigest: Digest;
    previousTree: Digest;
    currentTree: Digest;
    epoch: number;
    appliedFiles: readonly { path: string; previousBlobSha: Oid; newBlobSha: Oid; newBytes: number }[];
    replayed: boolean;
    recordedAt: string;
}

export type EditOutcome =
    | { ok: true; receipt: EditReceipt }
    | {
        ok: false;
        code:
            | 'fenced'
            | 'divergent_replay'
            | 'unknown_ticket'
            | 'stale_blob'
            | 'invalid_span'
            | 'invalid_utf8_boundary'
            | 'span_mismatch'
            | 'missing_anchor'
            | 'ambiguous_anchor'
            | 'incomplete_read'
            | 'reparse_failed'
            | 'size_limit'
            | 'patch_invalid'
            | 'security_violation';
        reason: string;
        candidates?: readonly { qualifiedSymbol: string; span: Span }[];
    };

export interface PendingEditEvent {
    effectKeyString: string;
    recordedAt: string;
}

export interface PrivateEditManifest {
    version: 1;
    epoch: number;
    previousTree: Digest;
    currentTree: Digest;
    /** Durably persisted fenced epochs (survive executor restarts and cross-instance replay). */
    fencedEpochs: number[];
    /** Snapshot mapping tracked relative path -> committed blob SHA-1. */
    treeBlobs: Record<string, Oid>;
    receipts: Record<string, EditReceipt>;
    /** Queue of unacknowledged edit events retained until explicitly acknowledged by effect key. */
    pendingEvents: PendingEditEvent[];
}

/** Computes Git's exact blob SHA-1 (`blob <len>\0<bytes>`) without spawning a subprocess. */
export function gitBlobSha(bytes: Buffer | Uint8Array): Oid {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);

    return createHash('sha1')
        .update(`blob ${buf.byteLength}\0`)
        .update(buf)
        .digest('hex');
}

export function effectKeyToString(key: EffectKey): string {
    const [attempt, candidate, epoch, ordinal] = key;

    return `${attempt[0]}/${attempt[1]}/${attempt[2]}#${attempt[3]}:c${candidate}:e${epoch}:o${ordinal}`;
}

/** Verifies that `offset` lands on a valid UTF-8 character boundary in `buf` (never mid-codepoint). */
export function isUtf8CharBoundary(buf: Buffer, offset: number): boolean {
    if (!Number.isInteger(offset) || offset < 0 || offset > buf.byteLength) return false;
    if (offset === 0 || offset === buf.byteLength) return true;

    return (buf[offset]! & 0xc0) !== 0x80;
}

function isBinaryBuffer(buf: Buffer): boolean {
    return buf.includes(0);
}

function hasUtf8Bom(buf: Buffer): boolean {
    return buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

function detectLineEnding(text: string): '\r\n' | '\n' {
    const crlf = (text.match(/\r\n/g) ?? []).length;
    const lf = (text.match(/(?<!\r)\n/g) ?? []).length;

    return crlf > lf ? '\r\n' : '\n';
}

function preserveLineEndings(replacement: string, eol: '\r\n' | '\n'): string {
    const lf = replacement.replace(/\r\n/g, '\n');

    return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

/**
 * Preserves per-line corresponding original terminators (`\r\n` vs `\n`) for whole-file edits
 * so mixed-EOL files never silently alter untouched lines (PL-2 R-3).
 */
function preserveCorrespondingLineEndings(
    originalBody: string,
    replacementBody: string,
    defaultEol: '\r\n' | '\n',
    hadFinalNewline: boolean,
): string {
    const origLines = splitPreservingEols(originalBody);
    const replLines = splitPreservingEols(replacementBody);

    if (replLines.length === 0) {
        if (!hadFinalNewline) return '';
        const lastOrigEol = origLines.length > 0 ? origLines[origLines.length - 1]!.eol : '';

        return lastOrigEol !== '' ? lastOrigEol : defaultEol;
    }

    const out: string[] = [];

    for (let i = 0; i < replLines.length; i += 1) {
        const line = replLines[i]!;
        const isLast = i === replLines.length - 1;
        const orig = origLines[i];
        let term: '\r\n' | '\n' | '';

        if (isLast) {
            if (hadFinalNewline) {
                term = (orig !== undefined && orig.eol !== '') ? orig.eol : (line.eol !== '' ? line.eol : defaultEol);
            } else {
                term = '';
            }
        } else {
            term = (orig !== undefined && orig.eol !== '') ? orig.eol : defaultEol;
        }

        out.push(line.text + term);
    }

    return out.join('');
}

interface RawLine {
    text: string;
    eol: '\r\n' | '\n' | '';
}

/** Splits text into lines preserving EACH individual line's exact original line ending (`\r\n`, `\n`, or `''`). */
function splitPreservingEols(text: string): RawLine[] {
    if (text === '') return [];
    const lines: RawLine[] = [];
    let start = 0;

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]!;

        if (ch === '\r' && text[i + 1] === '\n') {
            lines.push({ text: text.slice(start, i), eol: '\r\n' });
            i += 1;
            start = i + 1;
        } else if (ch === '\n') {
            lines.push({ text: text.slice(start, i), eol: '\n' });
            start = i + 1;
        }
    }

    if (start < text.length) {
        lines.push({ text: text.slice(start), eol: '' });
    }

    return lines;
}

function resolveConfinedTrackedFile(workspaceRoot: string, relPath: string): { ok: true; fullPath: string; rel: string } | { ok: false; reason: string } {
    const rel = relPath.replace(/\\/g, '/').replace(/^\.\//, '');

    if (rel === '' || isAbsolute(relPath) || rel.split('/').includes('..') || rel.includes('\0')) {
        return { ok: false, reason: `unsafe path "${relPath}"` };
    }

    const realRoot = realpathSync(workspaceRoot);
    const segments = rel.split('/');
    let cur = realRoot;

    for (let i = 0; i < segments.length; i += 1) {
        cur = join(cur, segments[i]!);
        if (!existsSync(cur)) {
            return { ok: false, reason: `tracked file "${rel}" does not exist` };
        }
        const st = lstatSync(cur);

        if (st.isSymbolicLink()) {
            return { ok: false, reason: `path "${rel}" traverses or targets a symlink (forbidden)` };
        }
        if (i < segments.length - 1 && !st.isDirectory()) {
            return { ok: false, reason: `parent segment in "${rel}" is not a directory` };
        }
        if (i === segments.length - 1 && !st.isFile()) {
            return { ok: false, reason: `target "${rel}" must be a regular file` };
        }
    }

    const realTarget = realpathSync(cur);
    const relCheck = relative(realRoot, realTarget);

    if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
        return { ok: false, reason: `path "${rel}" escapes workspace root` };
    }

    return { ok: true, fullPath: realTarget, rel };
}

function writeAllToFd(fd: number, bytes: Buffer): void {
    ftruncateSync(fd, 0);
    let offset = 0;

    while (offset < bytes.byteLength) {
        const written = writeSync(fd, bytes, offset, bytes.byteLength - offset, offset);

        if (written <= 0) {
            throw new Error('short write while committing private candidate file');
        }
        offset += written;
    }
}

// ============================================================================
// Strict Unified Diff Parser & Byte-Exact Applier for Hosted Edits (PL-2 R-3)
// ============================================================================

interface ParsedHunk {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    lines: string[];
    oldNoNewline: boolean;
    newNoNewline: boolean;
}

interface ParsedFilePatch {
    path: string;
    hunks: ParsedHunk[];
}

function parseStrictUnifiedDiff(diffText: string): { ok: true; files: ParsedFilePatch[] } | { ok: false; reason: string } {
    if (Buffer.byteLength(diffText, 'utf8') > MAX_HOSTED_PATCH_BYTES) {
        return { ok: false, reason: `hosted patch exceeds ${MAX_HOSTED_PATCH_BYTES}-byte limit` };
    }

    if (diffText.includes('\0') || /^GIT binary patch$/m.test(diffText) || /^Binary files /m.test(diffText)) {
        return { ok: false, reason: 'binary patches are forbidden' };
    }

    const rawLines = diffText.replace(/\r\n/g, '\n').split('\n');

    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
        rawLines.pop();
    }

    const files: ParsedFilePatch[] = [];
    let totalHunks = 0;
    let i = 0;

    while (i < rawLines.length) {
        const line = rawLines[i]!;

        if (line.startsWith('diff --git ')) {
            i += 1;
            continue;
        }

        if (
            line.startsWith('rename from ')
            || line.startsWith('rename to ')
            || line.startsWith('copy from ')
            || line.startsWith('copy to ')
            || line.startsWith('new file mode ')
            || line.startsWith('deleted file mode ')
            || line.startsWith('old mode ')
            || line.startsWith('new mode ')
        ) {
            return { ok: false, reason: `unsupported patch metadata header: "${line}"` };
        }

        if (line.startsWith('index ')) {
            i += 1;
            continue;
        }

        if (!line.startsWith('--- ')) {
            return { ok: false, reason: `unexpected line outside hunk: "${line}"` };
        }

        const oldHeader = line.slice(4).trim();
        const nextLine = rawLines[i + 1];

        if (nextLine === undefined || !nextLine.startsWith('+++ ')) {
            return { ok: false, reason: `missing +++ header after "${line}"` };
        }

        const newHeader = nextLine.slice(4).trim();

        i += 2;

        if (oldHeader === '/dev/null' || newHeader === '/dev/null') {
            return { ok: false, reason: 'file creation or deletion via /dev/null is forbidden in hosted patches' };
        }

        const oldPath = oldHeader.startsWith('a/') ? oldHeader.slice(2) : oldHeader;
        const newPath = newHeader.startsWith('b/') ? newHeader.slice(2) : newHeader;

        if (oldPath !== newPath) {
            return { ok: false, reason: `mismatched patch paths: "${oldPath}" vs "${newPath}" (renames forbidden)` };
        }

        if (files.some((f) => f.path === oldPath)) {
            return { ok: false, reason: `duplicate file header for "${oldPath}"` };
        }

        const hunks: ParsedHunk[] = [];

        while (i < rawLines.length && rawLines[i]!.startsWith('@@ ')) {
            const hdr = rawLines[i]!;
            const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hdr);

            if (match === null) {
                return { ok: false, reason: `malformed hunk header: "${hdr}"` };
            }

            const oldStart = Number(match[1]);
            const oldCount = match[2] === undefined ? 1 : Number(match[2]);
            const newStart = Number(match[3]);
            const newCount = match[4] === undefined ? 1 : Number(match[4]);

            i += 1;
            const hunkLines: string[] = [];
            let seenOld = 0;
            let seenNew = 0;
            let oldNoNewline = false;
            let newNoNewline = false;
            let lastPrefix = '';

            while (i < rawLines.length) {
                const hLine = rawLines[i]!;

                if (hLine.startsWith('@@ ') || hLine.startsWith('--- ') || hLine.startsWith('diff --git ')) {
                    break;
                }

                if (hLine === '\\ No newline at end of file') {
                    if (lastPrefix === '-') oldNoNewline = true;
                    else if (lastPrefix === '+') newNoNewline = true;
                    else if (lastPrefix === ' ') {
                        oldNoNewline = true;
                        newNoNewline = true;
                    } else {
                        return { ok: false, reason: 'misplaced "\\ No newline at end of file" marker' };
                    }
                    i += 1;
                    continue;
                }

                const prefix = hLine[0];

                if (prefix !== ' ' && prefix !== '-' && prefix !== '+') {
                    return { ok: false, reason: `invalid hunk line prefix in "${hLine}"` };
                }

                if (prefix === ' ') {
                    seenOld += 1;
                    seenNew += 1;
                } else if (prefix === '-') {
                    seenOld += 1;
                } else {
                    seenNew += 1;
                }

                lastPrefix = prefix;
                hunkLines.push(hLine);
                i += 1;
            }

            if (seenOld !== oldCount || seenNew !== newCount) {
                return {
                    ok: false,
                    reason: `hunk line count mismatch in ${oldPath}: header (-${oldCount},+${newCount}) vs actual (-${seenOld},+${seenNew})`,
                };
            }

            hunks.push({ oldStart, oldCount, newStart, newCount, lines: hunkLines, oldNoNewline, newNoNewline });
            totalHunks += 1;
        }

        if (hunks.length === 0) {
            return { ok: false, reason: `file patch for "${oldPath}" contains zero hunks` };
        }

        files.push({ path: oldPath, hunks });
    }

    if (files.length === 0) {
        return { ok: false, reason: 'hosted patch contains no file hunks' };
    }

    if (files.length > MAX_HOSTED_PATCH_FILES) {
        return { ok: false, reason: `hosted patch touches ${files.length} files (limit ${MAX_HOSTED_PATCH_FILES})` };
    }

    if (totalHunks > MAX_HOSTED_PATCH_HUNKS) {
        return { ok: false, reason: `hosted patch contains ${totalHunks} hunks (limit ${MAX_HOSTED_PATCH_HUNKS})` };
    }

    return { ok: true, files };
}

/**
 * Applies strict unified diff hunks while preserving:
 * - Leading UTF-8 BOM verbatim (never stripped!)
 * - Each untouched line's exact original CRLF/LF ending byte-for-byte
 * - Terminal newline on newly added lines (including adding line 1 to an empty file!)
 */
function applyHunksStrict(
    originalBytes: Buffer,
    filePatch: ParsedFilePatch,
): { ok: true; newBytes: Buffer } | { ok: false; reason: string } {
    const bom = hasUtf8Bom(originalBytes);
    const bodyBytes = bom ? originalBytes.subarray(3) : originalBytes;
    let originalText: string;

    try {
        originalText = new TextDecoder('utf-8', { fatal: true }).decode(bodyBytes);
    } catch {
        return { ok: false, reason: `"${filePatch.path}" is not valid UTF-8` };
    }

    const dominantEol = originalText === '' ? '\n' : detectLineEnding(originalText);
    const sourceLines = splitPreservingEols(originalText);
    const hadTrailingNewline = sourceLines.length > 0 && sourceLines[sourceLines.length - 1]!.eol !== '';

    const outputLines: RawLine[] = [];
    let cursor = 0;
    let newLineDelta = 0;

    for (let hIdx = 0; hIdx < filePatch.hunks.length; hIdx += 1) {
        const hunk = filePatch.hunks[hIdx]!;
        const targetStart0 = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;

        if (targetStart0 < cursor) {
            return { ok: false, reason: `overlapping or out-of-order hunk #${hIdx + 1} in "${filePatch.path}"` };
        }

        if (targetStart0 + hunk.oldCount > sourceLines.length) {
            return { ok: false, reason: `hunk #${hIdx + 1} in "${filePatch.path}" exceeds file length` };
        }

        const expectedNewStart = hunk.newCount === 0 ? targetStart0 + newLineDelta : targetStart0 + newLineDelta + 1;

        if (hunk.newStart !== expectedNewStart) {
            return {
                ok: false,
                reason: `hunk #${hIdx + 1} in "${filePatch.path}" has mismatched +${hunk.newStart} coordinate (expected +${expectedNewStart})`,
            };
        }

        // Copy untouched lines before this hunk WITH THEIR EXACT ORIGINAL EOLs!
        while (cursor < targetStart0) {
            outputLines.push(sourceLines[cursor]!);
            cursor += 1;
        }

        for (let li = 0; li < hunk.lines.length; li += 1) {
            const hLine = hunk.lines[li]!;
            const prefix = hLine[0]!;
            const body = hLine.slice(1);

            if (prefix === ' ' || prefix === '-') {
                const actual = sourceLines[cursor];

                if (actual === undefined || actual.text !== body) {
                    return {
                        ok: false,
                        reason: `hunk #${hIdx + 1} mismatch at line ${cursor + 1} of "${filePatch.path}": expected ${JSON.stringify(body)}, found ${JSON.stringify(actual?.text)}`,
                    };
                }
                if (prefix === ' ') {
                    outputLines.push(actual);
                }
                cursor += 1;
            } else {
                const isLastAddedAtEof = li === hunk.lines.length - 1 && cursor === sourceLines.length;
                const lineEol: '\r\n' | '\n' | '' = isLastAddedAtEof && hunk.newNoNewline ? '' : dominantEol;

                outputLines.push({ text: body, eol: lineEol });
            }
        }

        if (cursor === sourceLines.length) {
            if (hunk.oldNoNewline && hadTrailingNewline) {
                return { ok: false, reason: `hunk #${hIdx + 1} claims no trailing newline on "${filePatch.path}", but original has one` };
            }
            if (outputLines.length > 0) {
                const last = outputLines[outputLines.length - 1]!;

                if (hunk.newNoNewline) {
                    outputLines[outputLines.length - 1] = { text: last.text, eol: '' };
                } else if (last.eol === '') {
                    outputLines[outputLines.length - 1] = { text: last.text, eol: dominantEol };
                }
            }
        }

        newLineDelta += hunk.newCount - hunk.oldCount;
    }

    while (cursor < sourceLines.length) {
        outputLines.push(sourceLines[cursor]!);
        cursor += 1;
    }

    const reconstructed = outputLines.map((l) => `${l.text}${l.eol}`).join('');
    const bodyOut = Buffer.from(reconstructed, 'utf8');

    if (isBinaryBuffer(bodyOut)) {
        return { ok: false, reason: `patched output for "${filePatch.path}" contains NUL bytes` };
    }

    return { ok: true, newBytes: bom ? Buffer.concat([UTF8_BOM, bodyOut]) : bodyOut };
}

// ============================================================================
// Private Candidate Edit Executor with Atomic Multi-File Commit & Replay (PL-2 R-3)
// ============================================================================

/**
 * Applies exact local edits and atomic multi-file hosted patches to a private candidate
 * workspace under an exclusive kernel lock:
 * - Receipt lookup strictly precedes preimage check (idempotent lost-reply replay).
 * - Epoch fences and pending events are durably persisted inside `manifest.json`.
 * - Multi-file publication pre-opens ALL target fds with `O_NOFOLLOW` BEFORE writing a single
 *   byte and rolls back on any I/O fault so a failed second write NEVER leaves file 1 changed!
 * - Never publishes or mutates any Git ref (PL-2 R-3).
 */
export class PrivateEditExecutor {
    readonly workspaceRoot: string;
    readonly manifestDir: string;
    readonly lockPath: string;
    readonly manifestPath: string;
    readonly objectsDir: string;

    constructor(workspaceRoot: string, manifestDir: string) {
        this.workspaceRoot = resolve(workspaceRoot);
        this.manifestDir = resolve(manifestDir);
        this.lockPath = join(this.manifestDir, 'edit.lock');
        this.manifestPath = join(this.manifestDir, 'manifest.json');
        this.objectsDir = join(this.manifestDir, 'objects');
        mkdirSync(this.objectsDir, { recursive: true });
    }

    /** Durably persists an epoch fence under the candidate lock (survives across instances/restarts). */
    fenceEpoch(epoch: number): void {
        withFileLock(this.lockPath, () => {
            const manifest = this.loadManifest();

            if (!manifest.fencedEpochs.includes(epoch)) {
                manifest.fencedEpochs.push(epoch);
                manifest.fencedEpochs.sort((a, b) => a - b);
                atomicWriteFile(this.manifestPath, JSON.stringify(manifest, null, 2));
            }
        });
    }

    private loadManifest(): PrivateEditManifest {
        if (!existsSync(this.manifestPath)) {
            return {
                version: 1,
                epoch: 0,
                previousTree: sha256Hex('initial'),
                currentTree: sha256Hex('initial'),
                fencedEpochs: [],
                treeBlobs: {},
                receipts: {},
                pendingEvents: [],
            };
        }

        const parsed = JSON.parse(readFileSync(this.manifestPath, 'utf8')) as Partial<PrivateEditManifest> & {
            pendingEvent?: PendingEditEvent | null;
        };
        const migratedPendingEvents = Array.isArray(parsed.pendingEvents)
            ? [...parsed.pendingEvents]
            : (parsed.pendingEvent !== undefined && parsed.pendingEvent !== null && typeof parsed.pendingEvent === 'object'
                ? [parsed.pendingEvent]
                : []);

        return {
            version: 1,
            epoch: parsed.epoch ?? 0,
            previousTree: parsed.previousTree ?? sha256Hex('initial'),
            currentTree: parsed.currentTree ?? sha256Hex('initial'),
            fencedEpochs: Array.isArray(parsed.fencedEpochs) ? [...parsed.fencedEpochs] : [],
            treeBlobs: parsed.treeBlobs ?? {},
            receipts: parsed.receipts ?? {},
            pendingEvents: migratedPendingEvents,
        };
    }

    /**
     * Recovers ALL unacknowledged pending edit events recorded in `manifest.json` in exact order,
     * acknowledging each event by `effectKeyString` only after `onEvent` succeeds!
     */
    recoverPendingEvents(onEvent: (event: PendingEditEvent) => void): number {
        return withFileLock(this.lockPath, () => {
            const manifest = this.loadManifest();

            if (manifest.pendingEvents.length === 0) {
                return 0;
            }

            let count = 0;

            while (manifest.pendingEvents.length > 0) {
                const next = manifest.pendingEvents[0]!;

                onEvent(next);
                manifest.pendingEvents.shift();
                count += 1;
                atomicWriteFile(this.manifestPath, JSON.stringify(manifest, null, 2));
            }

            return count;
        });
    }

    /** Explicitly acknowledges a single pending event by its `effectKeyString`. */
    acknowledgeEvent(effectKeyString: string): boolean {
        return withFileLock(this.lockPath, () => {
            const manifest = this.loadManifest();
            const before = manifest.pendingEvents.length;

            manifest.pendingEvents = manifest.pendingEvents.filter((e) => e.effectKeyString !== effectKeyString);
            if (manifest.pendingEvents.length === before) return false;
            atomicWriteFile(this.manifestPath, JSON.stringify(manifest, null, 2));

            return true;
        });
    }

    apply(input: {
        effectKey: EffectKey;
        proposal: EditProposal;
        tickets: ReadonlyMap<string, RegisteredTicket>;
    }): EditOutcome {
        return withFileLock(this.lockPath, () => {
            const manifest = this.loadManifest();
            const keyStr = effectKeyToString(input.effectKey);
            const bodyDigest = digestOfJson(input.proposal);
            const epoch = input.effectKey[2];

            // 1. Check receipt BEFORE checking current preimage (idempotent replay on lost reply!).
            if (Object.hasOwn(manifest.receipts, keyStr)) {
                const existing = manifest.receipts[keyStr]!;

                if (existing.bodyDigest === bodyDigest) {
                    return { ok: true, receipt: { ...existing, replayed: true } };
                }

                return {
                    ok: false,
                    code: 'divergent_replay',
                    reason: `effect key ${keyStr} already recorded with a different proposal body`,
                };
            }

            // 2. Check persisted epoch fences and monotonic epoch ordering.
            if (manifest.fencedEpochs.includes(epoch) || epoch < manifest.epoch) {
                return {
                    ok: false,
                    code: 'fenced',
                    reason: `effect key ${keyStr} is fenced (epoch ${epoch} < active ${manifest.epoch} or durably cancelled)`,
                };
            }

            // 3. Validate & materialize ALL new blobs IN MEMORY before touching ANY file on disk!
            const stagedWrites: {
                fullPath: string;
                rel: string;
                previousBytes: Buffer;
                previousBlobSha: Oid;
                newBytes: Buffer;
                newBlobSha: Oid;
            }[] = [];

            if (input.proposal.kind === 'patch') {
                const parsed = parseStrictUnifiedDiff(input.proposal.unifiedDiff);

                if (!parsed.ok) {
                    return { ok: false, code: 'patch_invalid', reason: parsed.reason };
                }

                const preimageByPath = new Map<string, { ticket: RegisteredTicket; preimage: Preimage }>();

                for (const preimage of input.proposal.files) {
                    const reg = input.tickets.get(preimage.ticket);

                    if (reg === undefined) {
                        return { ok: false, code: 'unknown_ticket', reason: `unknown preimage ticket "${preimage.ticket}"` };
                    }
                    preimageByPath.set(reg.path, { ticket: reg, preimage });
                }

                for (const filePatch of parsed.files) {
                    const normPath = filePatch.path.replace(/\\/g, '/').replace(/^\.\//, '');
                    const entry = preimageByPath.get(normPath);

                    if (entry === undefined) {
                        return { ok: false, code: 'unknown_ticket', reason: `patched file "${normPath}" has no registered preimage ticket` };
                    }

                    const confined = resolveConfinedTrackedFile(this.workspaceRoot, normPath);

                    if (!confined.ok) {
                        return { ok: false, code: 'security_violation', reason: confined.reason };
                    }

                    const curBytes = readFileSync(confined.fullPath);

                    if (isBinaryBuffer(curBytes)) {
                        return { ok: false, code: 'security_violation', reason: `binary file "${normPath}" cannot be patched` };
                    }

                    const curSha = gitBlobSha(curBytes);

                    if (curSha !== entry.preimage.blobSha || curSha !== entry.ticket.blobSha) {
                        return {
                            ok: false,
                            code: 'stale_blob',
                            reason: `stale preimage for "${normPath}": current blob ${curSha} != declared ${entry.preimage.blobSha}`,
                        };
                    }

                    const applied = applyHunksStrict(curBytes, filePatch);

                    if (!applied.ok) {
                        return { ok: false, code: 'patch_invalid', reason: applied.reason };
                    }

                    stagedWrites.push({
                        fullPath: confined.fullPath,
                        rel: confined.rel,
                        previousBytes: curBytes,
                        previousBlobSha: curSha,
                        newBytes: applied.newBytes,
                        newBlobSha: gitBlobSha(applied.newBytes),
                    });
                }
            } else {
                const local = input.proposal;
                const reg = input.tickets.get(local.ticket);

                if (reg === undefined) {
                    return { ok: false, code: 'unknown_ticket', reason: `unknown ticket "${local.ticket}"` };
                }

                const confined = resolveConfinedTrackedFile(this.workspaceRoot, reg.path);

                if (!confined.ok) {
                    return { ok: false, code: 'security_violation', reason: confined.reason };
                }

                const curBytes = readFileSync(confined.fullPath);

                if (isBinaryBuffer(curBytes)) {
                    return { ok: false, code: 'security_violation', reason: `binary file "${reg.path}" cannot be edited` };
                }

                const curSha = gitBlobSha(curBytes);

                if (curSha !== local.blobSha || curSha !== reg.blobSha) {
                    return {
                        ok: false,
                        code: 'stale_blob',
                        reason: `stale blob preimage for "${reg.path}": current ${curSha} != declared ${local.blobSha}`,
                    };
                }

                const bom = hasUtf8Bom(curBytes);
                let curText: string;

                try {
                    curText = new TextDecoder('utf-8', { fatal: true }).decode(curBytes);
                } catch {
                    return { ok: false, code: 'invalid_utf8_boundary', reason: `file "${reg.path}" is not valid UTF-8` };
                }

                const eol = detectLineEnding(curText);
                const hadFinalNewline = curText.endsWith('\n');
                const [authStart, authEnd] = reg.authorizedSpan;

                if (
                    !isUtf8CharBoundary(curBytes, authStart)
                    || !isUtf8CharBoundary(curBytes, authEnd)
                    || authStart > authEnd
                ) {
                    return { ok: false, code: 'invalid_utf8_boundary', reason: `ticket authorized span [${authStart}, ${authEnd}) is not on UTF-8 byte boundaries` };
                }

                let newBytes: Buffer;

                if (local.kind === 'span') {
                    const [s0, s1] = local.span;

                    if (!Number.isInteger(s0) || !Number.isInteger(s1) || s0 < authStart || s1 > authEnd || s0 > s1) {
                        return { ok: false, code: 'invalid_span', reason: `span [${s0}, ${s1}) is outside authorized span [${authStart}, ${authEnd})` };
                    }

                    if (!isUtf8CharBoundary(curBytes, s0) || !isUtf8CharBoundary(curBytes, s1)) {
                        return { ok: false, code: 'invalid_utf8_boundary', reason: `span [${s0}, ${s1}) bisects a multi-byte UTF-8 character` };
                    }

                    const actualOld = curBytes.subarray(s0, s1).toString('utf8');

                    if (actualOld !== local.old) {
                        return {
                            ok: false,
                            code: 'span_mismatch',
                            reason: `stale span [${s0}, ${s1}): actual bytes do not match declared old text`,
                        };
                    }

                    const replText = preserveLineEndings(local.replacement, eol);
                    const replBuf = Buffer.from(replText, 'utf8');

                    newBytes = Buffer.concat([curBytes.subarray(0, s0), replBuf, curBytes.subarray(s1)]);

                    // Local span edit MUST preserve original final-newline state!
                    const newEndsWithNl = newBytes.byteLength > 0 && newBytes[newBytes.byteLength - 1] === 0x0a;

                    if (hadFinalNewline !== newEndsWithNl) {
                        return {
                            ok: false,
                            code: 'span_mismatch',
                            reason: `local span edit must preserve original final-newline state (expected trailingNewline=${hadFinalNewline})`,
                        };
                    }
                } else if (local.kind === 'anchor') {
                    const memberText = curBytes.subarray(authStart, authEnd).toString('utf8');
                    const needle = preserveLineEndings(`${local.before}${local.old}${local.after}`, eol);

                    if (needle.length === 0) {
                        return { ok: false, code: 'missing_anchor', reason: 'anchor before+old+after must be non-empty' };
                    }

                    const matches: number[] = [];
                    let searchFrom = 0;

                    while (true) {
                        const idx = memberText.indexOf(needle, searchFrom);

                        if (idx < 0) break;
                        matches.push(idx);
                        searchFrom = idx + 1;
                    }

                    if (matches.length === 0) {
                        return {
                            ok: false,
                            code: 'missing_anchor',
                            reason: `anchor did not match inside authorized span of "${reg.path}"`,
                            candidates: reg.candidateMembers ?? (reg.qualifiedSymbol ? [{ qualifiedSymbol: reg.qualifiedSymbol, span: reg.authorizedSpan }] : []),
                        };
                    }

                    if (matches.length > 1) {
                        const candidates = reg.candidateMembers ?? matches.map((charIdx, n) => {
                            const startB = authStart + Buffer.byteLength(memberText.slice(0, charIdx), 'utf8');
                            const endB = startB + Buffer.byteLength(needle, 'utf8');

                            return {
                                qualifiedSymbol: `${reg.qualifiedSymbol ?? reg.path}#match-${n + 1}`,
                                span: [startB, endB] as Span,
                            };
                        });

                        return {
                            ok: false,
                            code: 'ambiguous_anchor',
                            reason: `anchor matched ${matches.length} locations inside "${reg.path}"; provide a more specific anchor or exact span`,
                            candidates,
                        };
                    }

                    const charIdx = matches[0]!;
                    const beforeBytes = Buffer.byteLength(preserveLineEndings(local.before, eol), 'utf8');
                    const oldBytesLen = Buffer.byteLength(preserveLineEndings(local.old, eol), 'utf8');
                    const matchByteStart = authStart + Buffer.byteLength(memberText.slice(0, charIdx), 'utf8') + beforeBytes;
                    const matchByteEnd = matchByteStart + oldBytesLen;
                    const replBuf = Buffer.from(preserveLineEndings(local.replacement, eol), 'utf8');

                    newBytes = Buffer.concat([curBytes.subarray(0, matchByteStart), replBuf, curBytes.subarray(matchByteEnd)]);
                } else if (local.kind === 'member') {
                    if (reg.completeMemberRead !== true) {
                        return { ok: false, code: 'incomplete_read', reason: 'whole-member edit requires a complete read of the authorized member first' };
                    }

                    if (reg.verifyReparse === undefined) {
                        return { ok: false, code: 'reparse_failed', reason: 'whole-member edit requires a verified parser reparse hook (none configured)' };
                    }

                    const replBuf = Buffer.from(preserveLineEndings(local.replacement, eol), 'utf8');

                    newBytes = Buffer.concat([curBytes.subarray(0, authStart), replBuf, curBytes.subarray(authEnd)]);

                    const reparsed = reg.verifyReparse(newBytes.toString('utf8'));

                    if (!reparsed.ok) {
                        return { ok: false, code: 'reparse_failed', reason: reparsed.error ?? 'whole-member edit failed reparse verification' };
                    }
                } else {
                    if (reg.completeFileRead !== true) {
                        return { ok: false, code: 'incomplete_read', reason: 'whole-file edit requires a complete current read first' };
                    }

                    if (curBytes.byteLength > MAX_WHOLE_FILE_EDIT_BYTES) {
                        return { ok: false, code: 'size_limit', reason: `original file exceeds 32 KiB whole-file edit limit (${curBytes.byteLength} bytes)` };
                    }

                    const origBodyText = (bom ? curBytes.subarray(3) : curBytes).toString('utf8');
                    const replText = preserveCorrespondingLineEndings(
                        origBodyText,
                        local.replacement.replace(/^\uFEFF/, ''),
                        eol,
                        hadFinalNewline,
                    );

                    const bodyBuf = Buffer.from(replText, 'utf8');

                    newBytes = bom ? Buffer.concat([UTF8_BOM, bodyBuf]) : bodyBuf;
                    if (newBytes.byteLength > MAX_WHOLE_FILE_EDIT_BYTES) {
                        return { ok: false, code: 'size_limit', reason: `replacement file exceeds 32 KiB whole-file edit limit (${newBytes.byteLength} bytes)` };
                    }
                }

                // Reject NUL/binary bytes in ANY local edit output!
                if (isBinaryBuffer(newBytes)) {
                    return { ok: false, code: 'security_violation', reason: `replacement for "${reg.path}" contains NUL/binary bytes` };
                }

                stagedWrites.push({
                    fullPath: confined.fullPath,
                    rel: confined.rel,
                    previousBytes: curBytes,
                    previousBlobSha: curSha,
                    newBytes,
                    newBlobSha: gitBlobSha(newBytes),
                });
            }

            // 4. Persist immutable previous + new blobs in object store FIRST.
            for (const item of stagedWrites) {
                for (const blob of [item.previousBytes, item.newBytes]) {
                    const objPath = join(this.objectsDir, sha256Hex(blob));

                    if (!existsSync(objPath)) {
                        atomicWriteFile(objPath, blob);
                    }
                }
            }

            // 5. Pre-open EVERY target fd with O_NOFOLLOW (WITHOUT truncating!) BEFORE writing a single byte.
            //    If file #2 fails with EACCES, file #1 is 100% UNTOUCHED and no receipt/manifest is written!
            const openedFds: { fd: number; item: (typeof stagedWrites)[number] }[] = [];

            try {
                for (const item of stagedWrites) {
                    const fd = openSync(item.fullPath, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));

                    openedFds.push({ fd, item });
                }
            } catch (error) {
                for (const entry of openedFds) {
                    try {
                        closeSync(entry.fd);
                    } catch {
                        // Ignore cleanup close error.
                    }
                }

                return {
                    ok: false,
                    code: 'security_violation',
                    reason: `atomic edit aborted before writing any file: ${(error as Error).message}`,
                };
            }

            // Write all opened fds; record each fd BEFORE truncating/writing so a mid-write failure
            // rolls back the failing file AND every prior file to its original preimage (PL-2 R-3)!
            const writtenEntries: typeof openedFds = [];

            try {
                for (const entry of openedFds) {
                    writtenEntries.push(entry);
                    writeAllToFd(entry.fd, entry.item.newBytes);
                }
            } catch (error) {
                for (const written of writtenEntries) {
                    try {
                        writeAllToFd(written.fd, written.item.previousBytes);
                    } catch {
                        // Best-effort rollback on disk failure.
                    }
                }

                return {
                    ok: false,
                    code: 'security_violation',
                    reason: `atomic edit write failed and rolled back: ${(error as Error).message}`,
                };
            } finally {
                for (const entry of openedFds) {
                    try {
                        closeSync(entry.fd);
                    } catch {
                        // Ignore close error.
                    }
                }
            }

            // 6. Atomically commit ONE private manifest containing updated treeBlobs, receipt, and queued pendingEvent!
            const nextTreeBlobs = { ...manifest.treeBlobs };

            for (const item of stagedWrites) {
                nextTreeBlobs[item.rel] = item.newBlobSha;
            }

            const newTree = digestOfJson({
                prev: manifest.currentTree,
                files: stagedWrites.map((s) => [s.rel, s.newBlobSha]),
            });
            const recordedAt = new Date().toISOString();
            const receipt: EditReceipt = {
                effectKey: input.effectKey,
                effectKeyString: keyStr,
                bodyDigest,
                previousTree: manifest.currentTree,
                currentTree: newTree,
                epoch,
                appliedFiles: stagedWrites.map((s) => ({
                    path: s.rel,
                    previousBlobSha: s.previousBlobSha,
                    newBlobSha: s.newBlobSha,
                    newBytes: s.newBytes.byteLength,
                })),
                replayed: false,
                recordedAt,
            };

            const nextManifest: PrivateEditManifest = {
                version: 1,
                epoch,
                previousTree: manifest.currentTree,
                currentTree: newTree,
                fencedEpochs: manifest.fencedEpochs,
                treeBlobs: nextTreeBlobs,
                receipts: {
                    ...manifest.receipts,
                    [keyStr]: receipt,
                },
                pendingEvents: [
                    ...manifest.pendingEvents,
                    { effectKeyString: keyStr, recordedAt },
                ],
            };

            atomicWriteFile(this.manifestPath, JSON.stringify(nextManifest, null, 2));

            return { ok: true, receipt };
        });
    }
}
