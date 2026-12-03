import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitBlobSha } from './edits.ts';
import type { Span } from './edits.ts';
import { bwrapReadOnlyWorks } from './exec.ts';
import { digestOfJson } from './kernel.ts';
import type { Digest, Oid } from './kernel.ts';

export const MAX_SLICE_ITEMS = 8;
export const MAX_SLICE_CALLERS = 8;
export const MAX_SLICE_OUTPUT_BYTES = 64 * 1024;
export const DEFAULT_SLICE_TIMEOUT_MS = 5000;

const SLICE_PHP_SCRIPT = fileURLToPath(new URL('../../scripts/slice-php.php', import.meta.url));

export interface SliceRef {
    path: string;
    blobSha: Oid;
    qualifiedSymbol: string | null;
    byteSpan: Span;
}

export type SliceResolution = 'resolved' | 'possible' | 'unknown';

export interface Slice extends SliceRef {
    resolution: SliceResolution;
    callers: SliceRef[];
    nearestTest: SliceRef | null;
    positiveExample: SliceRef | null;
    negativeExample: SliceRef | null;
}

export interface UnresolvedLink {
    symbol: string;
    reason: string;
    path: string | null;
    byteSpan: Span | null;
}

export interface SliceEnvelope {
    tree: Digest;
    items: Slice[];
    truncated: boolean;
    unresolved: UnresolvedLink[];
}

export interface SliceRequest {
    root: string;
    query: string;
    registeredCases?: readonly string[];
    trackedFiles?: readonly string[];
    timeoutMs?: number;
    phpBinary?: string;
    /** Optional probe override for testing fail-closed isolation refusal. */
    checkIsolationAvailable?: () => boolean;
}

/**
 * Validates that EVERY path segment from `realRoot` down to `relPath` is free of symlinks,
 * stays inside `realRoot`, has directories for parents, and ends at a regular file.
 */
export function isRegularWithinRoot(realRoot: string, relPath: string): boolean {
    const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');

    if (norm === '' || norm.startsWith('/') || norm.includes('\0')) return false;

    const segments = norm.split('/');
    let cur = realRoot;

    for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i]!;

        if (seg === '' || seg === '.' || seg === '..') return false;
        cur = join(cur, seg);

        let st;

        try {
            st = lstatSync(cur);
        } catch {
            return false;
        }

        if (st.isSymbolicLink()) return false;
        if (i < segments.length - 1) {
            if (!st.isDirectory()) return false;
        } else if (!st.isFile()) {
            return false;
        }
    }

    try {
        const resolved = realpathSync(cur);
        const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;

        return resolved.startsWith(prefix);
    } catch {
        return false;
    }
}

function walkRegularFiles(rootDir: string, trackedFiles: readonly string[] | undefined, deadlineMs: number): string[] {
    const realRoot = realpathSync(resolve(rootDir));

    if (trackedFiles !== undefined) {
        const out: string[] = [];

        for (const p of trackedFiles) {
            if (Date.now() > deadlineMs) {
                throw new Error('generic slicer timed out while validating trackedFiles');
            }
            const norm = p.replace(/\\/g, '/').replace(/^\.\//, '');

            if (isRegularWithinRoot(realRoot, norm)) {
                out.push(norm);
            }
        }

        return [...new Set(out)].sort();
    }

    const out: string[] = [];
    const visit = (dir: string): void => {
        if (Date.now() > deadlineMs) {
            throw new Error('generic slicer timed out while walking directory tree');
        }

        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (entry.name === '.git' || entry.name === 'vendor' || entry.name === 'node_modules') continue;
            const full = join(dir, entry.name);
            const st = lstatSync(full);

            if (st.isSymbolicLink()) continue;
            if (st.isDirectory()) visit(full);
            else if (st.isFile()) out.push(relative(realRoot, full).replace(/\\/g, '/'));
        }
    };

    visit(realRoot);

    return out;
}

function pathProximityScore(srcPath: string, testPath: string): number {
    const stripRoots = (p: string, prefixes: readonly string[]): string[] => {
        const dir = dirname(p);

        if (dir === '.' || dir === '') return [];
        const segs = dir.toLowerCase().split('/').filter((s) => s !== '');

        while (segs.length > 0 && prefixes.includes(segs[0]!)) {
            segs.shift();
        }

        return segs;
    };

    const srcSegs = stripRoots(srcPath, ['app', 'src', 'lib']);
    const testSegs = stripRoots(testPath, ['tests', 'test', 'feature', 'unit']);
    let sharedPrefix = 0;
    const limit = Math.min(srcSegs.length, testSegs.length);

    for (let i = 0; i < limit; i += 1) {
        if (srcSegs[i] === testSegs[i]) sharedPrefix += 1;
        else break;
    }

    const srcSet = new Set(srcSegs);
    let sharedAny = 0;

    for (const seg of testSegs) {
        if (srcSet.has(seg)) sharedAny += 1;
    }

    return (sharedPrefix * 10) + (sharedAny * 5);
}

