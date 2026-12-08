import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
    gitBlobSha,
    PrivateEditExecutor,
} from '../src/edits.ts';
import type { EffectKey, RegisteredTicket } from '../src/edits.ts';

describe('Wave 2 local edits, atomic hosted patches, and idempotent replay (PL-2 R-3)', () => {
    it('enforces exact spans, UTF-8 boundaries, BOM/CRLF/newline preservation, NUL rejection, mandatory member reparse, persisted fences, and multi-event recovery [pl-2:R-3]', () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-pl2-edits-'));

        try {
            const ws = join(workDir, 'ws');
            const manifestDir = join(workDir, 'manifest');

            mkdirSync(join(ws, 'src'), { recursive: true });
            const initialText = 'const tag = "🚀";\r\nfunction calc(x) {\r\n  return x + 1;\r\n}';
            const filePath = join(ws, 'src/calc.ts');

            writeFileSync(filePath, initialText, 'utf8');
            const initialBuf = readFileSync(filePath);
            const initialSha = gitBlobSha(initialBuf);
            const executor = new PrivateEditExecutor(ws, manifestDir);
            const tickets = new Map<string, RegisteredTicket>([
                ['T-1', {
                    ticket: 'T-1',
                    path: 'src/calc.ts',
                    blobSha: initialSha,
                    authorizedSpan: [0, initialBuf.byteLength],
                    completeMemberRead: true,
                    completeFileRead: false,
                    qualifiedSymbol: 'calc',
                }],
            ]);

            // 1. Mid-UTF-8 byte boundary rejected.
            const emojiByteStart = initialBuf.indexOf(Buffer.from('🚀', 'utf8'));
            const badUtf8 = executor.apply({
                effectKey: [['run-e', 0, 'edit', 1], 1, 1, 1],
                tickets,
                proposal: { kind: 'span', ticket: 'T-1', blobSha: initialSha, span: [emojiByteStart + 1, emojiByteStart + 3], old: 'xx', replacement: 'yy' },
            });
            assert.equal(badUtf8.ok, false);
            if (!badUtf8.ok) assert.equal(badUtf8.code, 'invalid_utf8_boundary');

            // 2. Span edit changing final-newline state rejected!
            const badEofNl = executor.apply({
                effectKey: [['run-e', 0, 'edit', 1], 1, 1, 2],
                tickets,
                proposal: { kind: 'span', ticket: 'T-1', blobSha: initialSha, span: [initialBuf.byteLength - 1, initialBuf.byteLength], old: '}', replacement: '}\n' },
            });
            assert.equal(badEofNl.ok, false);

            // 3. Replacement containing NUL byte rejected!
            const nulEdit = executor.apply({
                effectKey: [['run-e', 0, 'edit', 1], 1, 1, 3],
                tickets,
                proposal: { kind: 'span', ticket: 'T-1', blobSha: initialSha, span: [0, 5], old: 'const', replacement: 'le\0t!' },
            });
            assert.equal(nulEdit.ok, false);
            if (!nulEdit.ok) assert.equal(nulEdit.code, 'security_violation');

            // 4. Whole-member edit WITHOUT verifyReparse hook rejected!
            const noReparse = executor.apply({
                effectKey: [['run-e', 0, 'edit', 1], 1, 1, 4],
                tickets,
                proposal: { kind: 'member', ticket: 'T-1', blobSha: initialSha, replacement: 'new' },
            });
            assert.equal(noReparse.ok, false);
            if (!noReparse.ok) assert.equal(noReparse.code, 'reparse_failed');

            // 5. Two consecutive valid edits queue BOTH pending events AND preserve replay idempotency!
            const key1: EffectKey = [['run-e', 0, 'edit', 1], 1, 1, 5];
            const prop1 = {
                kind: 'anchor' as const,
                ticket: 'T-1',
                blobSha: initialSha,
                before: 'return ',
                old: 'x + 1',
                after: ';',
                replacement: 'x + 2',
            };
            const res1 = executor.apply({ effectKey: key1, tickets, proposal: prop1 });
            assert.equal(res1.ok, true);
            assert.equal(
                readFileSync(filePath, 'utf8'),
                'const tag = "🚀";\r\nfunction calc(x) {\r\n  return x + 2;\r\n}',
            );

            // Replay SAME EffectKey -> returns original receipt even after blob changed!
            const replayed = executor.apply({ effectKey: key1, tickets, proposal: prop1 });
            assert.equal(replayed.ok, true);
            if (replayed.ok) assert.equal(replayed.receipt.replayed, true);

            // Divergent body -> fails!
            const divergent = executor.apply({ effectKey: key1, tickets, proposal: { ...prop1, replacement: 'x + 99' } });
            assert.equal(divergent.ok, false);
            if (!divergent.ok) assert.equal(divergent.code, 'divergent_replay');

            // Apply second edit -> BOTH events must survive in pendingEvents queue!
            const sha2 = gitBlobSha(readFileSync(filePath));
            const buf2 = readFileSync(filePath);
            tickets.set('T-2', { ticket: 'T-2', path: 'src/calc.ts', blobSha: sha2, authorizedSpan: [0, buf2.byteLength] });
            const key2: EffectKey = [['run-e', 0, 'edit', 1], 1, 1, 6];
            const res2 = executor.apply({
                effectKey: key2,
                tickets,
                proposal: { kind: 'anchor', ticket: 'T-2', blobSha: sha2, before: 'return ', old: 'x + 2', after: ';', replacement: 'x + 3' },
            });
            assert.equal(res2.ok, true);

            const recovered: string[] = [];
            assert.equal(executor.recoverPendingEvents((e) => recovered.push(e.effectKeyString)), 2, 'must retain and recover BOTH pending events');
            assert.equal(recovered.length, 2);
            assert.equal(executor.recoverPendingEvents(() => {}), 0);

            // 6. Persisted epoch fence survives across a brand-new PrivateEditExecutor instance!
            executor.fenceEpoch(2);
            const freshExecutor = new PrivateEditExecutor(ws, manifestDir);
            const late = freshExecutor.apply({
                effectKey: [['run-e', 0, 'edit', 1], 1, 2, 1],
                tickets,
                proposal: prop1,
            });
            assert.equal(late.ok, false);
            if (!late.ok) assert.equal(late.code, 'fenced');
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('guarantees zero partial effects on EACCES on file B, preserves UTF-8 BOM + per-line CRLF, and handles empty-file LF addition [pl-2:R-3]', () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-pl2-hosted-patch-'));

        try {
            const ws = join(workDir, 'ws');
            const manifestDir = join(workDir, 'manifest');

            mkdirSync(join(ws, 'src'), { recursive: true });
            const fileA = join(ws, 'src/a.ts');
            const fileB = join(ws, 'src/b.ts');
            const fileEmpty = join(ws, 'src/empty.ts');

            // File A has UTF-8 BOM + line 1 CRLF + line 2 LF!
            const origABuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('const l1 = 1;\r\nconst l2 = 2;\n', 'utf8')]);
            const origB = 'export const b = 10;\nexport const b2 = 20;\n';

            writeFileSync(fileA, origABuf);
            writeFileSync(fileB, origB);
            writeFileSync(fileEmpty, '');

            const shaA = gitBlobSha(origABuf);
            const shaB = gitBlobSha(Buffer.from(origB));
            const shaEmpty = gitBlobSha(Buffer.alloc(0));

            const executor = new PrivateEditExecutor(ws, manifestDir);
            const tickets = new Map<string, RegisteredTicket>([
                ['TA', { ticket: 'TA', path: 'src/a.ts', blobSha: shaA, authorizedSpan: [0, origABuf.byteLength] }],
                ['TB', { ticket: 'TB', path: 'src/b.ts', blobSha: shaB, authorizedSpan: [0, origB.length] }],
                ['TE', { ticket: 'TE', path: 'src/empty.ts', blobSha: shaEmpty, authorizedSpan: [0, 0] }],
            ]);

            const twoFileDiff = [
                '--- a/src/a.ts',
                '+++ b/src/a.ts',
                '@@ -1,2 +1,2 @@',
                ' const l1 = 1;',
                '-const l2 = 2;',
                '+const l2 = 42;',
                '--- a/src/b.ts',
                '+++ b/src/b.ts',
                '@@ -1,2 +1,2 @@',
                '-export const b = 10;',
                '+export const b = 99;',
                ' export const b2 = 20;',
                '',
            ].join('\n');

            // 1. Make file B read-only (EACCES on second write): file A MUST remain 100% UNTOUCHED!
            chmodSync(fileB, 0o444);
            try {
                const eaccesRes = executor.apply({
                    effectKey: [['run-p', 0, 'edit', 1], 1, 1, 1],
                    tickets,
                    proposal: {
                        kind: 'patch',
                        files: [{ ticket: 'TA', blobSha: shaA }, { ticket: 'TB', blobSha: shaB }],
                        unifiedDiff: twoFileDiff,
                    },
                });
                assert.equal(eaccesRes.ok, false);
                assert.deepEqual(readFileSync(fileA), origABuf, 'file A MUST stay untouched when file B hits EACCES');
                assert.equal(readFileSync(fileB, 'utf8'), origB);
            } finally {
                chmodSync(fileB, 0o644);
            }

            // 2. Now apply the valid 2-file patch -> BOM and line 1's exact CRLF MUST be preserved verbatim!
            const okPatch = executor.apply({
                effectKey: [['run-p', 0, 'edit', 1], 1, 1, 2],
                tickets,
                proposal: {
                    kind: 'patch',
                    files: [{ ticket: 'TA', blobSha: shaA }, { ticket: 'TB', blobSha: shaB }],
                    unifiedDiff: twoFileDiff,
                },
            });
            assert.equal(okPatch.ok, true);
            const afterA = readFileSync(fileA);
            assert.equal(afterA[0] === 0xef && afterA[1] === 0xbb && afterA[2] === 0xbf, true, 'UTF-8 BOM must be preserved');
            assert.equal(afterA.subarray(3).toString('utf8'), 'const l1 = 1;\r\nconst l2 = 42;\n', 'untouched line 1 CRLF must be preserved byte-for-byte');
            assert.equal(readFileSync(fileB, 'utf8'), 'export const b = 99;\nexport const b2 = 20;\n');

            // 3. Adding first line to an empty file preserves terminal LF!
            const emptyPatch = executor.apply({
                effectKey: [['run-p', 0, 'edit', 1], 1, 1, 3],
                tickets,
                proposal: {
                    kind: 'patch',
                    files: [{ ticket: 'TE', blobSha: shaEmpty }],
                    unifiedDiff: '--- a/src/empty.ts\n+++ b/src/empty.ts\n@@ -0,0 +1,1 @@\n+export const hello = 1;\n',
                },
            });
            assert.equal(emptyPatch.ok, true);
            assert.equal(readFileSync(fileEmpty, 'utf8'), 'export const hello = 1;\n', 'adding first line to empty file must keep terminal LF');

            // 4. Symlink target rejected!
            symlinkSync(fileA, join(ws, 'src/link.ts'));
            tickets.set('TL', { ticket: 'TL', path: 'src/link.ts', blobSha: gitBlobSha(afterA), authorizedSpan: [0, afterA.byteLength] });
            const symPatch = executor.apply({
                effectKey: [['run-p', 0, 'edit', 1], 1, 1, 4],
                tickets,
                proposal: {
                    kind: 'patch',
                    files: [{ ticket: 'TL', blobSha: gitBlobSha(afterA) }],
                    unifiedDiff: '--- a/src/link.ts\n+++ b/src/link.ts\n@@ -1,1 +1,1 @@\n-const l1 = 1;\n+const l1 = 2;\n',
                },
            });
            assert.equal(symPatch.ok, false);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
