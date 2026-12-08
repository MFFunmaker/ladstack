import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateProofWitness, matchesPathPattern, parseJUnitReport, proofChecks, verifyTask } from '../src/checks.ts';
import { planRun } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { extendRun, savePunchListCopy } from '../src/extend.ts';
import { unresolvedCriticalSubjects } from '../src/findings.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { readLedger, recordDecision } from '../src/ledger.ts';
import { findingOrigins } from '../src/origins.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import { publish } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { partitionRareCriticalQuestions } from '../src/run.ts';
import { checkoutStateDirectory, readRepositoryActivePointer, repositoryStateDirectory, RunStore } from '../src/state.ts';
import type { RunState } from '../src/state.ts';

function git(cwd: string, ...args: string[]): string {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });

    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);

    return res.stdout.trim();
}

function initMinimalRepo(prefix: string): string {
    const root = mkdtempSync(join(tmpdir(), prefix));

    git(root, 'init', '--quiet', '--initial-branch=develop');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Base');

    return root;
}

function writeReadOnlyPunchList(dir: string, id: string): string {
    const file = join(dir, `${id}.json`);
    const doc: PunchList = {
        schemaVersion: 1,
        id,
        kind: 'chore',
        title: `Plan ${id}`,
        goal: 'Inspect.',
        authority: [{ path: 'ladstack.json', governs: 'config' }],
        tasks: [{
            id: 'inspect',
            title: 'Inspect',
            mode: 'AUDIT',
            goal: 'Inspect.',
            allowed: 'read-only',
            steps: ['Inspect.'],
            outcomes: ['Done.'],
        }],
    };

    writeFileSync(file, JSON.stringify(doc, null, 2));

    return file;
}

