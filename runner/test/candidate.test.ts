import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
    deliverScopedPlanningReport,
    PrivateCandidateSession,
    ScopedNoteChannel,
    withIsolatedBaseline,
} from '../src/candidate.ts';
import { cleanGitEnv } from '../src/ownership.ts';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env: cleanGitEnv(), encoding: 'utf8' }).trim();
}

describe('Wave 1 private candidate capture, scoped reports, and note channel (PL-1 R-3)', () => {
    it('isolates read-only builders and captures two consecutive fixes to the same file as separate private checkpoints [pl-1:R-3]', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-pl1-capture-'));

        try {
            const repo = join(workDir, 'repo');

            mkdirSync(join(repo, 'app'), { recursive: true });
            git(repo, 'init', '--quiet', '--initial-branch=develop');
            git(repo, 'config', 'user.email', 'test@example.com');
            git(repo, 'config', 'user.name', 'Test');
            writeFileSync(join(repo, 'app/calc.ts'), 'export const tax = (x: number) => x;\n');
            writeFileSync(join(repo, 'ladstack.json'), '{"defaultProfile":"anthropic-opus-5.5","gate":["true"]}\n');
            git(repo, 'add', '--all');
            git(repo, 'commit', '--quiet', '-m', ':tada: Base commit');
            const baseOid = git(repo, 'rev-parse', 'HEAD');

            // 1. Read-only builder workspace is enforced read-only on disk (no .git inside workspaceDir,
            //    writes fail with EACCES), and canonical repo stays 100% untouched!
            const roSession = PrivateCandidateSession.create(repo, baseOid, {
                scratchRoot: workDir,
                allowed: 'read-only',
            });

            try {
                assert.equal(existsSync(join(roSession.workspaceDir, '.git')), false, 'controller .git must live outside builder workspace');
                assert.throws(
                    () => writeFileSync(join(roSession.workspaceDir, 'app/calc.ts'), 'mutated\n'),
                    /EACCES|EPERM/,
                    'read-only workspace must reject file writes at OS level',
                );
                assert.throws(
                    () => roSession.captureCheckpoint(':bug: Illegal write'),
                    /read-only builder cannot capture commits/i,
                );
                assert.equal(git(repo, 'rev-parse', 'HEAD'), baseOid);
                assert.equal(git(repo, 'status', '--porcelain'), '');
            } finally {
                roSession.dispose();
            }

            // 2. Two consecutive fixes touching the EXACT same file (`app/calc.ts`) capture as two
            //    distinct private checkpoints (`C1` -> `C2`), while frozen `ladstack.json` (including rename!) is blocked!
            const codeSession = PrivateCandidateSession.create(repo, baseOid, {
                scratchRoot: workDir,
                allowed: 'code',
                writablePaths: ['app/'],
                immutablePaths: ['ladstack.json'],
            });

            try {
                assert.equal(existsSync(join(codeSession.workspaceDir, '.git')), false, 'controller .git must live outside builder workspace');

                // Rename of frozen file into writable dir MUST be caught on origin AND rolled back!
                renameSync(join(codeSession.workspaceDir, 'ladstack.json'), join(codeSession.workspaceDir, 'app/moved.json'));
                assert.throws(
                    () => codeSession.captureCheckpoint(':wrench: Rename frozen'),
                    /immutable\/frozen/i,
                );
                renameSync(join(codeSession.workspaceDir, 'app/moved.json'), join(codeSession.workspaceDir, 'ladstack.json'));
                // Frozen path violation blocked before staging.
                writeFileSync(join(codeSession.workspaceDir, 'ladstack.json'), '{"hacked":true}\n');
                assert.throws(
                    () => codeSession.captureCheckpoint(':wrench: Touch frozen'),
                    /immutable\/frozen/i,
                );
                // Restore frozen file, apply Fix 1 to `app/calc.ts`.
                writeFileSync(join(codeSession.workspaceDir, 'ladstack.json'), '{"defaultProfile":"anthropic-opus-5.5","gate":["true"]}\n');
                writeFileSync(join(codeSession.workspaceDir, 'app/calc.ts'), 'export const tax = (x: number) => Math.round(x * 1.1);\n');
                const c1 = codeSession.captureCheckpoint(':bug: Fix F-1 tax rate');

                assert.equal(c1.sequence, 1);
                assert.equal(c1.parentOid, baseOid);
                assert.deepEqual(c1.changedPaths, ['app/calc.ts']);

                // Apply Fix 2 to the SAME file (`app/calc.ts`) and capture as separate checkpoint `C2`.
                writeFileSync(join(codeSession.workspaceDir, 'app/calc.ts'), 'export const tax = (x: number) => Math.max(0, Math.round(x * 1.1));\n');
                const c2 = codeSession.captureCheckpoint(':bug: Fix F-2 negative clamp');

                assert.equal(c2.sequence, 2);
                assert.equal(c2.parentOid, c1.oid);
                assert.notEqual(c2.oid, c1.oid);
                assert.notEqual(c2.treeOid, c1.treeOid);
                assert.deepEqual(c2.changedPaths, ['app/calc.ts']);
                assert.equal(codeSession.checkpoints.length, 2);

                // Canonical checkout is STILL untouched on baseOid!
                assert.equal(git(repo, 'rev-parse', 'HEAD'), baseOid);
                assert.equal(readFileSync(join(repo, 'app/calc.ts'), 'utf8'), 'export const tax = (x: number) => x;\n');

                // Export objects into destination repo under private ref without advancing `develop`.
                const exported = codeSession.exportObjectsTo(repo);

                assert.equal(exported.tipOid, c2.oid);
                assert.equal(git(repo, 'rev-parse', 'develop'), baseOid, 'public branch develop must not move on private export');
                assert.equal(git(repo, 'rev-parse', exported.privateRef), c2.oid);

                // Isolated baseline replay overlays ONLY test files onto `baseOid` without mutating `repo`.
                writeFileSync(join(codeSession.workspaceDir, 'app/calc.test.ts'), '// new test\n');
                const seen = await withIsolatedBaseline(repo, codeSession.workspaceDir, baseOid, ['app/calc.test.ts'], (isoDir) => ({
                    hasOverlayTest: existsSync(join(isoDir, 'app/calc.test.ts')),
                    calcAtBaseline: readFileSync(join(isoDir, 'app/calc.ts'), 'utf8'),
                }));

                assert.equal(seen.hasOverlayTest, true);
                assert.equal(seen.calcAtBaseline, 'export const tax = (x: number) => x;\n');
                assert.equal(existsSync(join(repo, 'app/calc.test.ts')), false, 'canonical repo must stay clean after isolated baseline replay');
            } finally {
                codeSession.dispose();
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('delivers validated scoped planning reports and durable acknowledged note channels [pl-1:R-3]', () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-pl1-reports-notes-'));

        try {
            // 1. Quality-audit template requires all 4 graded areas (grade + substantive reason) + clean & unreviewed areas.
            const qaDelivery = deliverScopedPlanningReport({
                workspaceRoot: workDir,
                reportPath: 'docs/audits/q-1.md',
                allowedPrefixes: ['docs/audits/'],
                template: 'quality-audit',
                content: [
                    '# Quality Audit',
                    '- Architecture and DDD: A- (clean layering between kernel and drivers)',
                    '- Workflow correctness: A (all transitions verified against state invariants)',
                    '- Security: A (read-only confinement holds across all adapters)',
                    '- Test proof: A- (all witnesses executed with assertion counts)',
                    '## Clean and unreviewed areas',
                    'Clean: kernel, state. Unreviewed: none.',
                ].join('\n'),
            });

            assert.equal(qaDelivery.path, 'docs/audits/q-1.md');
            assert.match(qaDelivery.digest, /^[a-f0-9]{64}$/);

            // Area names + "clean" with NO grades/reasons -> rejected!
            assert.throws(
                () => deliverScopedPlanningReport({
                    workspaceRoot: workDir,
                    reportPath: 'docs/audits/q-ungraded.md',
                    allowedPrefixes: ['docs/audits/'],
                    template: 'quality-audit',
                    content: 'Architecture and DDD, Workflow correctness, Security, Test proof — clean, unreviewed.',
                }),
                /missing an explicit grade/i,
            );

            // Missing required area -> rejected!
            assert.throws(
                () => deliverScopedPlanningReport({
                    workspaceRoot: workDir,
                    reportPath: 'docs/audits/q-bad.md',
                    allowedPrefixes: ['docs/audits/'],
                    template: 'quality-audit',
                    content: '# Quality Audit\n- Security: A (confinement verified)\n## Clean and unreviewed areas',
                }),
                /missing required graded area/i,
            );

            // Empty allowedPrefixes -> rejected!
            assert.throws(
                () => deliverScopedPlanningReport({
                    workspaceRoot: workDir,
                    reportPath: 'docs/audits/q-empty.md',
                    allowedPrefixes: [],
                    template: 'quality-audit',
                    content: 'irrelevant',
                }),
                /non-empty allowedPrefixes/i,
            );

            // Symlinked parent directory -> rejected!
            const outsideDir = mkdtempSync(join(tmpdir(), 'lad-outside-'));

            try {
                mkdirSync(join(workDir, 'docs'), { recursive: true });
                symlinkSync(outsideDir, join(workDir, 'docs/sym-audits'));
                assert.throws(
                    () => deliverScopedPlanningReport({
                        workspaceRoot: workDir,
                        reportPath: 'docs/sym-audits/escape.md',
                        allowedPrefixes: ['docs/sym-audits/'],
                        template: 'punchlist-review',
                        content: 'Verdict: ready.\n## Required changes\nNone.\n## Sound tasks\nAll sound.',
                    }),
                    /symlink/i,
                );
            } finally {
                rmSync(outsideDir, { recursive: true, force: true });
            }

            // Punchlist-review template requires verdict first + required changes + sound tasks.
            const prDelivery = deliverScopedPlanningReport({
                workspaceRoot: workDir,
                reportPath: 'docs/audits/pr-1.md',
                allowedPrefixes: ['docs/audits/'],
                template: 'punchlist-review',
                content: [
                    'Verdict: ready to run after minor adjustment.',
                    '## Required changes',
                    'None blocking.',
                    '## Sound tasks',
                    'Tasks 1-3 are sound.',
                ].join('\n'),
            });

            assert.equal(prDelivery.path, 'docs/audits/pr-1.md');

            // Path traversal outside workspace or allowed prefix -> rejected!
            assert.throws(
                () => deliverScopedPlanningReport({
                    workspaceRoot: workDir,
                    reportPath: '../escape.md',
                    allowedPrefixes: ['docs/audits/'],
                    template: 'punchlist-review',
                    content: 'Verdict: ready.\n## Required changes\nNone.\n## Sound tasks\nAll sound.',
                }),
                /safe relative path/i,
            );

            // 2. ScopedNoteChannel: durable acknowledgment + exact journal recordId reconciliation on add AND close!
            const runDir = join(workDir, 'run-state');
            const ch = new ScopedNoteChannel(runDir, 'pay.v2', 'build', 1);
            const ack1 = ch.add({ type: 'out-of-scope', text: 'Follow up on legacy tax table.', file: 'app/tax.ts', line: 42 });

            assert.equal(ack1.ok, true);
            assert.equal(ack1.noteId, 'N-1');
            assert.equal(ch.openNotes().length, 1);

            const closeAck = ch.close({ id: 'N-1', how: 'moved', reason: 'Tracked in PL-2.' });

            assert.equal(closeAck.ok, true);
            assert.equal(ch.openNotes().length, 0);
            assert.equal(ch.list()[0]!.status, 'moved');

            // Verify BOTH add AND close receipts match the EXACT persisted JSONL journal recordIds!
            const journalLines = readFileSync(ch.filePath, 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line) as { kind: string; recordId: string; id: string });

            assert.equal(journalLines.length, 2);
            assert.equal(journalLines[0]!.kind, 'note');
            assert.equal(journalLines[0]!.recordId, ack1.recordId);
            assert.equal(journalLines[1]!.kind, 'close');
            assert.equal(journalLines[1]!.recordId, closeAck.recordId);

            // Double-close and unknown-note close both fail closed!
            assert.throws(() => ch.close({ id: 'N-1', how: 'fixed', reason: 'Already closed.' }), /already closed/i);
            assert.throws(() => ch.close({ id: 'N-99', how: 'fixed', reason: 'Unknown.' }), /no note N-99/i);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
