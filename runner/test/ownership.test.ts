import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
    appendFileSync,
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    statSync,
    symlinkSync,
    writeFileSync,
    writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { extendFromFile, planRun, runCommand } from '../src/commands.ts';
import { addNote, copyNotesToEvents, notesFile, readNotes, taskOf } from '../src/notes.ts';
import {
    acquireFileLock,
    acquireRepositoryLease,
    atomicWriteFile,
    canonicalGitCommonDir,
    fsyncDirectory,
    isRepositoryLocked,
    qualifyDirectoryDurability,
    JsonlCorruptionError,
    lockedAppendJsonl,
    readJsonlSafe,
    repositoryLockPath,
    writeAllSync,
} from '../src/ownership.ts';
import { checkoutStateDirectory, repositoryStateDirectory, RunStore } from '../src/state.ts';
import type { RunState } from '../src/state.ts';
import { submitGroupDisposition } from '../src/watch.ts';

function git(root: string, ...args: string[]): string {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);

    return result.stdout.trim();
}

function repoWithWorktrees(): { main: string; worktree1: string; worktree2: string } {
    const base = mkdtempSync(join(tmpdir(), 'lad-own-'));
    const main = join(base, 'main');
    const worktree1 = join(base, 'wt1');
    const worktree2 = join(base, 'wt2');

    mkdirSync(main, { recursive: true });
    git(main, 'init', '--quiet', '--initial-branch=main');
    git(main, 'config', 'user.email', 'test@example.com');
    git(main, 'config', 'user.name', 'Test');
    writeFileSync(join(main, 'README.md'), 'hi\n');
    writeFileSync(join(main, 'ladstack.json'), JSON.stringify({ gate: ['true'], defaultProfile: 'anthropic-opus-5.5' }));
    git(main, 'add', '--all');
    git(main, 'commit', '--quiet', '-m', ':tada: Start');
    git(main, 'switch', '--quiet', '--create', 'develop');
    git(main, 'worktree', 'add', '--quiet', '-b', 'feature/wt1', worktree1, 'develop');
    git(main, 'worktree', 'add', '--quiet', '-b', 'feature/wt2', worktree2, 'develop');

    return { main, worktree1, worktree2 };
}

function minimalState(repository: string, runId: string, status: RunState['status'] = 'done', createdAt = '2026-11-26T00:00:00.000Z'): RunState {
    return { runId, repository, createdAt, status, reason: null, punchLists: [] };
}