describe('Closing Audit 7 independent witnesses', () => {
    it('preserves an unreadable held active-run pointer across leased recovery instead of promoting an older completed run (AU-54)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const root = initMinimalRepo('lad-a7-au54-');
        const ownerXdg = mkdtempSync(join(tmpdir(), 'lad-a7-au54-owner-'));
        const otherXdg = mkdtempSync(join(tmpdir(), 'lad-a7-au54-other-'));
        const listDir = mkdtempSync(join(tmpdir(), 'lad-a7-au54-lists-'));
        const planFile = writeReadOnlyPunchList(listDir, 'compete');
        let activeStateFile: string | null = null;

        try {
            // 1. Older completed run in otherXdg.
            process.env['XDG_STATE_HOME'] = otherXdg;
            const oldStore = RunStore.reserve(root);
            oldStore.save({
                runId: oldStore.runId,
                repository: root,
                createdAt: '2023-01-01T00:00:00.000Z',
                status: 'done',
                reason: null,
                punchLists: [],
            });

            // 2. Active held run in ownerXdg.
            process.env['XDG_STATE_HOME'] = ownerXdg;
            const heldStore = RunStore.reserve(root);
            heldStore.save({
                runId: heldStore.runId,
                repository: root,
                createdAt: '2026-01-01T00:00:00.000Z',
                status: 'held',
                reason: 'held for review',
                punchLists: [],
            });
            activeStateFile = join(heldStore.directory, 'state.json');

            assert.equal(readRepositoryActivePointer(root)?.runId, heldStore.runId);
            assert.equal(readRepositoryActivePointer(root)?.status, 'held');

            // 3. Make the active held state.json present on disk yet unreadable (chmod 000 -> EACCES).
            chmodSync(activeStateFile, 0o000);

            // 4. Switch to otherXdg and run leased recovery + competing preflight.
            process.env['XDG_STATE_HOME'] = otherXdg;
            const lease = requireRepositoryLease(root);

            try {
                RunStore.recoverPendingActivations(root);
            } finally {
                lease.release();
            }

            const ptrAfter = readRepositoryActivePointer(root);
            assert.equal(ptrAfter?.runId, heldStore.runId, 'leased recovery must NOT overwrite unreadable held active-run pointer with older done run');
            assert.equal(ptrAfter?.status, 'held');
            assert.equal(RunStore.unfinished(root).length, 1);

            const preflight = planRun(root, [planFile]);
            assert.equal(preflight.punchLists.length, 0, 'competing preflight must NOT admit a plan while held state.json is unreadable');
            assert.ok(preflight.problems.some((p) => p.includes(heldStore.runId)));

            // 5. Restoring readability keeps blocking identically.
            chmodSync(activeStateFile, 0o644);
            assert.equal(RunStore.unfinished(root).length, 1);
            assert.equal(planRun(root, [planFile]).punchLists.length, 0);
        } finally {
            if (activeStateFile !== null) {
                try { chmodSync(activeStateFile, 0o644); } catch { /* ignore */ }
            }
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(root, { recursive: true, force: true });
            rmSync(ownerXdg, { recursive: true, force: true });
            rmSync(otherXdg, { recursive: true, force: true });
            rmSync(listDir, { recursive: true, force: true });
        }
    });

    it('keeps blocking competing plans when a contended legacy held volume goes offline under read-only .git/lad and held .git/config.lock (AU-26)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const root = initMinimalRepo('lad-a7-au26-');
        const wt = join(mkdtempSync(join(tmpdir(), 'lad-a7-au26-wt-')), 'linked');
        const legacyXdg = mkdtempSync(join(tmpdir(), 'lad-a7-au26-legacy-'));
        const offlineXdg = join(mkdtempSync(join(tmpdir(), 'lad-a7-au26-off-')), 'offline-legacy');
        const otherXdg = mkdtempSync(join(tmpdir(), 'lad-a7-au26-other-'));
        const listDir = mkdtempSync(join(tmpdir(), 'lad-a7-au26-lists-'));
        const planFile = writeReadOnlyPunchList(listDir, 'compete-fallback');
        const ladDir = join(root, '.git', 'lad');
        const cfgLock = join(root, '.git', 'config.lock');

        try {
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/legacy', wt, 'develop');

            // 1. Pre-upgrade held run in linked worktree's legacy XDG root (no active-run.json yet).
            process.env['XDG_STATE_HOME'] = legacyXdg;
            const runId = '20251001-020304';
            const legacyRunDir = join(checkoutStateDirectory(wt), runId);
            mkdirSync(legacyRunDir, { recursive: true });
            writeFileSync(join(legacyRunDir, 'state.json'), JSON.stringify({
                runId,
                repository: wt,
                createdAt: '2025-10-01T02:03:04.000Z',
                status: 'held',
                reason: 'held legacy run',
                punchLists: [],
            }));

            // 2. Make .git/lad read-only AND hold .git/config.lock simultaneously.
            mkdirSync(ladDir, { recursive: true });
            chmodSync(ladDir, 0o555);
            writeFileSync(cfgLock, 'locked\n');

            // 3. Discovery under legacyXdg AND otherXdg while volume is online must block AND record fallback active pointer.
            assert.equal(planRun(root, [planFile]).punchLists.length, 0);
            process.env['XDG_STATE_HOME'] = otherXdg;
            assert.equal(planRun(root, [planFile]).punchLists.length, 0);
            assert.equal(readRepositoryActivePointer(root)?.runId, runId, 'Tier 3 info/lad-active-run.json must record contended unfinished legacy owner');
            assert.equal(readRepositoryActivePointer(root)?.status, 'held');

            // 4. Take the legacy state volume completely offline while .git/lad stays 0555 and .git/config.lock stays held!
            renameSync(legacyXdg, offlineXdg);
            const offlinePlan = planRun(root, [planFile]);
            assert.equal(offlinePlan.punchLists.length, 0, 'competing XDG B must STILL block after contended legacy volume goes offline');
            assert.equal(RunStore.unfinished(root).length, 1);
            assert.ok(offlinePlan.problems.some((p) => p.includes(runId)));

            // 5. Remount the legacy volume: still blocks cleanly.
            renameSync(offlineXdg, legacyXdg);
            assert.equal(planRun(root, [planFile]).punchLists.length, 0);
            assert.equal(RunStore.unfinished(root).length, 1);
        } finally {
            try { chmodSync(ladDir, 0o755); } catch { /* ignore */ }
            rmSync(cfgLock, { force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(root, { recursive: true, force: true });
            rmSync(wt, { recursive: true, force: true });
            rmSync(legacyXdg, { recursive: true, force: true });
            rmSync(offlineXdg, { recursive: true, force: true });
            rmSync(otherXdg, { recursive: true, force: true });
            rmSync(listDir, { recursive: true, force: true });
        }
    });

    it('never copies deleted tracked dependency files back into the isolated gate and preserves empty ignored dependency directories (AU-11)', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a7-au11-xdg-'));
        process.env['XDG_STATE_HOME'] = xdg;

        try {
            for (const depDir of ['vendor', 'node_modules'] as const) {
                // Case 1: Topic deletes a tracked dependency file (`<depDir>/pkg/runtime`) that still exists in base checkout `root`.
                // Isolated gate MUST NOT copy base's old tracked file back into gateDir!
                const rootDel = initMinimalRepo(`lad-a7-au11-del-${depDir}-`);
                const listDirDel = mkdtempSync(join(tmpdir(), 'lad-a7-au11-ldel-'));

                try {
                    writeFileSync(join(rootDel, 'ladstack.json'), JSON.stringify({
                        gate: [`test -f ${depDir}/pkg/runtime`],
                        defaultProfile: 'anthropic-opus-5.5',
                    }));
                    writeFileSync(join(rootDel, '.gitignore'), `${depDir}/\n`);
                    mkdirSync(join(rootDel, depDir, 'pkg'), { recursive: true });
                    writeFileSync(join(rootDel, depDir, 'manifest'), 'v1\n');
                    writeFileSync(join(rootDel, depDir, 'pkg', 'runtime'), 'OK\n');
                    git(rootDel, 'add', 'ladstack.json', '.gitignore');
                    git(rootDel, 'add', '-f', `${depDir}/manifest`, `${depDir}/pkg/runtime`);
                    git(rootDel, 'commit', '--quiet', '-m', ':sparkles: Track dependency files on develop');
                    const B = git(rootDel, 'rev-parse', 'HEAD');

                    git(rootDel, 'switch', '--quiet', '--create', 'bugfix/del-dep');
                    git(rootDel, 'rm', '--quiet', `${depDir}/pkg/runtime`);
                    git(rootDel, 'commit', '--quiet', '-m', ':fire: Delete tracked dependency file');
                    const H = git(rootDel, 'rev-parse', 'HEAD');
                    git(rootDel, 'switch', '--quiet', 'develop');

                    const doc: PunchList = {
                        schemaVersion: 1, id: 'del-dep', kind: 'bugfix', after: 'hold', title: 'Delete dep', goal: 'Delete dep.',
                        authority: [{ path: 'ladstack.json', governs: 'config' }],
                        tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Delete.', allowed: 'code', proveFirst: false, steps: ['Delete.'], outcomes: ['Done.'], checks: ['true'] }],
                    };
                    const listText = JSON.stringify(doc, null, 2);
                    const listFile = join(listDirDel, 'del-dep.json');
                    writeFileSync(listFile, listText);

                    const store = RunStore.reserve(rootDel);
                    savePunchListCopy(store.directory, doc.id, listText, 0);
                    const state: RunState = {
                        runId: store.runId, repository: rootDel, createdAt: new Date().toISOString(),
                        status: 'held', reason: null, revision: 1,
                        punchLists: [{
                            file: listFile, digest: createHash('sha256').update(listText).digest('hex'),
                            id: doc.id, occurrence: 0, branch: 'bugfix/del-dep', base: 'develop', after: 'hold', status: 'held',
                            tasks: [{
                                id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1',
                                startCommit: B, endCommit: H, rounds: 0, turns: 1, attempt: 1, result: null,
                                questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                                approvedPackages: [], pendingApproval: [], reverify: false,
                            }],
                        }],
                    };
                    store.save(state);

                    const lease = requireRepositoryLease(rootDel);

                    try {
                        const res = await publish(
                            lease,
                            { root: rootDel, config: loadRepositoryConfig(rootDel), store, git: new Git(rootDel), print: () => undefined, interrupted: false, lease },
                            { state, run: state.punchLists[0]!, occurrence: 0, punchList: doc, by: 'operator', deleteTopic: true, skipRest: false, unresolvedCritical: [] },
                        );

                        assert.equal(res.outcome, 'gate-failed', `${depDir}: deleted tracked file must NOT be copied back from base into gateDir`);
                        assert.equal(git(rootDel, 'rev-parse', 'develop'), B, `${depDir}: develop must stay at B after gate failure`);
                    } finally {
                        lease.release();
                    }
                } finally {
                    rmSync(rootDel, { recursive: true, force: true });
                    rmSync(listDirDel, { recursive: true, force: true });
                }

                // Case 2: Empty ignored directory (`<depDir>/pkg/runtime/`) under a partly tracked dependency root.
                // Isolated gate MUST materialize the empty ignored directory so `test ! -d <depDir>/pkg/runtime` fails in gate just like root!
                const rootEmpty = initMinimalRepo(`lad-a7-au11-empty-${depDir}-`);
                const listDirEmpty = mkdtempSync(join(tmpdir(), 'lad-a7-au11-lempty-'));

                try {
                    writeFileSync(join(rootEmpty, 'ladstack.json'), JSON.stringify({
                        gate: [`test ! -d ${depDir}/pkg/runtime`],
                        defaultProfile: 'anthropic-opus-5.5',
                    }));
                    writeFileSync(join(rootEmpty, '.gitignore'), `${depDir}/\n`);
                    mkdirSync(join(rootEmpty, depDir), { recursive: true });
                    writeFileSync(join(rootEmpty, depDir, 'manifest'), 'v1\n');
                    git(rootEmpty, 'add', 'ladstack.json', '.gitignore');
                    git(rootEmpty, 'add', '-f', `${depDir}/manifest`);
                    git(rootEmpty, 'commit', '--quiet', '-m', ':sparkles: Track manifest on develop');
                    const B = git(rootEmpty, 'rev-parse', 'HEAD');

                    git(rootEmpty, 'switch', '--quiet', '--create', 'bugfix/empty-dir');
                    writeFileSync(join(rootEmpty, 'note.txt'), 'change\n');
                    git(rootEmpty, 'add', 'note.txt');
                    git(rootEmpty, 'commit', '--quiet', '-m', ':sparkles: Add note');
                    const H = git(rootEmpty, 'rev-parse', 'HEAD');
                    git(rootEmpty, 'switch', '--quiet', 'develop');

                    // Create empty ignored directory inside partly tracked dependency root.
                    mkdirSync(join(rootEmpty, depDir, 'pkg', 'runtime'), { recursive: true });

                    const doc: PunchList = {
                        schemaVersion: 1, id: 'empty-dir', kind: 'bugfix', after: 'hold', title: 'Empty dir', goal: 'Add note.',
                        authority: [{ path: 'ladstack.json', governs: 'config' }],
                        tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Add.', allowed: 'code', proveFirst: false, steps: ['Add.'], outcomes: ['Done.'], checks: ['true'] }],
                    };
                    const listText = JSON.stringify(doc, null, 2);
                    const listFile = join(listDirEmpty, 'empty-dir.json');
                    writeFileSync(listFile, listText);

                    const store = RunStore.reserve(rootEmpty);
                    savePunchListCopy(store.directory, doc.id, listText, 0);
                    const state: RunState = {
                        runId: store.runId, repository: rootEmpty, createdAt: new Date().toISOString(),
                        status: 'held', reason: null, revision: 1,
                        punchLists: [{
                            file: listFile, digest: createHash('sha256').update(listText).digest('hex'),
                            id: doc.id, occurrence: 0, branch: 'bugfix/empty-dir', base: 'develop', after: 'hold', status: 'held',
                            tasks: [{
                                id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1',
                                startCommit: B, endCommit: H, rounds: 0, turns: 1, attempt: 1, result: null,
                                questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                                approvedPackages: [], pendingApproval: [], reverify: false,
                            }],
                        }],
                    };
                    store.save(state);

                    const lease = requireRepositoryLease(rootEmpty);

                    try {
                        const res = await publish(
                            lease,
                            { root: rootEmpty, config: loadRepositoryConfig(rootEmpty), store, git: new Git(rootEmpty), print: () => undefined, interrupted: false, lease },
                            { state, run: state.punchLists[0]!, occurrence: 0, punchList: doc, by: 'operator', deleteTopic: true, skipRest: false, unresolvedCritical: [] },
                        );

                        assert.equal(res.outcome, 'gate-failed', `${depDir}: empty ignored directory must be materialized in gateDir so gate fails consistently`);
                        assert.equal(git(rootEmpty, 'rev-parse', 'develop'), B, `${depDir}: develop must stay at B`);
                    } finally {
                        lease.release();
                    }
                } finally {
                    rmSync(rootEmpty, { recursive: true, force: true });
                    rmSync(listDirEmpty, { recursive: true, force: true });
                }
            }
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(xdg, { recursive: true, force: true });
        }
    });

    it('loops positive short writes to completion before hard-linking LAD worktree index locks so crashes stay recoverable (AU-19)', async () => {
        const root = initMinimalRepo('lad-a7-au19-');
        const wt = join(mkdtempSync(join(tmpdir(), 'lad-a7-au19-wt-')), 'linked');
        const scriptDir = mkdtempSync(join(tmpdir(), 'lad-a7-au19-script-'));

        try {
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/wt', wt, 'develop');

            // Child process wraps fs.writeSync so every write to an index.lock staging file performs a
            // legal POSIX 7-byte positive short write, then exits WITHOUT releasing holds (simulating SIGKILL
            // immediately after hard-link publication).
            const preload = join(scriptDir, 'short-write-preload.cjs');
            const worker = join(scriptDir, 'short-write-worker.mjs');
            const gitModuleUrl = new URL('../src/git.ts', import.meta.url).href;

            writeFileSync(preload, [
                "const fs = require('node:fs');",
                "const mod = require('node:module');",
                'const origOpen = fs.openSync;',
                'const origWrite = fs.writeSync;',
                'const trackedFds = new Set();',
                'fs.openSync = function(p, ...rest) {',
                '    const fd = origOpen.call(this, p, ...rest);',
                "    if (typeof p === 'string' && p.includes('index.lock.lad-tmp-')) trackedFds.add(fd);",
                '    return fd;',
                '};',
                'fs.writeSync = function(fd, data, ...rest) {',
                '    if (trackedFds.has(fd)) {',
                "        if (typeof data === 'string') {",
                '            const chunk = Buffer.from(data, "utf8").subarray(0, 7);',
                '            return origWrite.call(this, fd, chunk, 0, chunk.length, typeof rest[0] === "number" ? rest[0] : null);',
                '        }',
                '        if (Buffer.isBuffer(data) || ArrayBuffer.isView(data)) {',
                '            const offset = typeof rest[0] === "number" ? rest[0] : 0;',
                '            const length = typeof rest[1] === "number" ? rest[1] : data.byteLength - offset;',
                '            const pos = rest[2];',
                '            return origWrite.call(this, fd, data, offset, Math.min(7, length), pos);',
                '        }',
                '    }',
                '    return origWrite.call(this, fd, data, ...rest);',
                '};',
                'mod.syncBuiltinESMExports();',
            ].join('\n'));

            writeFileSync(worker, [
                `import { Git } from ${JSON.stringify(gitModuleUrl)};`,
                `const g = new Git(${JSON.stringify(root)});`,
                `const res = await g.holdOtherWorktreeHeads(${JSON.stringify(wt)});`,
                'if (!res.ok) { console.error(res.stderr); process.exit(2); }',
                '// Exit immediately without releasing holds to simulate SIGKILL right after linkSync.',
                'process.exit(0);',
            ].join('\n'));

            const child = spawnSync(
                process.execPath,
                ['--disable-warning=ExperimentalWarning', '--require', preload, worker],
                { cwd: root, encoding: 'utf8' },
            );

            assert.equal(child.status, 0, `short-write worker failed: ${child.stderr}`);

            const lockPath = join(root, '.git', 'index.lock');
            assert.equal(existsSync(lockPath), true, 'expected orphaned LAD index.lock after simulated crash');
            const lockText = readFileSync(lockPath, 'utf8').trim();
            let parsed: { owner?: string; pid?: number } | null = null;

            try {
                parsed = JSON.parse(lockText) as { owner?: string; pid?: number };
            } catch {
                parsed = null;
            }

            assert.ok(parsed !== null && parsed.owner === 'lad-worktree-index-hold' && typeof parsed.pid === 'number', `published index.lock must contain complete JSON provenance even under 7-byte short writes; got ${JSON.stringify(lockText)}`);

            // A fresh process must seamlessly reclaim the dead worker's lock and acquire new holds!
            const freshGit = new Git(root);
            freshGit.reclaimStaleLadWorktreeLocks();
            const retry = await freshGit.holdOtherWorktreeHeads(wt);

            assert.equal(retry.ok, true, `fresh retry after short-write crash must reclaim lock: ${retry.ok ? '' : retry.stderr}`);
            if (retry.ok) {
                for (const h of retry.holds) await h.release();
            }

            assert.equal(existsSync(lockPath), false, 'reclaimed and released lock must not remain stranded');
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(wt, { recursive: true, force: true });
            rmSync(scriptDir, { recursive: true, force: true });
        }
    });

    it('preserves differing local and intervening ignored files instead of clobbering them when reattaching checkout onto newly tracked paths', async () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a7-reattach-xdg-'));
        process.env['XDG_STATE_HOME'] = xdg;

        const runTransition = async (mode: 'identical' | 'preexisting' | 'intervening'): Promise<{ outcome: string; localBytes: string; branch: string }> => {
            const root = initMinimalRepo(`lad-a7-reattach-${mode}-`);
            const listDir = mkdtempSync(join(tmpdir(), 'lad-a7-reattach-list-'));

            try {
                writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
                writeFileSync(join(root, '.gitignore'), 'vendor/\n');
                git(root, 'add', 'ladstack.json', '.gitignore');
                git(root, 'commit', '--quiet', '-m', ':sparkles: Ignore vendor on develop');
                const B = git(root, 'rev-parse', 'HEAD');

                git(root, 'switch', '--quiet', '--create', 'bugfix/track-vendor');
                mkdirSync(join(root, 'vendor', 'pkg'), { recursive: true });
                writeFileSync(join(root, 'vendor', 'pkg', 'runtime'), 'qualified');
                git(root, 'add', '-f', 'vendor/pkg/runtime');
                git(root, 'commit', '--quiet', '-m', ':sparkles: Track vendor runtime file');
                const H = git(root, 'rev-parse', 'HEAD');
                git(root, 'switch', '--quiet', 'develop');

                mkdirSync(join(root, 'vendor', 'pkg'), { recursive: true });
                writeFileSync(join(root, 'vendor', 'pkg', 'runtime'), mode === 'preexisting' ? 'local override' : 'qualified');

                const doc: PunchList = {
                    schemaVersion: 1, id: 'track-vendor', kind: 'bugfix', after: 'hold', title: 'Track vendor', goal: 'Track vendor.',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    tasks: [{ id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Track.', allowed: 'code', proveFirst: false, steps: ['Track.'], outcomes: ['Done.'], checks: ['true'] }],
                };
                const listText = JSON.stringify(doc, null, 2);
                const listFile = join(listDir, 'track-vendor.json');
                writeFileSync(listFile, listText);

                const store = RunStore.reserve(root);
                savePunchListCopy(store.directory, doc.id, listText, 0);
                const state: RunState = {
                    runId: store.runId, repository: root, createdAt: new Date().toISOString(),
                    status: 'held', reason: null, revision: 1,
                    punchLists: [{
                        file: listFile, digest: createHash('sha256').update(listText).digest('hex'),
                        id: doc.id, occurrence: 0, branch: 'bugfix/track-vendor', base: 'develop', after: 'hold', status: 'held',
                        tasks: [{
                            id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1',
                            startCommit: B, endCommit: H, rounds: 0, turns: 1, attempt: 1, result: null,
                            questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                            approvedPackages: [], pendingApproval: [], reverify: false,
                        }],
                    }],
                };
                store.save(state);

                const lease = requireRepositoryLease(root);

                try {
                    const res = await publish(
                        lease,
                        { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false, lease },
                        { state, run: state.punchLists[0]!, occurrence: 0, punchList: doc, by: 'operator', deleteTopic: true, skipRest: false, unresolvedCritical: [] },
                        mode === 'intervening'
                            ? {
                                beforeEvent: () => {
                                    writeFileSync(join(root, 'vendor', 'pkg', 'runtime'), 'intervening override');
                                },
                            }
                            : {},
                    );

                    return {
                        outcome: res.outcome,
                        localBytes: readFileSync(join(root, 'vendor', 'pkg', 'runtime'), 'utf8'),
                        branch: git(root, 'branch', '--show-current'),
                    };
                } finally {
                    lease.release();
                }
            } finally {
                rmSync(root, { recursive: true, force: true });
                rmSync(listDir, { recursive: true, force: true });
            }
        };

        try {
            const identical = await runTransition('identical');
            assert.equal(identical.outcome, 'published');
            assert.equal(identical.branch, 'develop', 'byte-identical newly-tracked file may reattach develop cleanly');
            assert.equal(identical.localBytes, 'qualified');

            const preexisting = await runTransition('preexisting');
            assert.equal(preexisting.outcome, 'published');
            assert.equal(preexisting.localBytes, 'local override', 'pre-existing differing local ignored file must NOT be overwritten during checkout reattachment');

            const intervening = await runTransition('intervening');
            assert.equal(intervening.outcome, 'published');
            assert.equal(intervening.localBytes, 'intervening override', 'intervening edit written while detached must NOT be overwritten during checkout reattachment');
        } finally {
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
            rmSync(xdg, { recursive: true, force: true });
        }
    });

    it('refuses a single bare F-1 review or contradictory red-and-green proofs when settling two distinct-origin Critical repair subjects (AU-8)', () => {
        const runId = '20261127-114112-au8';
        const subBuild = `${runId}/0/build#1:finding:F-1`;
        const subOther = `${runId}/0/other#1:finding:F-1`;
        const doc: PunchList = {
            schemaVersion: 1, id: 'bound', kind: 'bugfix', after: 'hold', title: 'Bound repair', goal: 'Settle both subjects.',
            authority: [{ path: 'ladstack.json', governs: 'config' }],
            tasks: [
                { id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Build.', allowed: 'code', proveFirst: false, steps: ['Build.'], outcomes: ['Done.'], checks: ['true'] },
                { id: 'other', title: 'Other', mode: 'BUG_FIX', goal: 'Other.', allowed: 'code', proveFirst: false, steps: ['Other.'], outcomes: ['Done.'], checks: ['true'] },
            ],
        };
        const emptyRes: TaskResult = {
            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const mkCritical = (title: string, location: string): ReviewFinding => ({
            id: 'F-1', lens: 'SECURITY', confidence: 'confirmed', severity: 'critical', likelihood: 'rare',
            title, affects: 'operator', trigger: 'rare job', location, fixed: false,
        });
        const mkRun = (
            findingReview: TaskResult['findingReview'],
            fixedFindings: ReviewFinding[],
            proofs: NonNullable<RunState['punchLists'][number]['tasks'][number]['proofs']>,
        ): RunState['punchLists'][number] => ({
            file: '/bound.json', digest: 'd', id: 'bound', occurrence: 0,
            branch: 'bugfix/bound', base: 'develop', after: 'hold', status: 'held',
            tasks: [
                {
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1',
                    startCommit: 'aaaa111', endCommit: 'bbbb222', rounds: 0, turns: 1, attempt: 1,
                    recordedFindings: [{ attempt: 1, turn: 1, finding: mkCritical('Issue build F-1', 'sample:1') }],
                    result: { ...emptyRes, findings: [mkCritical('Issue build F-1', 'sample:1')] },
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                    approvedPackages: [], pendingApproval: [], reverify: false,
                },
                {
                    id: 'other', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2',
                    startCommit: 'bbbb222', endCommit: 'cccc333', rounds: 0, turns: 1, attempt: 1,
                    recordedFindings: [{ attempt: 1, turn: 1, finding: mkCritical('Issue other F-1', 'other:1') }],
                    result: { ...emptyRes, findings: [mkCritical('Issue other F-1', 'other:1')] },
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                    approvedPackages: [], pendingApproval: [], reverify: false,
                },
                {
                    id: 'repair-job', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's3',
                    startCommit: 'cccc333', endCommit: 'dddd444', rounds: 0, turns: 1, attempt: 1,
                    repairJobId: 'job-1',
                    repairSubjects: [
                        {
                            subject: [[runId, 0, 'build', 1], 'finding', 'F-1'], subjectKey: subBuild,
                            task: 'build', findingId: 'F-1', severity: 'critical', likelihood: 'rare',
                            title: 'Issue build F-1', location: 'sample:1', affects: 'operator', trigger: 'rare job',
                            consequence: 'operator', evidence: 'sample:1', disputed: false, status: 'open', choices: ['Accept', 'Fix'],
                        },
                        {
                            subject: [[runId, 0, 'other', 1], 'finding', 'F-1'], subjectKey: subOther,
                            task: 'other', findingId: 'F-1', severity: 'critical', likelihood: 'rare',
                            title: 'Issue other F-1', location: 'other:1', affects: 'operator', trigger: 'rare job',
                            consequence: 'operator', evidence: 'other:1', disputed: false, status: 'open', choices: ['Accept', 'Fix'],
                        },
                    ],
                    proofs,
                    result: { ...emptyRes, findings: fixedFindings, findingReview },
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                    approvedPackages: [], pendingApproval: [], reverify: false,
                },
                {
                    id: 'repair-verify', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's4',
                    startCommit: 'dddd444', endCommit: 'dddd444', rounds: 0, turns: 1, attempt: 1,
                    repairVerifyOf: 'repair-job',
                    result: emptyRes,
                    questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                    approvedPackages: [], pendingApproval: [], reverify: false,
                },
            ],
        });

        const fixedBoth: ReviewFinding[] = [
            { ...mkCritical('Issue build F-1', 'sample:1'), id: subBuild, fixed: true, proofTest: 'test build' },
            { ...mkCritical('Issue other F-1', 'other:1'), id: subOther, fixed: true, proofTest: 'test other' },
        ];
        const redBoth = [
            { subject: 'finding' as const, id: subBuild, onStartCommit: 'failed' as const },
            { subject: 'finding' as const, id: subOther, onStartCommit: 'failed' as const },
        ];

        // 1. One bare `F-1` review MUST NOT settle either of the two distinct-origin Criticals!
        const bareRun = mkRun(
            [{ finding: 'F-1', status: 'fixed', evidence: 'Recorded repair.' }],
            [{ ...mkCritical('Issue build F-1', 'sample:1'), id: 'F-1', fixed: true, proofTest: 'test' }],
            redBoth,
        );
        const bareOpen = unresolvedCriticalSubjects({ runId }, 0, doc, bareRun);
        assert.deepEqual(bareOpen.map((s) => s.subjectKey), [subBuild, subOther], 'one bare F-1 review must leave BOTH distinct-origin Critical subjects open');

        // 2. Contradictory red-and-green proof for `other#1:finding:F-1` MUST keep `other` open!
        const redGreenRun = mkRun(
            [
                { finding: subBuild, status: 'fixed', evidence: 'Recorded repair.' },
                { finding: subOther, status: 'fixed', evidence: 'Recorded repair.' },
            ],
            fixedBoth,
            [...redBoth, { subject: 'finding', id: subOther, onStartCommit: 'passed' }],
        );
        const redGreenOpen = unresolvedCriticalSubjects({ runId }, 0, doc, redGreenRun);
        assert.deepEqual(redGreenOpen.map((s) => s.subjectKey), [subOther], 'contradictory red+passed proof must keep subject open');

        // 3. Control: Both canonical reviews with unambiguous red proofs settle cleanly.
        const bothCanonicalRun = mkRun(
            [
                { finding: subBuild, status: 'fixed', evidence: 'Recorded repair.' },
                { finding: subOther, status: 'fixed', evidence: 'Recorded repair.' },
            ],
            fixedBoth,
            redBoth,
        );
        assert.deepEqual(unresolvedCriticalSubjects({ runId }, 0, doc, bothCanonicalRun), []);
    });

    it('blocks purpose infinitives starting with "to merge" inside risk descriptions while parking pure runtime trigger risk descriptions (AU-10)', () => {
        const runId = '20261127-113914-au10';
        const f2: ReviewFinding = {
            id: 'F-2', lens: 'EXECUTION_PATH', confidence: 'confirmed', severity: 'critical', likelihood: 'rare',
            title: 'Boundary correctness F-2', affects: 'operator', trigger: 'rare job', location: 'sample:1', fixed: false,
        };
        const currentResult: TaskResult = {
            status: 'needs_input', summary: 'Question.', questions: [], guidanceUsed: [], steps: [], findings: [f2],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const run: RunState['punchLists'][number] = {
            file: '/runtime.json', digest: 'd', id: 'runtime', occurrence: 0,
            branch: 'bugfix/runtime', base: 'develop', after: 'hold', status: 'running',
            tasks: [{
                id: 'first', profile: 'anthropic-opus-5.5', status: 'running', sessionId: 's1',
                startCommit: 'a', endCommit: null, rounds: 0, turns: 1, attempt: 1, result: currentResult,
                questions: [], runnerQuestion: false, nextMessage: null, failures: [],
                approvedPackages: [], pendingApproval: [], reverify: false,
            }],
        };
        const mkQ = (question: string) => ({
            question,
            context: 'Only on a rare request.',
            options: ['Accept', 'Fix'],
            recommendation: null,
            findingRefs: [`${runId}/0/first#1:finding:F-2`],
        });

        // 1. Purpose infinitive using "to merge" ("to merge two customer accounts") MUST BLOCK!
        const mergeAction = partitionRareCriticalQuestions(
            [mkQ('For F-2, should we accept the risk of a retention mismatch to merge two customer accounts?')],
            run,
            currentResult,
            'first',
            { runId, occurrence: 0, attempt: 1 },
        );
        assert.equal(mergeAction.parked.length, 0, 'question asking to merge two customer accounts must NOT be parked');
        assert.equal(mergeAction.blocking.length, 1);

        // 2. Unstructured free-form prose fails closed offline; structured kind="rare-critical-disposition" parks deterministically.
        const runtimeTrigger = partitionRareCriticalQuestions(
            [mkQ('For F-2, should we accept the risk of duplicate notifications when retrying a timed-out request?')],
            run,
            currentResult,
            'first',
            { runId, occurrence: 0, attempt: 1 },
        );
        assert.equal(runtimeTrigger.parked.length, 0, 'unstructured free-form prose must fail closed offline');
        assert.equal(runtimeTrigger.blocking.length, 1);

        const structuredRuntime = partitionRareCriticalQuestions(
            [{ ...mkQ(''), kind: 'rare-critical-disposition' }],
            run,
            currentResult,
            'first',
            { runId, occurrence: 0, attempt: 1 },
        );
        assert.equal(structuredRuntime.parked.length, 1, 'structured rare-critical-disposition must park offline');
        assert.equal(structuredRuntime.blocking.length, 0);

        // 3. Human/policy condition ("when we disable retries") MUST STILL BLOCK!
        const policyCond = partitionRareCriticalQuestions(
            [mkQ('For F-2, should we accept the risk of duplicate notifications when we disable retries?')],
            run,
            currentResult,
            'first',
            { runId, occurrence: 0, attempt: 1 },
        );
        assert.equal(policyCond.parked.length, 0);
        assert.equal(policyCond.blocking.length, 1);
    });

    it('rejects semantically invalid tasks (unknown/self dependsOn, undeclared covers, proveFirst without covers) inside direct extendRun (AU-34)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-a7-au34-'));

        try {
            const mkTaskRun = (id: string): RunState['punchLists'][number]['tasks'][number] => ({
                id, profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null,
                rounds: 0, turns: 0, attempt: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null,
                failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
            });
            const original: PunchList = {
                schemaVersion: 1,
                id: 'semantic-ext',
                kind: 'chore',
                after: 'hold',
                title: 'Semantic validation',
                goal: 'Validate extensions.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                requirements: [{ id: 'R-1', summary: 'First requirement.', status: 'covered' }],
                tasks: [{
                    id: 'build',
                    title: 'Build',
                    mode: 'AUDIT',
                    goal: 'Inspect.',
                    allowed: 'read-only',
                    covers: ['R-1'],
                    steps: ['Inspect.'],
                    outcomes: ['Done.'],
                }],
            };
            const originalText = JSON.stringify(original, null, 2);
            const originalDigest = createHash('sha256').update(originalText).digest('hex');
            const listFile = join(dir, 'semantic-ext.json');
            writeFileSync(listFile, originalText);

            const mkRun = (): RunState['punchLists'][number] => ({
                file: listFile, digest: originalDigest, id: 'semantic-ext', occurrence: 0,
                branch: 'chore/semantic-ext', base: 'develop', after: 'hold', status: 'held',
                tasks: [{ ...mkTaskRun('build'), status: 'done', startCommit: 'a', endCommit: 'a', turns: 1, attempt: 1 }],
            });
            const baseNext: PunchList['tasks'][number] = {
                id: 'next',
                title: 'Next',
                mode: 'AUDIT',
                goal: 'Inspect more.',
                allowed: 'read-only',
                steps: ['Inspect.'],
                outcomes: ['Done.'],
            };

            const invalidVariants: { label: string; nextTask: PunchList['tasks'][number]; pattern: RegExp }[] = [
                { label: 'unknown-dependency', nextTask: { ...baseNext, dependsOn: ['absent'] }, pattern: /unknown task "absent"/i },
                { label: 'self-dependency', nextTask: { ...baseNext, dependsOn: ['next'] }, pattern: /does not come before it/i },
                { label: 'missing-requirement', nextTask: { ...baseNext, covers: ['R-99'] }, pattern: /not in requirements/i },
                { label: 'missing-proof-coverage', nextTask: { ...baseNext, proveFirst: true }, pattern: /needs covers/i },
            ];

            for (const { label, nextTask, pattern } of invalidVariants) {
                const run = mkRun();
                const changed = { ...original, tasks: [...original.tasks, nextTask] };

                assert.throws(
                    () => extendRun(run, JSON.stringify(changed, null, 2), [mkTaskRun('next')]),
                    pattern,
                    `direct extendRun must reject ${label} identically to validatePunchListText`,
                );
                assert.equal(run.digest, originalDigest, `${label}: digest must stay unchanged`);
                assert.deepEqual(run.tasks.map((t) => t.id), ['build'], `${label}: tasks must stay unchanged`);
            }

            // Control: valid semantic extension succeeds.
            const validRun = mkRun();
            const validChanged = { ...original, tasks: [...original.tasks, { ...baseNext, dependsOn: ['build'], covers: ['R-1'] }] };
            extendRun(validRun, JSON.stringify(validChanged, null, 2), [mkTaskRun('next')]);
            assert.deepEqual(validRun.tasks.map((t) => t.id), ['build', 'next']);
            assert.notEqual(validRun.digest, originalDigest);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('discriminates shared-prefix template declarations using constant/loop bindings and fails closed on equal-specificity ties (AU-12)', async () => {
        const root = initMinimalRepo('lad-a7-au12-');

        try {
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                gate: ['true'],
                defaultProfile: 'anthropic-opus-5.5',
                requirementTests: {
                    paths: ['test'],
                    tag: '\\[{id}\\]',
                    run: `env -u NODE_TEST_CONTEXT REQUIREMENT={ids} ${JSON.stringify(process.execPath)} --test --test-reporter=junit --test-reporter-destination=report.xml test/money.mjs`,
                    report: 'report.xml',
                },
            }));
            writeFileSync(join(root, '.gitignore'), 'report.xml\n');
            writeFileSync(join(root, 'tracked.txt'), '[0,1,0]\n');
            mkdirSync(join(root, 'test'), { recursive: true });
            writeFileSync(join(root, 'test', 'money.mjs'), [
                "import test from 'node:test';",
                "import assert from 'node:assert/strict';",
                "import { readFileSync } from 'node:fs';",
                "const v = JSON.parse(readFileSync('tracked.txt', 'utf8'));",
                "const qualifier = 'with carry ';",
                "for (const currency of ['USD', 'EUR']) {",
                '    // [R-7]',
                '    test(`rounds amounts ${currency}`, () => assert.equal(v[0], 0));',
                '',
                '    test(`rounds amounts ${qualifier}${currency}`, () => assert.equal(v[1], 0));',
                '',
                "    test('counts cents' + ' (' + currency + ')', () => assert.equal(v[2], 0));",
                '}',
            ].join('\n'));
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':test_tube: Add shared-prefix parameterized template cases');
            const startCommit = git(root, 'rev-parse', 'HEAD');

            git(root, 'switch', '--quiet', '--create', 'bugfix/au12-shared-prefix');
            writeFileSync(join(root, 'tracked.txt'), '[0,0,0]\n');
            git(root, 'add', 'tracked.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix neighbor carry case');

            const doc: PunchList = {
                schemaVersion: 1, id: 'au12-shared-prefix', kind: 'bugfix', after: 'hold',
                title: 'Shared prefix templates', goal: 'Require target failure.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                requirements: [{ id: 'R-7', summary: 'Rounds amounts.', status: 'covered' }],
                tasks: [{
                    id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Fix.', allowed: 'code',
                    covers: ['R-7'], proveFirst: true, steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'],
                }],
            };
            const runProof = (start: string) => proofChecks({
                root, git: new Git(root), config: loadRepositoryConfig(root), punchList: doc, task: doc.tasks[0]!,
                run: {
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null,
                    startCommit: start, endCommit: null, rounds: 0, turns: 1, result: null, questions: [],
                    runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [],
                    pendingApproval: [], reverify: false,
                },
                result: {
                    status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                    dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                    noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                    story: [], requirementReview: [], walk: [], handoff: null,
                },
                log: () => undefined,
            }, start);

            // 1. Neighbor-red only (`v = [0,1,0]` on baseline): MUST deny proof credit (`onStartCommit: 'passed'`)!
            const neighborRes = await runProof(startCommit);
            assert.ok(neighborRes.failures.length > 0, `shared-prefix template neighbor failure must NOT credit passing target; got ${JSON.stringify(neighborRes)}`);
            assert.equal(neighborRes.proofs[0]?.id, 'R-7');
            assert.equal(neighborRes.proofs[0]?.onStartCommit, 'passed');

            // 2. Control: genuine target-red (`v = [1,0,0]` on baseline) MUST earn red proof credit!
            git(root, 'switch', '--quiet', 'develop');
            writeFileSync(join(root, 'tracked.txt'), '[1,0,0]\n');
            git(root, 'add', 'tracked.txt');
            git(root, 'commit', '--quiet', '-m', ':test_tube: Make tagged target fail on baseline');
            const targetStart = git(root, 'rev-parse', 'HEAD');
            git(root, 'switch', '--quiet', '--create', 'bugfix/au12-target-red');
            writeFileSync(join(root, 'tracked.txt'), '[0,0,0]\n');
            git(root, 'add', 'tracked.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix tagged target');

            const targetRes = await runProof(targetStart);
            assert.deepEqual(targetRes.failures, []);
            assert.equal(targetRes.proofs[0]?.onStartCommit, 'failed');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('rejects stacked DTD content-model repeat operators and undeclared, external, or recursive ATTLIST default entities (AU-13)', () => {
        const body = '<testsuite><testcase classname="audit" name="R-1"><failure type="AssertionError">expected zero</failure></testcase></testsuite>';
        const passBody = '<testsuite><testcase classname="audit" name="R-1"/></testsuite>';

        const malformedDtds: [string, string][] = [
            ['nested stacked repeat ((a)*+)', `<!DOCTYPE testsuite [<!ELEMENT testsuite ((a)*+)>]>${body}`],
            ['stacked repeat (a)**', `<!DOCTYPE testsuite [<!ELEMENT testsuite (a)**>]>${body}`],
            ['outer stacked repeat ((a)+)+?', `<!DOCTYPE testsuite [<!ELEMENT testsuite ((a)+)+?>]>${body}`],
            ['undefined entity in ATTLIST default', `<!DOCTYPE testsuite [<!ATTLIST testsuite id CDATA "&missing;">]>${body}`],
            ['forward entity ref in ATTLIST default', `<!DOCTYPE testsuite [<!ATTLIST testsuite id CDATA "&x;"><!ENTITY x "1">]>${body}`],
            ['external entity ref in ATTLIST default', `<!DOCTYPE testsuite [<!ENTITY ext SYSTEM "x.xml"><!ATTLIST testsuite id CDATA "&ext;">]>${body}`],
            ['unparsed NDATA entity ref in ATTLIST default', `<!DOCTYPE testsuite [<!ENTITY img SYSTEM "a.png" NDATA png><!ATTLIST testsuite id CDATA "&img;">]>${body}`],
            ['recursive entity ref in ATTLIST default', `<!DOCTYPE testsuite [<!ENTITY a "&b;"><!ENTITY b "&a;"><!ATTLIST testsuite id CDATA "&a;">]>${body}`],
            ['raw < via internal entity in ATTLIST default', `<!DOCTYPE testsuite [<!ENTITY bad "<"><!ATTLIST testsuite id CDATA "&bad;">]>${body}`],
            ['expanded char-ref < via internal entity in ATTLIST default', `<!DOCTYPE testsuite [<!ENTITY bad "&#60;"><!ATTLIST testsuite id CDATA "&bad;">]>${body}`],
        ];

        for (const [label, xml] of malformedDtds) {
            assert.equal(parseJUnitReport(xml).valid, false, `${label}: parseJUnitReport must reject Expat-invalid DTD`);
            const witness = evaluateProofWitness(
                { specDigest: 's', subject: 'requirement', id: 'R-1' },
                { exitCode: 1, reportXml: xml },
                { exitCode: 0, reportXml: passBody },
            );
            assert.equal(witness.credited, false, `${label}: evaluateProofWitness must deny credit on malformed DTD`);
        }

        const validControls: [string, string][] = [
            ['valid nested ((a)+)*', `<!DOCTYPE testsuite [<!ELEMENT testsuite ((a)+)*>]>${body}`],
            ['declared internal entity in ATTLIST default', `<!DOCTYPE testsuite [<!ENTITY ok "1"><!ATTLIST testsuite id CDATA "&ok;">]>${body}`],
            ['predefined &amp; and &lt; in ATTLIST default', `<!DOCTYPE testsuite [<!ATTLIST testsuite id CDATA "&amp;&lt;">]>${body}`],
            ['escaped &lt; entity in ATTLIST default', `<!DOCTYPE testsuite [<!ENTITY ok "&lt;"><!ATTLIST testsuite id CDATA "&ok;">]>${body}`],
        ];

        for (const [label, xml] of validControls) {
            assert.equal(parseJUnitReport(xml).valid, false, `${label}: DOCTYPE/DTD declarations are strictly rejected`);
        }
    });

    it('matches paths containing line feeds with double-star globs and rejects frozen violations before running gates', async () => {
        assert.equal(matchesPathPattern('src/**/app?', 'src/x\ny/app1'), true, 'src/**/app? must match directory names containing LF');
        assert.equal(matchesPathPattern('**/app?', 'x\ny/app1'), true);
        assert.equal(matchesPathPattern('src/**', 'src/x\ny/app1'), true);
        assert.equal(matchesPathPattern('src/**/app?', 'src/x\ny/myapp1'), false, 'segment boundary must still hold with LF');

        const root = initMinimalRepo('lad-a7-lf-glob-');

        try {
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
                gate: ['full-gate'],
                defaultProfile: 'anthropic-opus-5.5',
                frozen: ['src/**/app?'],
            }));
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':tada: Base');
            const startCommit = git(root, 'rev-parse', 'HEAD');

            git(root, 'switch', '--quiet', '--create', 'bugfix/lf-frozen-glob');
            mkdirSync(join(root, 'src', 'x\ny'), { recursive: true });
            writeFileSync(join(root, 'src', 'x\ny', 'app1'), 'frozen payload\n');
            git(root, 'add', '--all');
            git(root, 'commit', '--quiet', '-m', ':bug: Touch frozen file under LF directory');

            const calls: string[] = [];
            const doc: PunchList = {
                schemaVersion: 1, id: 'lf-frozen', kind: 'bugfix', after: 'hold', title: 'LF frozen glob', goal: 'Block frozen paths cheaply.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{
                    id: 'build', title: 'Build', mode: 'BUG_FIX', goal: 'Fix.', allowed: 'code',
                    proveFirst: false, steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['focused-check'],
                }],
            };
            const verdict = await verifyTask({
                root, git: new Git(root), config: loadRepositoryConfig(root), punchList: doc, task: doc.tasks[0]!,
                run: {
                    id: 'build', profile: 'anthropic-opus-5.5', status: 'running', sessionId: null,
                    startCommit, endCommit: null, rounds: 0, turns: 1, result: null, questions: [],
                    runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [],
                    pendingApproval: [], reverify: false,
                },
                result: {
                    status: 'done', summary: 'Done.', questions: [], guidanceUsed: [],
                    steps: Array.from({ length: playbookStepCount('BUG_FIX') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'ok' })),
                    findings: [], dependenciesAdded: [], commitMessage: null, commits: [], decisions: [],
                    domainChecks: [], noChange: null, notes: [], noteReview: [], findingReview: [],
                    coverage: [], brief: [], story: [], requirementReview: [], walk: [], handoff: null,
                },
                log: () => undefined,
                runCommand: async (command) => {
                    calls.push(command);

                    return { exitCode: 0, stdout: '', stderr: '', output: '', truncated: false, timedOut: false, signal: null, cleanupConfirmed: true, invocationId: 'lf-glob' };
                },
            });

            assert.equal(calls.length, 0, `frozen LF path must fail cheaply with zero gate calls; ran ${JSON.stringify(calls)}`);
            assert.ok(verdict.failures.some((f) => f.includes('frozen') && f.includes('src/x\ny/app1')), `expected frozen failure, got ${JSON.stringify(verdict.failures)}`);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('blocks bare-key dismissal transfer on cold offline upgrades and onto colliding canonical siblings (AU-37)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a7-au37-xdg-'));
        const coldRepo = initMinimalRepo('lad-a7-au37-cold-');
        const canonRepo = initMinimalRepo('lad-a7-au37-canon-');
        const wtFirst = join(mkdtempSync(join(tmpdir(), 'lad-a7-au37-w1-')), 'first');
        const wtSecond = join(mkdtempSync(join(tmpdir(), 'lad-a7-au37-w2-')), 'second');
        const wtLinked = join(mkdtempSync(join(tmpdir(), 'lad-a7-au37-wl-')), 'linked');
        const offlineDir = mkdtempSync(join(tmpdir(), 'lad-a7-au37-off-'));
        process.env['XDG_STATE_HOME'] = xdg;

        const emptyRes: TaskResult = {
            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const mkState = (runId: string, repoPath: string, noteText: string): RunState => ({
            runId, repository: repoPath, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null, revision: 1,
            punchLists: [{
                file: '/same.json', digest: 'd', id: 'same', occurrence: 0,
                branch: 'chore/same', base: 'develop', after: 'hold', status: 'held',
                tasks: [{
                    id: 'review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                    rounds: 0, turns: 1, attempt: 1, result: { ...emptyRes, notes: [noteText] }, questions: [],
                    runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                }],
            }],
        });

        try {
            const runId = '20261118-120000';
            const bareKey = `${runId}/same/review/R-1`;

            // 1. Cold upgrade with original linked Archive A moved offline BEFORE the first candidate read:
            // surviving linked Archive B MUST NOT inherit A's bare dismissal on 1st OR 2nd read!
            git(coldRepo, 'worktree', 'add', '--quiet', '-b', 'feature/first', wtFirst, 'develop');
            git(coldRepo, 'worktree', 'add', '--quiet', '-b', 'feature/second', wtSecond, 'develop');
            const dirFirst = join(checkoutStateDirectory(wtFirst), runId);
            const dirSecond = join(checkoutStateDirectory(wtSecond), runId);
            mkdirSync(dirFirst, { recursive: true });
            writeFileSync(join(dirFirst, 'state.json'), JSON.stringify(mkState(runId, wtFirst, 'Original linked A')));
            recordDecision(coldRepo, { at: '2026-11-18T12:00:00.000Z', kind: 'dismissed', reason: 'only Original linked A', keys: [bareKey] });
            mkdirSync(dirSecond, { recursive: true });
            writeFileSync(join(dirSecond, 'state.json'), JSON.stringify(mkState(runId, wtSecond, 'Other linked B')));
            renameSync(dirFirst, join(offlineDir, 'cold-first'));

            for (const pass of [1, 2]) {
                const coldRows = readLedger(coldRepo);
                assert.equal(coldRows.length, 1, `cold upgrade pass ${pass}: expected 1 online archive`);
                assert.equal(coldRows[0]!.text, 'Other linked B');
                assert.equal(coldRows[0]!.status, 'offered', `cold upgrade pass ${pass}: surviving linked archive must NOT inherit offline sibling bare dismissal`);
                assert.deepEqual(coldRows[0]!.history, []);
                assert.equal(coldRows[0]!.ambiguousLegacy, true);
            }

            // 2. Warm Linked A -> new Canonical B -> Linked A offline: Canonical B MUST NOT inherit A's bare
            // dismissal either while A is online OR after A goes offline!
            git(canonRepo, 'worktree', 'add', '--quiet', '-b', 'feature/linked', wtLinked, 'develop');
            const dirLinked = join(checkoutStateDirectory(wtLinked), runId);
            mkdirSync(dirLinked, { recursive: true });
            writeFileSync(join(dirLinked, 'state.json'), JSON.stringify(mkState(runId, wtLinked, 'Older linked A')));
            recordDecision(canonRepo, { at: '2026-11-18T12:00:00.000Z', kind: 'dismissed', reason: 'only Older linked A', keys: [bareKey] });

            const step1 = readLedger(canonRepo);
            assert.equal(step1.length, 1);
            assert.equal(step1[0]!.status, 'dismissed');

            const dirCanon = join(repositoryStateDirectory(canonRepo), runId);
            mkdirSync(dirCanon, { recursive: true });
            writeFileSync(join(dirCanon, 'state.json'), JSON.stringify(mkState(runId, canonRepo, 'New canonical B')));
            const canonHash = createHash('sha256').update(realpathSync(dirCanon)).digest('hex').slice(0, 8);

            const step2 = readLedger(canonRepo);
            assert.equal(step2.length, 2);
            const step2Canon = step2.find((r) => r.text === 'New canonical B');
            const step2Linked = step2.find((r) => r.text === 'Older linked A');
            assert.equal(step2Canon?.key, `${runId}@${canonHash}/same/review/R-1`, 'colliding canonical sibling must qualify its key instead of keeping bare key');
            assert.equal(step2Canon?.status, 'offered', 'new canonical sibling must NOT inherit linked archive bare dismissal');
            assert.deepEqual(step2Canon?.history, []);
            assert.equal(step2Canon?.ambiguousLegacy, true);
            assert.equal(step2Linked?.status, 'offered');
            assert.deepEqual(step2Linked?.history, []);
            assert.equal(step2Linked?.ambiguousLegacy, true);

            renameSync(dirLinked, join(offlineDir, 'canon-linked'));
            const step3 = readLedger(canonRepo);
            assert.equal(step3.length, 1);
            assert.equal(step3[0]!.text, 'New canonical B');
            assert.equal(step3[0]!.key, `${runId}@${canonHash}/same/review/R-1`);
            assert.equal(step3[0]!.status, 'offered', 'canonical sibling must stay offered after linked sibling goes offline');
            assert.deepEqual(step3[0]!.history, []);
            assert.equal(step3[0]!.ambiguousLegacy, true);
        } finally {
            rmSync(coldRepo, { recursive: true, force: true });
            rmSync(canonRepo, { recursive: true, force: true });
            rmSync(wtFirst, { recursive: true, force: true });
            rmSync(wtSecond, { recursive: true, force: true });
            rmSync(wtLinked, { recursive: true, force: true });
            rmSync(offlineDir, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('retains archive-qualified first-attempt finding dismissals after attempt 2 joins the same archive without leaking to attempt 2 (AU-38)', () => {
        const prevXdg = process.env['XDG_STATE_HOME'];
        const xdg = mkdtempSync(join(tmpdir(), 'lad-a7-au38-xdg-'));
        const root = initMinimalRepo('lad-a7-au38-repo-');
        const wtA = join(mkdtempSync(join(tmpdir(), 'lad-a7-au38-wta-')), 'qual-original');
        const wtB = join(mkdtempSync(join(tmpdir(), 'lad-a7-au38-wtb-')), 'qual-else');
        process.env['XDG_STATE_HOME'] = xdg;

        const emptyRes: TaskResult = {
            status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
            dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
            noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
            story: [], requirementReview: [], walk: [], handoff: null,
        };
        const mkFinding = (title: string): ReviewFinding => ({
            id: 'F-1', severity: 'critical', confidence: 'confirmed', likelihood: 'rare',
            lens: 'SECURITY', title, location: 'example.ts:1', fixed: false,
        });

        try {
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/qual-original', wtA, 'develop');
            git(root, 'worktree', 'add', '--quiet', '-b', 'feature/qual-else', wtB, 'develop');

            const runId = '20261118-120000';
            const dirA = join(checkoutStateDirectory(wtA), runId);
            const dirB = join(checkoutStateDirectory(wtB), runId);
            mkdirSync(dirA, { recursive: true });
            mkdirSync(dirB, { recursive: true });

            const mkDoc = (id: string): { file: string; digest: string } => {
                const doc: PunchList = {
                    schemaVersion: 1, id, title: id, goal: 'Review', kind: 'chore', after: 'hold',
                    authority: [{ path: 'ladstack.json', governs: 'config' }],
                    tasks: [{ id: 'review', title: 'Review', goal: 'Review.', mode: 'CLOSING_AUDIT', allowed: 'read-only', steps: ['Review.'], outcomes: ['Done.'] }],
                };
                const src = JSON.stringify(doc);
                const file = join(root, `${id}.json`);
                writeFileSync(file, src);

                return { file, digest: createHash('sha256').update(src).digest('hex') };
            };
            const docA = mkDoc('audit');
            const docB = mkDoc('other');

            const findingA1 = mkFinding('Original A1');
            const findingA2 = mkFinding('Original A2');
            const findingB1 = mkFinding('Other A1');

            const writeA = (includeAttempt2: boolean): void => {
                const recorded = includeAttempt2
                    ? [{ attempt: 1, turn: 1, finding: findingA1 }, { attempt: 2, turn: 2, finding: findingA2 }]
                    : [{ attempt: 1, turn: 1, finding: findingA1 }];
                writeFileSync(join(dirA, 'state.json'), JSON.stringify({
                    runId, repository: wtA, revision: 1, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null,
                    punchLists: [{
                        id: 'audit', occurrence: 0, file: docA.file, digest: docA.digest, base: 'develop', branch: 'chore/audit', after: 'hold', status: 'held',
                        tasks: [{
                            id: 'review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: 'a', endCommit: 'b',
                            rounds: includeAttempt2 ? 1 : 0, turns: includeAttempt2 ? 2 : 1, attempt: includeAttempt2 ? 2 : 1,
                            result: { ...emptyRes, findings: [includeAttempt2 ? findingA2 : findingA1] },
                            recordedFindings: recorded,
                            questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                        }],
                    }],
                }));
            };

            writeA(false);
            writeFileSync(join(dirB, 'state.json'), JSON.stringify({
                runId, repository: wtB, revision: 1, createdAt: '2026-11-18T12:00:00.000Z', status: 'done', reason: null,
                punchLists: [{
                    id: 'other', occurrence: 0, file: docB.file, digest: docB.digest, base: 'develop', branch: 'chore/other', after: 'hold', status: 'held',
                    tasks: [{
                        id: 'review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2', startCommit: 'a', endCommit: 'b',
                        rounds: 0, turns: 1, attempt: 1,
                        result: { ...emptyRes, findings: [findingB1] },
                        recordedFindings: [{ attempt: 1, turn: 1, finding: findingB1 }],
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    }],
                }],
            }));

            // Historic archive-qualified first-attempt dismissal (`@<hashA>/audit/review/F-1`, no `#a1` suffix).
            const hashA = createHash('sha256').update(realpathSync(dirA)).digest('hex').slice(0, 8);
            recordDecision(root, {
                at: '2026-11-18T12:00:00.000Z',
                kind: 'dismissed',
                reason: 'only A1',
                keys: [`${runId}@${hashA}/audit/review/F-1`],
            });

            const beforeA2 = readLedger(root);
            assert.equal(beforeA2.find((r) => r.text === 'Original A1')?.status, 'dismissed');
            assert.equal(beforeA2.find((r) => r.text === 'Other A1')?.status, 'judge');

            // Now attempt 2 joins the exact same archive A: A1 MUST retain its qualified dismissal,
            // A2 MUST stay `judge` with empty history, and sibling B's Other A1 MUST stay `judge`!
            writeA(true);
            const afterA2 = readLedger(root);
            const rowA1 = afterA2.find((r) => r.text === 'Original A1');
            const rowA2 = afterA2.find((r) => r.text === 'Original A2');
            const rowB1 = afterA2.find((r) => r.text === 'Other A1');

            assert.equal(rowA1?.key, `${runId}@${hashA}/audit/review/F-1#a1`);
            assert.equal(rowA1?.status, 'dismissed', 'archive-qualified attempt-1 dismissal must survive after attempt 2 joins the same archive');
            assert.deepEqual(rowA1?.history.map((h) => h.kind), ['dismissed']);

            assert.equal(rowA2?.key, `${runId}@${hashA}/audit/review/F-1#a2`);
            assert.equal(rowA2?.status, 'judge', 'attempt 2 must NEVER inherit attempt 1 archive-qualified dismissal');
            assert.deepEqual(rowA2?.history, []);

            assert.equal(rowB1?.status, 'judge');
            assert.deepEqual(rowB1?.history, []);
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(wtA, { recursive: true, force: true });
            rmSync(wtB, { recursive: true, force: true });
            rmSync(xdg, { recursive: true, force: true });
            if (prevXdg === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevXdg;
        }
    });

    it('attributes inherited-line findings with explicit task-qualified references to the named earlier task despite reused local IDs', () => {
        const root = initMinimalRepo('lad-a7-origins-named-');

        try {
            writeFileSync(join(root, 'tracked.txt'), 'inherited baseline line\n');
            git(root, 'add', 'tracked.txt');
            git(root, 'commit', '--quiet', '-m', ':tada: Tracked baseline');
            const base = git(root, 'rev-parse', 'HEAD');

            writeFileSync(join(root, 'left.txt'), 'one\n');
            git(root, 'add', 'left.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix F-1 in left calculation');
            const first = git(root, 'rev-parse', 'HEAD');

            writeFileSync(join(root, 'right.txt'), 'two\n');
            git(root, 'add', 'right.txt');
            git(root, 'commit', '--quiet', '-m', ':bug: Fix F-1 in right calculation');
            const second = git(root, 'rev-parse', 'HEAD');

            const doc: PunchList = {
                schemaVersion: 1, id: 'occ', kind: 'bugfix', after: 'hold', title: 'Named origins', goal: 'Attribute qualified refs.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [
                    { id: 'first-review', title: 'First review', mode: 'REVIEW_AND_FIX', goal: 'Review.', allowed: 'code', steps: ['Review.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'later-review', title: 'Later review', mode: 'POST_REVIEW', goal: 'Review.', allowed: 'code', steps: ['Review.'], outcomes: ['Done.'], checks: ['true'] },
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Done.'] },
                    { id: 'remediate', title: 'Remediate', mode: 'REMEDIATION', goal: 'Fix.', allowed: 'code', steps: ['Fix.'], outcomes: ['Done.'], checks: ['true'] },
                ],
            };
            const emptyRes: TaskResult = {
                status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [],
                dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
                noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [],
                story: [], requirementReview: [], walk: [], handoff: null,
            };
            const mkFixed = (path: string): ReviewFinding => ({
                id: 'F-1', title: 'Calculation defect', location: `${path}:1`,
                severity: 'high', likelihood: 'routine', confidence: 'confirmed', lens: 'SECURITY',
                fixed: true, proofTest: 'calculation',
            });
            const run: RunState['punchLists'][number] = {
                id: 'occ', occurrence: 0, file: '/occ.json', digest: 'd', branch: 'bugfix/occ', base: 'develop', after: 'hold', status: 'running',
                tasks: [
                    {
                        id: 'first-review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's1', startCommit: base, endCommit: first,
                        rounds: 0, turns: 1, attempt: 1, result: { ...emptyRes, findings: [mkFixed('left.txt')] },
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    },
                    {
                        id: 'later-review', profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's2', startCommit: first, endCommit: second,
                        rounds: 0, turns: 1, attempt: 1, result: { ...emptyRes, findings: [mkFixed('right.txt')] },
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    },
                    {
                        id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'running', sessionId: null, startCommit: second, endCommit: null,
                        rounds: 0, turns: 1, attempt: 1, result: null,
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    },
                    {
                        id: 'remediate', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null,
                        rounds: 0, turns: 0, result: null,
                        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
                    },
                ],
            };

            const gitClient = new Git(root);
            const qualifiedFindings: ReviewFinding[] = [
                {
                    id: 'A-1', title: 'Regression in first-review#1:F-1 on inherited input', location: 'tracked.txt:1',
                    severity: 'high', likelihood: 'routine', confidence: 'confirmed', lens: 'SECURITY', fixed: false,
                },
                {
                    id: 'A-2', title: 'Regression in 20261118-120000/0/first-review#1:finding:F-1 on inherited input', location: 'tracked.txt:1',
                    severity: 'high', likelihood: 'routine', confidence: 'confirmed', lens: 'SECURITY', fixed: false,
                },
                {
                    id: 'A-3', title: 'Regression in F-1 (bare reference resolves to latest fixer)', location: 'tracked.txt:1',
                    severity: 'high', likelihood: 'routine', confidence: 'confirmed', lens: 'SECURITY', fixed: false,
                },
            ];

            const observed = findingOrigins(gitClient, doc, run, 'audit', qualifiedFindings, second);
            assert.equal(observed.length, 3);
            assert.deepEqual(observed[0], {
                occurrence: 0, attempt: 1, finding: 'A-1', location: 'tracked.txt:1',
                commit: null, introducedBy: 'first-review', inFixOf: ['F-1'], missedBy: [],
            });
            assert.deepEqual(observed[1], {
                occurrence: 0, attempt: 1, finding: 'A-2', location: 'tracked.txt:1',
                commit: null, introducedBy: 'first-review', inFixOf: ['F-1'], missedBy: [],
            });
            assert.deepEqual(observed[2], {
                occurrence: 0, attempt: 1, finding: 'A-3', location: 'tracked.txt:1',
                commit: null, introducedBy: 'later-review', inFixOf: ['F-1'], missedBy: [],
            });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