/** Enforces the hard <= 64 KiB serialized JSON envelope cap by trimming items then unresolved. */
function enforceEnvelopeByteCap(envelope: SliceEnvelope): SliceEnvelope {
    while (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > MAX_SLICE_OUTPUT_BYTES && envelope.items.length > 0) {
        envelope.items.pop();
        envelope.truncated = true;
    }

    while (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > MAX_SLICE_OUTPUT_BYTES && envelope.unresolved.length > 0) {
        envelope.unresolved.pop();
        envelope.truncated = true;
    }

    return envelope;
}

/**
 * Generic zero-daemon context slicer over tracked source blobs (TS/JS/etc.) returning the
 * exact same bounded `SliceEnvelope` (<= 8 entries, <= 8 callers, <= 64 KiB, <= 5s) (PL-2 R-4).
 */
export function sliceGenericProject(request: SliceRequest): SliceEnvelope {
    const timeoutMs = Math.min(DEFAULT_SLICE_TIMEOUT_MS, Math.max(100, request.timeoutMs ?? DEFAULT_SLICE_TIMEOUT_MS));
    const deadlineMs = Date.now() + timeoutMs;
    const realRoot = realpathSync(resolve(request.root));
    const files = walkRegularFiles(realRoot, request.trackedFiles, deadlineMs);
    const query = request.query.trim();
    const registeredCases = request.registeredCases ?? [];
    const fileHashes: [string, Oid][] = [];
    const decls: { path: string; blobSha: Oid; qualifiedSymbol: string; shortName: string; byteSpan: Span }[] = [];
    const calls: { callee: string; path: string; blobSha: Oid; byteSpan: Span }[] = [];
    const tests: { path: string; blobSha: Oid; text: string }[] = [];

    for (const rel of files) {
        if (Date.now() > deadlineMs) {
            throw new Error(`generic slicer timed out after ${timeoutMs}ms`);
        }
        const bytes = readFileSync(join(realRoot, rel));

        if (bytes.includes(0)) continue; // Skip binary blobs
        const blobSha = gitBlobSha(bytes);
        const text = bytes.toString('utf8');

        fileHashes.push([rel, blobSha]);
        if (rel.toLowerCase().includes('test')) {
            tests.push({ path: rel, blobSha, text });
        }

        // Match exported/named functions, classes, and methods.
        const declRe = /(?:export\s+)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
        let m: RegExpExecArray | null;

        while ((m = declRe.exec(text)) !== null) {
            const name = m[1]!;
            const startByte = Buffer.byteLength(text.slice(0, m.index), 'utf8');
            const endChar = Math.min(text.length, m.index + 512);
            const endByte = Buffer.byteLength(text.slice(0, endChar), 'utf8');

            decls.push({ path: rel, blobSha, qualifiedSymbol: `${rel}:${name}`, shortName: name, byteSpan: [startByte, endByte] });
        }

        if (query !== '') {
            const callRe = new RegExp(`\\b${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`, 'g');
            let cm: RegExpExecArray | null;

            while ((cm = callRe.exec(text)) !== null) {
                const startByte = Buffer.byteLength(text.slice(0, cm.index), 'utf8');
                const endByte = startByte + Buffer.byteLength(cm[0], 'utf8');

                calls.push({ callee: query, path: rel, blobSha, byteSpan: [startByte, endByte] });
            }
        }
    }

    const tree = digestOfJson({ version: 1, files: fileHashes });
    const matched = query === ''
        ? decls
        : decls.filter((d) => d.shortName === query || d.qualifiedSymbol === query || d.qualifiedSymbol.endsWith(`:${query}`));
    let truncated = matched.length > MAX_SLICE_ITEMS;
    const selected = matched.slice(0, MAX_SLICE_ITEMS);
    const unresolved: UnresolvedLink[] = [];
    const isAmbiguous = query !== '' && !query.includes(':') && matched.length > 1;

    if (isAmbiguous) {
        unresolved.push({ symbol: query, reason: `ambiguous symbol matched ${matched.length} declarations`, path: null, byteSpan: null });
    } else if (query !== '' && matched.length === 0) {
        unresolved.push({ symbol: query, reason: 'no static declaration matched query', path: null, byteSpan: null });
    }

    const items: Slice[] = selected.map((decl) => {
        const matchingCallers = calls
            .filter((c) => c.callee === decl.shortName && !(c.path === decl.path && c.byteSpan[0] >= decl.byteSpan[0] && c.byteSpan[0] <= decl.byteSpan[1]));

        if (matchingCallers.length > MAX_SLICE_CALLERS) {
            truncated = true;
        }
        const callers: SliceRef[] = matchingCallers
            .slice(0, MAX_SLICE_CALLERS)
            .map((c) => ({ path: c.path, blobSha: c.blobSha, qualifiedSymbol: null, byteSpan: c.byteSpan }));

        let nearestTest: SliceRef | null = null;
        let bestRank: readonly [number, number, number, number] | null = null;
        const srcStem = decl.path.split('/').pop()?.replace(/\.[a-z]+$/i, '') ?? '';

        const compareRank = (
            a: readonly [number, number, number, number],
            b: readonly [number, number, number, number],
        ): number => {
            for (let i = 0; i < 4; i += 1) {
                if (a[i]! !== b[i]!) return a[i]! - b[i]!;
            }

            return 0;
        };

        for (const t of tests) {
            const hasRegisteredCase = registeredCases.some((cid) => t.text.includes(cid)) ? 1 : 0;
            const hasDirectSymbol = t.text.includes(decl.shortName) ? 1 : 0;
            const hasStemMatch = srcStem !== '' && (t.path.split('/').pop() ?? '').includes(srcStem) ? 1 : 0;
            const prox = pathProximityScore(decl.path, t.path);

            if (hasRegisteredCase > 0 || hasDirectSymbol > 0 || hasStemMatch > 0 || prox > 0) {
                const rank: readonly [number, number, number, number] = [hasRegisteredCase, hasDirectSymbol, hasStemMatch, prox];
                const cmp = bestRank === null ? 1 : compareRank(rank, bestRank);

                if (cmp > 0 || (cmp === 0 && nearestTest !== null && t.path < nearestTest.path)) {
                    bestRank = rank;
                    nearestTest = { path: t.path, blobSha: t.blobSha, qualifiedSymbol: null, byteSpan: [0, Math.min(Buffer.byteLength(t.text, 'utf8'), 256)] };
                }
            }
        }

        return {
            path: decl.path,
            blobSha: decl.blobSha,
            qualifiedSymbol: decl.qualifiedSymbol,
            byteSpan: decl.byteSpan,
            resolution: isAmbiguous ? 'possible' : 'resolved',
            callers,
            nearestTest,
            positiveExample: null,
            negativeExample: null,
        };
    });

    return enforceEnvelopeByteCap({ tree, items, truncated, unresolved });
}