describe('repository ownership, durable RunStore, and notes locks', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-own-state-'));
    });

    it('anchors the authoritative repository lock inside git-common-dir regardless of XDG_STATE_HOME and excludes descendants', () => {
        const { main, worktree1 } = repoWithWorktrees();
        const stateHomeA = mkdtempSync(join(tmpdir(), 'lad-state-a-'));
        const stateHomeB = mkdtempSync(join(tmpdir(), 'lad-state-b-'));

        process.env['XDG_STATE_HOME'] = stateHomeA;
        const lockA = repositoryLockPath(main);
        const lease = acquireRepositoryLease(main);

        assert.ok(lease !== null && lease.active);
        assert.equal(canonicalGitCommonDir(main), canonicalGitCommonDir(worktree1));

        // Switching XDG_STATE_HOME must resolve the EXACT SAME lock inode inside .git/lad/repo.lock.
        process.env['XDG_STATE_HOME'] = stateHomeB;
        const lockB = repositoryLockPath(worktree1);

        assert.equal(lockB, lockA, 'lock path must not depend on XDG_STATE_HOME');
        assert.equal(isRepositoryLocked(main), true);
        assert.equal(isRepositoryLocked(worktree1), true);
        assert.equal(acquireRepositoryLease(worktree1), null, 'different XDG_STATE_HOME cannot acquire a second lease');
        assert.equal(git(main, 'status', '--porcelain'), '', 'lock inside .git/lad/ must not dirty the checkout');

        // A child process spawned while holding the lease must not inherit the lock fd (O_CLOEXEC).
        const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });

        try {
            lease.release();
            assert.equal(lease.active, false);
            assert.equal(isRepositoryLocked(main), false, 'releasing the parent lease frees the lock even while a descendant still runs');

            const next = acquireRepositoryLease(worktree1);

            assert.ok(next !== null);
            assert.equal(acquireRepositoryLease(main), null);
            next.release();
        } finally {
            sleeper.kill('SIGKILL');
        }
    });

    it('rejects a symlink at the persistent lock path', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-symlink-'));
        const target = join(dir, 'target.txt');
        const link = join(dir, 'lockfile');

        writeFileSync(target, '');
        symlinkSync(target, link);

        assert.throws(() => acquireFileLock(link), /ELOOP|not a regular file/);
    });

    it('loops short writes to completion and propagates EIO from fsyncDirectory instead of acknowledging undurable state', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-durability-'));
        const file = join(dir, 'snapshot.json');
        const payload = '{"status":"published","bytes":"0123456789abcdef"}';
        let writeCalls = 0;

        atomicWriteFile(file, payload, {
            write(fd, buffer, offset, length, position) {
                writeCalls += 1;
                const chunk = Math.min(5, length);

                return writeSync(fd, buffer, offset, chunk, position);
            },
        });

        assert.ok(writeCalls > 5, `expected short writes to loop, got ${writeCalls}`);
        assert.equal(readFileSync(file, 'utf8'), payload);

        // Zero-progress short write must fail immediately.
        assert.throws(
            () => writeAllSync(1, Buffer.from('abc'), 0, () => 0),
            /short write/,
        );

        // Real EIO on directory fsync must propagate instead of silently succeeding.
        const eio = Object.assign(new Error('input/output error'), { code: 'EIO' });

        assert.throws(
            () => fsyncDirectory(dir, {
                open: () => 99,
                fsync: () => {
                    throw eio;
                },
                close: () => {},
            }),
            /input\/output error/,
        );

        // Unqualified EINVAL on directory fsync must ALSO propagate instead of silently acknowledging undurable state (AU-18).
        const einval = Object.assign(new Error('invalid argument'), { code: 'EINVAL' });

        assert.throws(
            () => fsyncDirectory(dir, {
                open: () => 99,
                fsync: () => {
                    throw einval;
                },
                close: () => {},
            }),
            /invalid argument/,
        );
        assert.equal(qualifyDirectoryDurability(dir).durable, true);
        assert.equal(qualifyDirectoryDurability(dir, { open: () => 99, fsync: () => { throw einval; }, close: () => {} }).durable, false);
    });

    it('discovers runs started in any linked worktree and disambiguates legacy per-worktree state without read side effects', () => {
        const { main, worktree1, worktree2 } = repoWithWorktrees();
        const sharedDir = repositoryStateDirectory(main);

        assert.equal(repositoryStateDirectory(worktree1), sharedDir);
        assert.equal(repositoryStateDirectory(worktree2), sharedDir);
        assert.equal(existsSync(sharedDir), false);
        assert.equal(RunStore.latest(main), null);
        assert.equal(RunStore.latest(worktree1), null);
        assert.equal(RunStore.find(worktree2, 'nonexistent'), null);
        assert.equal(existsSync(sharedDir), false, 'read constructors must create no directories');

        // Start and pause a run in linked worktree1: primary and worktree2 must immediately see it.
        const paused = RunStore.reserve(worktree1, new Date('2026-11-26T10:00:00.000Z'));

        paused.save(minimalState(worktree1, paused.runId, 'paused', '2026-11-26T10:00:00.000Z'));
        assert.equal(RunStore.latest(main)?.runId, paused.runId);
        assert.equal(RunStore.latest(worktree2)?.runId, paused.runId);
        assert.equal(existsSync(checkoutStateDirectory(worktree1)), false, 'new worktree runs use common state dir');

        // Simulate a legacy per-worktree state directory in worktree2 that is newer: discovery must find it too.
        const legacyBase = checkoutStateDirectory(worktree2);
        const legacy = RunStore.reserve(worktree2, new Date('2026-11-26T10:05:00.000Z'), legacyBase);

        legacy.save(minimalState(worktree2, legacy.runId, 'held', '2026-11-26T10:05:00.000Z'));
        assert.equal(RunStore.latest(main)?.runId, legacy.runId, 'primary checkout must discover legacy per-worktree run');
        assert.equal(RunStore.latest(worktree1)?.runId, legacy.runId, 'sibling linked worktree must discover legacy per-worktree run');
        assert.equal(RunStore.find(main, paused.runId)?.runId, paused.runId);

        // Saving the earlier run again must NOT revert `current` back to paused.
        const reopened = RunStore.find(main, paused.runId)!;

        reopened.save(minimalState(worktree1, paused.runId, 'stopped', '2026-11-26T10:00:00.000Z'));
        assert.equal(RunStore.latest(main)?.runId, legacy.runId, 'an ordinary save cannot change the active run');
    });

    it('recovers failed first-save activation on retry via durable activation intent without stranding the run (AU-54)', () => {
        const { main } = repoWithWorktrees();
        const first = RunStore.reserve(main, new Date('2026-11-26T10:00:00.000Z'));

        first.save(minimalState(main, first.runId, 'done', '2026-11-26T10:00:00.000Z'));
        assert.equal(RunStore.latest(main)?.runId, first.runId);
        assert.equal(existsSync(join(first.directory, '.activation-pending')), false);

        // Reserve a second run, then inject a real filesystem failure on baseDirectory so
        // state.json persists inside second.directory while activate() fails on current.lock.
        const second = RunStore.reserve(main, new Date('2026-11-26T10:05:00.000Z'));

        assert.equal(existsSync(join(second.directory, '.activation-pending')), true);
        chmodSync(second.baseDirectory, 0o555);

        try {
            assert.throws(
                () => second.save(minimalState(main, second.runId, 'running', '2026-11-26T10:05:00.000Z')),
                /EACCES|permission denied|lock/i,
            );
            // state.json was durably written, activation did not complete yet, and intent survives;
            // ordinary discovery MUST already see the complete pending-activation snapshot so it is never stranded!
            assert.equal(existsSync(join(second.directory, 'state.json')), true);
            assert.equal(existsSync(join(second.directory, '.activation-pending')), true);
            assert.equal(RunStore.latest(main)?.runId, second.runId);
            assert.deepEqual(RunStore.unfinished(main).map((entry) => entry.state.runId), [second.runId]);
        } finally {
            chmodSync(second.baseDirectory, 0o755);
        }

        // Retrying save() after recovery must complete activation and clear `.activation-pending`.
        second.save(minimalState(main, second.runId, 'running', '2026-11-26T10:05:00.000Z'));
        assert.equal(RunStore.latest(main)?.runId, second.runId);
        assert.equal(existsSync(join(second.directory, '.activation-pending')), false);

        // Saving the earlier already-activated run must still not steal `current`.
        const reopenedFirst = RunStore.find(main, first.runId)!;

        reopenedFirst.save(minimalState(main, first.runId, 'done', '2026-11-26T10:00:00.000Z'));
        assert.equal(RunStore.latest(main)?.runId, second.runId);
    });

    it('discovers held runs across XDG_STATE_HOME changes and never lets a newer finished legacy pointer mask an older unfinished run (AU-26)', () => {
        const { main, worktree1, worktree2 } = repoWithWorktrees();
        const xdgA = mkdtempSync(join(tmpdir(), 'lad-au26-a-'));
        const xdgB = mkdtempSync(join(tmpdir(), 'lad-au26-b-'));

        // 1. Start and hold a run under XDG_STATE_HOME=xdgA from linked worktree1.
        process.env['XDG_STATE_HOME'] = xdgA;
        const heldRun = RunStore.reserve(worktree1, new Date('2026-11-26T10:00:00.000Z'));

        heldRun.save(minimalState(worktree1, heldRun.runId, 'held', '2026-11-26T10:00:00.000Z'));
        assert.equal(RunStore.latest(main)?.runId, heldRun.runId);
        assert.equal(git(main, 'status', '--porcelain'), '', 'active-run pointer inside .git/lad/ must not dirty the checkout');

        // 2. Switch XDG_STATE_HOME to xdgB: primary checkout and worktree2 MUST still discover the held run and block new starts.
        process.env['XDG_STATE_HOME'] = xdgB;
        assert.equal(RunStore.latest(main)?.runId, heldRun.runId, 'switching XDG_STATE_HOME must not hide a held run');
        assert.equal(RunStore.latest(worktree2)?.runId, heldRun.runId);
        assert.deepEqual(RunStore.unfinished(main).map((item) => item.state.runId), [heldRun.runId]);

        const blockedAcrossXdg = planRun(main, [join(main, 'any.json')]);

        assert.ok(blockedAcrossXdg.problems.some((line) => line.includes(heldRun.runId) && line.includes('held')));

        // 3. Within one XDG root, place a NEWER finished legacy pointer in worktree2: it must NOT mask the older held run!
        process.env['XDG_STATE_HOME'] = xdgA;
        const legacyBase = checkoutStateDirectory(worktree2);
        const newerDone = RunStore.reserve(worktree2, new Date('2026-11-26T10:10:00.000Z'), legacyBase);

        newerDone.save(minimalState(worktree2, newerDone.runId, 'done', '2026-11-26T10:10:00.000Z'));
        assert.equal(RunStore.latest(main)?.runId, heldRun.runId, 'newer finished legacy pointer must not mask older held run');
        assert.equal(RunStore.latest(worktree2)?.runId, heldRun.runId);
        assert.deepEqual(RunStore.unfinished(main).map((item) => item.state.runId), [heldRun.runId]);

        const blockedWithNewerDone = planRun(worktree2, [join(worktree2, 'any.json')]);

        assert.ok(blockedWithNewerDone.problems.some((line) => line.includes(heldRun.runId) && line.includes('held')));
    });

    it('serializes competing start, resume, answer, extend, bench, and watch disposition entry points across linked roots and 1,000 seeded schedules', async () => {
        const { main, worktree1, worktree2 } = repoWithWorktrees();
        const roots = [main, worktree1, worktree2];
        const fixedClock = new Date('2026-11-26T12:00:00.000Z');
        const runIds = new Set<string>();
        let seed = 0x12345678;
        const nextRand = (): number => {
            seed ^= seed << 13;
            seed ^= seed >>> 17;
            seed ^= seed << 5;

            return seed >>> 0;
        };

        // Hold the kernel lease from main, then attempt EVERY mutating entry point from linked worktrees.
        const held = acquireRepositoryLease(main);

        assert.ok(held !== null);

        try {
            const ext = extendFromFile(worktree1, join(worktree1, 'x.json'));

            assert.equal(ext.exitCode, 1);
            assert.match(ext.lines.join('\n'), /owns this repository|drives the run/i);

            const disp = await submitGroupDisposition(worktree2, {
                requestId: 'req-busy',
                run: 'r1',
                occurrence: 0,
                revision: 1,
                group: 'g1',
                decisions: [],
            });

            assert.equal(disp.status, 409);
            assert.match(disp.lines.join('\n'), /repository lease/i);

            assert.equal(await runCommand('run', ['--repo', worktree1, 'missing.json']), 1);
            assert.equal(await runCommand('resume', ['--repo', worktree2]), 1);
            assert.equal(await runCommand('answer', ['--repo', worktree1, 'yes']), 1);
            assert.equal(await runCommand('bench', ['--repo', worktree2, 'bench.json']), 1);
        } finally {
            held.release();
        }

        // Blueprint Row 15: 1,000 seeded schedules rotating across ALL 7 real competing entry points
        // (`extendFromFile`, `submitGroupDisposition`, `run`, `resume`, `answer`, `bench`, `RunStore.reserve`)
        // across all 3 linked worktrees, asserting exclusive serialization, unique same-clock IDs, and intact refs!
        const baseDevelopOid = git(main, 'rev-parse', 'develop');
        const dummyListPath = join(main, 'missing-schedule.json');
        const opCounts = [0, 0, 0, 0, 0, 0, 0];
        let capturedBusyStderr = '';
        const origStderrWrite = process.stderr.write.bind(process.stderr);

        process.stderr.write = ((chunk: unknown) => {
            capturedBusyStderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');

            return true;
        }) as typeof process.stderr.write;

        try {
            for (let step = 0; step < 1000; step += 1) {
                const firstRoot = roots[nextRand() % roots.length]!;
                const secondRoot = roots[nextRand() % roots.length]!;
                const op = nextRand() % 7;
                const first = acquireRepositoryLease(firstRoot);

                assert.ok(first !== null, `step ${step}: firstRoot must acquire lease`);
                assert.equal(acquireRepositoryLease(secondRoot), null, `step ${step}: competing root cannot acquire a second lease`);
                opCounts[op] = (opCounts[op] ?? 0) + 1;
                capturedBusyStderr = '';

                if (op === 0) {
                    const ext = extendFromFile(secondRoot, dummyListPath);

                    assert.equal(ext.exitCode, 1);
                    assert.match(ext.lines.join('\n'), /owns this repository|drives the run/i);
                } else if (op === 1) {
                    const disp = await submitGroupDisposition(secondRoot, {
                        requestId: `sched-${step}`,
                        run: 'r1',
                        occurrence: 0,
                        revision: 1,
                        group: 'g1',
                        decisions: [],
                    });

                    assert.equal(disp.status, 409);
                    assert.match(disp.lines.join('\n'), /repository lease/i);
                } else if (op === 2) {
                    assert.equal(await runCommand('run', ['--repo', secondRoot, dummyListPath]), 1);
                    assert.match(capturedBusyStderr, /owns this repository|holds this repository|repository lease|drives the run/i);
                } else if (op === 3) {
                    assert.equal(await runCommand('resume', ['--repo', secondRoot]), 1);
                    assert.match(capturedBusyStderr, /owns this repository|holds this repository|repository lease|drives the run/i);
                } else if (op === 4) {
                    assert.equal(await runCommand('answer', ['--repo', secondRoot, 'yes']), 1);
                    assert.match(capturedBusyStderr, /owns this repository|holds this repository|repository lease|drives the run/i);
                } else if (op === 5) {
                    assert.equal(await runCommand('bench', ['--repo', secondRoot, dummyListPath]), 1);
                    assert.match(capturedBusyStderr, /owns this repository|holds this repository|repository lease|drives the run/i);
                } else {
                    const reserved = RunStore.reserve(firstRoot, fixedClock);

                    assert.equal(runIds.has(reserved.runId), false, 'identical clocks must still reserve unique run directories');
                    runIds.add(reserved.runId);
                }

                first.release();
            }
        } finally {
            process.stderr.write = origStderrWrite;
        }

        assert.ok(
            opCounts.every((count) => count >= 90),
            `all 7 competing entry points (extend, disposition, run, resume, answer, bench, reserve) must be heavily exercised across 1,000 schedules: ${JSON.stringify(opCounts)}`,
        );
        assert.equal(runIds.size, opCounts[6], 'every reservation across 1,000 schedules must produce a distinct runId');
        assert.equal(git(main, 'rev-parse', 'develop'), baseDevelopOid, 'develop ref must remain completely intact after 1,000 schedules');
        assert.equal(git(worktree1, 'rev-parse', 'HEAD'), baseDevelopOid, 'worktree1 ref must remain intact');
        assert.equal(git(worktree2, 'rev-parse', 'HEAD'), baseDevelopOid, 'worktree2 ref must remain intact');
    });

    it('uses kernel lease as authority over stale reused runner.pid across extend, answer, resume, bench, and watch', async () => {
        const { main } = repoWithWorktrees();
        const store = RunStore.reserve(main, new Date('2026-11-26T11:00:00.000Z'));

        store.save(minimalState(main, store.runId, 'held', '2026-11-26T11:00:00.000Z'));
        // Write our own live PID into runner.pid without holding a repository lease.
        store.claim();

        assert.equal(store.runnerPid(), process.pid);
        assert.equal(store.isDriven(main), false, 'isDriven(repository) must consult kernel lease, not stale PID');

        const ext = extendFromFile(main, join(main, 'nope.json'));

        assert.doesNotMatch(ext.lines.join('\n'), /drives the run now/i);
        assert.match(ext.lines.join('\n'), /doesn't exist/);

        const disp = await submitGroupDisposition(main, {
            requestId: 'req-stale-pid',
            run: store.runId,
            occurrence: 0,
            revision: 1,
            group: 'g1',
            decisions: [],
        });

        assert.doesNotMatch(disp.lines.join('\n'), /process drives the run now/i);
        assert.match(disp.lines.join('\n'), /held run|branch to merge|occurrence 0 does not exist/i);

        // Answer, resume, and bench must also ignore stale runner.pid once they acquire the kernel lease.
        assert.equal(await runCommand('resume', ['--repo', main, '--merge']), 1);
        assert.equal(await runCommand('answer', ['--repo', main, 'ok']), 1);
        assert.equal(await runCommand('bench', ['--repo', main]), 1);
    });

    it('quarantines torn trailing JSONL fragments on events and transcripts, deduplicates explicit eventIds, and stops on interior corruption', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-jsonl-'));
        const log = join(dir, 'events.jsonl');

        lockedAppendJsonl(log, { eventId: 'ev-1', seq: 1, type: 'ok' });
        const dup = lockedAppendJsonl(log, { eventId: 'ev-1', seq: 99, type: 'duplicate' }, { dedupeKey: { field: 'eventId', value: 'ev-1' } });

        assert.equal(dup.deduplicated, true);
        assert.equal(readJsonlSafe(log).items.length, 1);

        appendFileSync(log, '{"seq":2,"type":"torn');

        const before = readJsonlSafe<{ seq: number }>(log);

        assert.deepEqual(before, { items: [{ eventId: 'ev-1', seq: 1, type: 'ok' }], tornTail: true });

        const appended = lockedAppendJsonl(log, { eventId: 'ev-3', seq: 3, type: 'recovered' });

        assert.ok(appended.quarantined !== null && existsSync(appended.quarantined));
        assert.equal(readFileSync(appended.quarantined, 'utf8'), '{"seq":2,"type":"torn');
        assert.deepEqual(readJsonlSafe<{ seq: number }>(log).items.map((item) => item.seq), [1, 3]);

        // Transcript stream must also quarantine torn tails and preserve raw JSON lines.
        const { main } = repoWithWorktrees();
        const store = RunStore.reserve(main);

        store.save(minimalState(main, store.runId, 'running'));
        store.transcript('audit', '{"type":"assistant","raw":1}');
        appendFileSync(join(store.directory, 'transcripts', 'audit.jsonl'), '{"type":"torn');
        store.transcript('audit', '{"type":"result","raw":2}');
        assert.deepEqual(
            readJsonlSafe<{ type: string }>(join(store.directory, 'transcripts', 'audit.jsonl')).items.map((item) => item.type),
            ['assistant', 'result'],
        );

        // Interior corruption must halt the writer rather than silently dropping records.
        const corrupt = join(dir, 'corrupt.jsonl');

        writeFileSync(corrupt, '{"seq":1}\n{not-json\n{"seq":3}\n');
        assert.throws(() => readJsonlSafe(corrupt), JsonlCorruptionError);
        assert.throws(() => lockedAppendJsonl(corrupt, { seq: 4 }), JsonlCorruptionError);
    });

    it('parses dotted punch-list IDs via lastIndexOf and never steals a suspended note-lock holder across SIGSTOP/SIGCONT', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-notes-r1-'));
        const dotted = notesFile(dir, 'pay.v2', 'audit');
        const occurred = notesFile(dir, 'pay.v2', 'audit', 2);

        assert.equal(taskOf(dotted), 'audit');
        assert.equal(taskOf(occurred), 'audit');

        const events: Record<string, unknown>[] = [];

        addNote(dotted, { agent: 'main', type: 'candidate', text: 'Check rounding', file: null, line: null });
        copyNotesToEvents(dotted, 0, (record) => events.push(record));
        assert.equal(events[0]?.['task'], 'audit');

        // Blueprint Row 14: genuinely suspend a live child note-lock holder via SIGSTOP across sustained
        // contention; competing writer must be refused cleanly without stealing or replacing the lock inode,
        // and the successor after SIGCONT + release must write N-2 on the exact same inode!
        const lockPath = `${dotted}.flock`;
        const holderScript = join(dir, 'hold-note-lock.mjs');

        writeFileSync(holderScript, [
            `import { acquireFileLock } from ${JSON.stringify(join(process.cwd(), 'runner/src/ownership.ts'))};`,
            `const lock = acquireFileLock(${JSON.stringify(lockPath)}, { waitMs: 0 });`,
            'if (!lock) process.exit(2);',
            'process.stdout.write("LOCKED\\n");',
            'process.stdin.resume();',
            'process.stdin.on("end", () => { lock.release(); process.exit(0); });',
        ].join('\n'));

        const holder = spawn(process.execPath, [holderScript], { stdio: ['pipe', 'pipe', 'pipe'] });

        await new Promise<void>((resolveReady, rejectReady) => {
            let out = '';

            holder.stdout.on('data', (chunk: Buffer) => {
                out += chunk.toString('utf8');
                if (out.includes('LOCKED')) resolveReady();
            });
            holder.on('exit', (code) => {
                if (!out.includes('LOCKED')) rejectReady(new Error(`holder exited early with ${code}`));
            });
        });

        const inodeWhileHeld = statSync(lockPath).ino;

        try {
            // Suspend the live lock holder with SIGSTOP to simulate an arbitrarily stalled writer.
            holder.kill('SIGSTOP');
            await new Promise((resolveWait) => setTimeout(resolveWait, 350));

            const startWait = Date.now();

            assert.throws(
                () => addNote(dotted, { agent: 'sub', type: 'observation', text: 'Must not steal', file: null, line: null }, new Date(), { waitMs: 250 }),
                /holds the lock/,
            );
            assert.ok(Date.now() - startWait >= 200, 'competing writer must observe sustained kernel lock refusal while holder is suspended');
            assert.equal(readNotes(dotted).length, 1);
            assert.equal(statSync(lockPath).ino, inodeWhileHeld, 'refused writer must NEVER unlink or replace the held lock inode');
            assert.equal(readdirSync(join(dir, 'notes', 'occ-0')).some((name) => name.endsWith('.flock')), true);
        } finally {
            holder.kill('SIGCONT');
            holder.stdin.end();
            await new Promise<void>((resolveExit) => {
                holder.on('close', () => resolveExit());
            });
        }

        const second = addNote(dotted, { agent: 'sub', type: 'observation', text: 'After release', file: null, line: null });

        assert.equal(second.id, 'N-2');
        assert.equal(readNotes(dotted).length, 2);
        assert.equal(statSync(lockPath).ino, inodeWhileHeld, 'successor note writer must reuse the exact same lock inode');
    });
});