/**
 * Builds minimal read-only `bwrap` arguments for running PHP against ONLY `/workspace`
 * and `/slicer/slice-php.php`, NEVER mounting `--ro-bind / /` or exposing host home/tmp/var.
 */
function buildMinimalPhpBwrapArgs(absRoot: string, phpBin: string): string[] {
    const args: string[] = [];

    const mountOrSymlink = (p: string): void => {
        try {
            const st = lstatSync(p);

            if (st.isSymbolicLink()) {
                args.push('--symlink', readlinkSync(p), p);
            } else {
                args.push('--ro-bind', p, p);
            }
        } catch {
            // Optional path absent on this distro.
        }
    };

    // Minimal OS runtime for executing PHP binary without exposing `/` or `/home`.
    mountOrSymlink('/usr');
    mountOrSymlink('/lib');
    mountOrSymlink('/lib64');
    mountOrSymlink('/bin');
    mountOrSymlink('/etc/php');
    mountOrSymlink('/etc/alternatives');
    mountOrSymlink('/etc/ld.so.cache');
    mountOrSymlink('/etc/ld.so.conf');
    mountOrSymlink('/etc/ld.so.conf.d');
    mountOrSymlink('/etc/localtime');

    // If a custom PHP binary lives outside `/usr` or `/bin`, bind it read-only.
    if (!phpBin.startsWith('/usr/') && !phpBin.startsWith('/bin/') && existsSync(phpBin)) {
        args.push('--ro-bind', phpBin, phpBin);
    }

    args.push(
        '--dev', '/dev',
        '--proc', '/proc',
        '--tmpfs', '/tmp',
        '--ro-bind', SLICE_PHP_SCRIPT, '/slicer/slice-php.php',
        '--ro-bind', absRoot, '/workspace',
        '--unshare-net',
        '--clearenv',
        '--setenv', 'PATH', '/usr/bin:/bin',
        '--die-with-parent',
        '--chdir', '/workspace',
        '--',
        phpBin,
        '/slicer/slice-php.php',
    );

    return args;
}

/**
 * Invokes the zero-daemon PHP/Laravel context slicer (`scripts/slice-php.php`) via one
 * bounded JSON stdin request inside a minimal isolated read-only `bwrap` mount namespace.
 * Refuses bare host execution when `bwrap` isolation is unavailable (PL-2 R-4).
 */
export function slicePhpProject(request: SliceRequest): SliceEnvelope {
    const totalTimeoutMs = Math.min(DEFAULT_SLICE_TIMEOUT_MS, Math.max(100, request.timeoutMs ?? DEFAULT_SLICE_TIMEOUT_MS));
    const deadlineMs = Date.now() + totalTimeoutMs;
    const remainingMs = (): number => deadlineMs - Date.now();

    const checkIsolation = request.checkIsolationAvailable ?? ((budgetMs?: number) => bwrapReadOnlyWorks(budgetMs));
    const probeBudget = remainingMs();

    if (probeBudget <= 0) {
        throw new Error(`slice-php.php exceeded ${totalTimeoutMs}ms end-to-end budget before isolation probe`);
    }

    if (!checkIsolation(probeBudget)) {
        throw new Error('slice-php.php requires bwrap read-only isolation; refusing bare host execution');
    }

    if (remainingMs() <= 0) {
        throw new Error(`slice-php.php exceeded ${totalTimeoutMs}ms end-to-end budget after isolation probe`);
    }

    const realRoot = realpathSync(resolve(request.root));
    const phpBin = request.phpBinary
        ?? (existsSync('/usr/bin/php') ? '/usr/bin/php' : (spawnSync('which', ['php'], { encoding: 'utf8', timeout: Math.max(1, remainingMs()) }).stdout.trim() || '/usr/bin/php'));

    if (remainingMs() <= 0) {
        throw new Error(`slice-php.php exceeded ${totalTimeoutMs}ms end-to-end budget before tracked-file validation`);
    }

    const safeTracked = request.trackedFiles === undefined
        ? undefined
        : request.trackedFiles
            .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, ''))
            .filter((p) => {
                if (remainingMs() <= 0) {
                    throw new Error(`slice-php.php exceeded ${totalTimeoutMs}ms end-to-end budget during tracked-file validation`);
                }

                return isRegularWithinRoot(realRoot, p);
            });

    const args = buildMinimalPhpBwrapArgs(realRoot, phpBin);
    const childBudgetMs = remainingMs();

    if (childBudgetMs <= 0) {
        throw new Error(`slice-php.php exceeded ${totalTimeoutMs}ms end-to-end budget before child launch`);
    }

    const payload = JSON.stringify({
        root: '/workspace',
        query: request.query,
        timeoutMs: childBudgetMs,
        registeredCases: request.registeredCases ?? [],
        ...(safeTracked === undefined ? {} : { trackedFiles: safeTracked }),
    });

    const spawnBudgetMs = remainingMs();

    if (spawnBudgetMs <= 0) {
        throw new Error(`slice-php.php exceeded ${totalTimeoutMs}ms end-to-end budget before bwrap spawn`);
    }

    const res = spawnSync('bwrap', args, {
        cwd: realRoot,
        input: payload,
        encoding: 'utf8',
        shell: false,
        timeout: spawnBudgetMs,
        maxBuffer: MAX_SLICE_OUTPUT_BYTES + 4096,
    });

    if (res.error !== undefined || res.status !== 0) {
        const detail = res.error?.message || (res.stderr || '').trim() || `exit ${String(res.status)}`;

        throw new Error(`slice-php.php failed: ${detail}`);
    }

    const outBytes = Buffer.byteLength(res.stdout, 'utf8');

    if (outBytes > MAX_SLICE_OUTPUT_BYTES) {
        throw new Error(`slice-php.php output exceeded ${MAX_SLICE_OUTPUT_BYTES} bytes (${outBytes})`);
    }

    const parsed = JSON.parse(res.stdout) as SliceEnvelope;

    if (parsed.items.length > MAX_SLICE_ITEMS) {
        parsed.items = parsed.items.slice(0, MAX_SLICE_ITEMS);
        parsed.truncated = true;
    }

    for (const item of parsed.items) {
        if (item.callers.length > MAX_SLICE_CALLERS) {
            item.callers = item.callers.slice(0, MAX_SLICE_CALLERS);
            parsed.truncated = true;
        }
    }

    return enforceEnvelopeByteCap({
        tree: parsed.tree,
        items: parsed.items,
        truncated: parsed.truncated,
        unresolved: parsed.unresolved,
    });
}
