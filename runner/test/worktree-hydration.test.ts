import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { hydrateWorktreeRuntime, withIsolatedBaseline } from '../src/candidate.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { bwrapReadOnlyWorks, runShell, systemdScopesWork } from '../src/exec.ts';
import { Git } from '../src/git.ts';
import { acquireRepositoryLease } from '../src/ownership.ts';
import { buildControlVersion, prepareGateRuntimeMounts, publish, sameControlVersion } from '../src/publisher.ts';
import { RunStore } from '../src/state.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { PunchListRun, RunState } from '../src/state.ts';

function gitExec(cwd: string, args: string[]): string {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });

    if (res.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    }

    return res.stdout.trim();
}

function makeLaravelLikeRepo(options: { trailingSlashIgnore?: boolean; gateCommands?: string[]; symlinkGitkeep?: boolean } = {}): { root: string; baseOid: string; cleanup: () => void } {
    const root = mkdtempSync(join(tmpdir(), 'lad-hydrate-'));

    gitExec(root, ['init', '-b', 'develop']);
    gitExec(root, ['config', 'user.name', 'Test User']);
    gitExec(root, ['config', 'user.email', 'test@example.com']);

    writeFileSync(join(root, '.gitignore'), [
        options.trailingSlashIgnore ? 'vendor/' : '/vendor',
        options.trailingSlashIgnore ? 'node_modules/' : '/node_modules',
        '/public/build',
        'test-results/',
        '/.phpunit.cache',
        '.env',
        '',
    ].join('\n'));
    mkdirSync(join(root, 'app'), { recursive: true });
    mkdirSync(join(root, 'public'), { recursive: true });
    mkdirSync(join(root, 'bootstrap', 'cache'), { recursive: true });
    mkdirSync(join(root, 'storage', 'logs'), { recursive: true });
    mkdirSync(join(root, 'storage', 'framework', 'views'), { recursive: true });
    writeFileSync(join(root, 'app', 'Example.php'), '<?php // base\n');
    writeFileSync(join(root, 'public', 'index.php'), '<?php // index\n');
    writeFileSync(join(root, 'bootstrap', 'cache', '.gitignore'), '*\n!.gitignore\n');
    writeFileSync(join(root, 'storage', 'logs', '.gitignore'), '*\n!.gitignore\n');
    if (options.symlinkGitkeep) {
        symlinkSync('.gitignore', join(root, 'storage', 'logs', '.gitkeep'));
    }
    writeFileSync(join(root, 'storage', 'framework', 'views', '.gitignore'), '*\n!.gitignore\n');
    writeFileSync(join(root, 'composer.json'), '{"name":"example/app"}\n');
    writeFileSync(join(root, 'phpunit.xml'), '<phpunit/>\n');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
        gate: options.gateCommands ?? [
            `${JSON.stringify(process.execPath)} -e ${JSON.stringify([
                'const fs = require("node:fs");',
                'const envText = fs.readFileSync(".env", "utf8");',
                'if (!envText.includes("APP_ENV=local")) process.exit(11);',
                'try { fs.writeFileSync(".env", "HACKED"); process.exit(12); } catch (e) { if (e.code !== "EROFS" && e.code !== "EACCES") process.exit(13); }',
                'try { fs.writeFileSync("app/Example.php", "MUTATED"); process.exit(14); } catch (e) { if (e.code !== "EROFS" && e.code !== "EACCES") process.exit(15); }',
                'fs.writeFileSync("storage/logs/gate.log", "ok\\n");',
                'fs.writeFileSync("storage/framework/views/compiled.php", "<?php\\n");',
                'fs.writeFileSync("bootstrap/cache/packages.php", "<?php return [];\\n");',
                'fs.writeFileSync("public/build/manifest.json", "{}");',
                'fs.writeFileSync("test-results/smoke.txt", "ok\\n");',
                'if (!fs.readFileSync("vendor/autoload.php", "utf8").includes("AUTOLOAD")) process.exit(16);',
            ].join(' '))}`,
        ],
        defaultProfile: 'anthropic-opus-5.5',
        base: 'develop',
    }, null, 2));

    gitExec(root, ['add', '.']);
    if (options.symlinkGitkeep) {
        gitExec(root, ['add', '-f', 'storage/logs/.gitkeep']);
    }
    gitExec(root, ['commit', '-m', ':tada: Initial Laravel-like repo']);
    const baseOid = gitExec(root, ['rev-parse', 'HEAD']);

    mkdirSync(join(root, 'vendor', 'pkg', 'bin'), { recursive: true });
    mkdirSync(join(root, 'vendor', 'bin'), { recursive: true });
    writeFileSync(join(root, 'vendor', 'autoload.php'), '<?php // AUTOLOAD\n');
    writeFileSync(join(root, 'vendor', 'pkg', 'bin', 'tool'), '#!/bin/sh\necho ok\n');
    symlinkSync('../pkg/bin/tool', join(root, 'vendor', 'bin', 'tool'));

    mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'pkg.js'), 'module.exports = 1;\n');
    writeFileSync(join(root, 'node_modules', '.bin', 'vite'), '#!/bin/sh\necho vite\n');
    writeFileSync(join(root, '.env'), 'APP_ENV=local\nDB_HOST=127.0.0.1\n');

    return {
        root,
        baseOid,
        cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
}

function makePublishFixture(root: string, baseOid: string, topicOid: string, store: RunStore): { punchList: PunchList; run: PunchListRun; state: RunState } {
    const punchList: PunchList = {
        schemaVersion: 1,
        id: 'laravel-gate',
        kind: 'feature',
        after: 'merge',
        title: 'Laravel gate scratch mount check',
        goal: 'Verify read-only candidate gate supports Laravel scratch dirs and read-only .env.',
        authority: [],
        tasks: [{
            id: 'build',
            title: 'Update Example',
            mode: 'FEATURE_IMPLEMENTATION',
            goal: 'Update Example.php',
            allowed: 'code',
            steps: ['Edit app/Example.php'],
            outcomes: ['Example.php updated'],
        }],
    };
    const listPath = join(store.directory, 'punchlists', '0-laravel-gate.json');
    const listJson = JSON.stringify(punchList);
    const listDigest = createHash('sha256').update(listJson).digest('hex');

    mkdirSync(join(store.directory, 'punchlists'), { recursive: true });
    writeFileSync(listPath, listJson);

    const run: PunchListRun = {
        id: 'laravel-gate',
        occurrence: 0,
        file: listPath,
        digest: listDigest,
        branch: 'feature/laravel-gate',
        base: 'develop',
        after: 'merge',
        status: 'running',
        tasks: [{
            id: 'build',
            profile: 'anthropic-opus-5.5',
            effort: 'high',
            status: 'done',
            sessionId: null,
            turns: 1,
            rounds: 0,
            startCommit: baseOid,
            endCommit: topicOid,
            failures: [],
            questions: [],
            runnerQuestion: false,
            approvedPackages: [],
            pendingApproval: [],
            reverify: false,
            result: {
                status: 'done',
                summary: 'Updated Example.php',
                questions: [],
                guidanceUsed: [],
                steps: [],
                findings: [],
                findingReview: [],
                coverage: [],
                notes: [],
                noteReview: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: null,
            },
            nextMessage: null,
            steers: [],
        }],
    };
    const state: RunState = {
        runId: store.runId,
        createdAt: new Date().toISOString(),
        repository: root,
        status: 'running',
        reason: null,
        punchLists: [run],
        revision: 1,
    };

    store.save(state);

    return { punchList, run, state };
}

describe('worktree runtime hydration and read-only gate scratch mounts', () => {
    it('hydrates gitignored vendor/ and node_modules/ (including directory-only ignore rules), relocates internal absolute symlinks, and leaves git status clean', async () => {
        const { root, baseOid, cleanup } = makeLaravelLikeRepo({ trailingSlashIgnore: true });

        try {
            writeFileSync(join(root, 'unignored.tmp'), 'should-not-copy\n');
            symlinkSync(join(realpathSync(root), 'vendor', 'pkg', 'bin', 'tool'), join(root, 'vendor', 'bin', 'abs-tool'));

            await withIsolatedBaseline(root, root, baseOid, ['app/Example.php'], async (isolatedDir) => {
                const realIso = realpathSync(isolatedDir);

                assert.equal(existsSync(join(isolatedDir, 'vendor', 'autoload.php')), true);
                assert.equal(existsSync(join(isolatedDir, 'node_modules', 'pkg.js')), true);
                assert.equal(readFileSync(join(isolatedDir, '.env'), 'utf8'), 'APP_ENV=local\nDB_HOST=127.0.0.1\n');
                assert.equal(existsSync(join(isolatedDir, 'unignored.tmp')), false);

                // PHP __DIR__ / realpath MUST resolve inside isolatedDir, never back to sourceRoot!
                assert.equal(realpathSync(join(isolatedDir, 'vendor', 'autoload.php')), join(realIso, 'vendor', 'autoload.php'));

                // Relative link remains verbatim, and absolute in-tree link is relocated inside isolatedDir!
                assert.equal(lstatSync(join(isolatedDir, 'vendor', 'bin', 'tool')).isSymbolicLink(), true);
                assert.equal(readlinkSync(join(isolatedDir, 'vendor', 'bin', 'tool')), '../pkg/bin/tool');
                assert.equal(realpathSync(join(isolatedDir, 'vendor', 'bin', 'abs-tool')), join(realIso, 'vendor', 'pkg', 'bin', 'tool'));

                // Mutating hydrated .env or vendor inside isolatedDir must NEVER mutate root.
                writeFileSync(join(isolatedDir, '.env'), 'APP_ENV=testing\n');
                writeFileSync(join(isolatedDir, 'vendor', 'autoload.php'), '<?php // CHANGED\n');
                assert.equal(readFileSync(join(root, '.env'), 'utf8'), 'APP_ENV=local\nDB_HOST=127.0.0.1\n');
                assert.equal(readFileSync(join(root, 'vendor', 'autoload.php'), 'utf8'), '<?php // AUTOLOAD\n');

                assert.equal(gitExec(isolatedDir, ['status', '--porcelain']), '');
            });
        } finally {
            cleanup();
        }
    });

    it('hydrateWorktreeRuntime skips non-ignored dependency dirs and fails closed on dangling or escaping symlinks', () => {
        const src = mkdtempSync(join(tmpdir(), 'lad-hydrate-src-'));
        const dst = mkdtempSync(join(tmpdir(), 'lad-hydrate-dst-'));

        try {
            gitExec(dst, ['init', '-b', 'main']);
            gitExec(dst, ['config', 'user.name', 'Test']);
            gitExec(dst, ['config', 'user.email', 'test@example.com']);
            writeFileSync(join(dst, 'README.md'), 'hi\n');
            gitExec(dst, ['add', '.']);
            gitExec(dst, ['commit', '-m', 'init']);

            mkdirSync(join(src, 'vendor'), { recursive: true });
            writeFileSync(join(src, 'vendor', 'autoload.php'), 'x');
            writeFileSync(join(src, '.env'), 'SECRET=1\n');

            // Neither vendor nor .env is gitignored in dst, so hydration must skip both.
            hydrateWorktreeRuntime(src, dst);
            assert.equal(existsSync(join(dst, 'vendor')), false);
            assert.equal(existsSync(join(dst, '.env')), false);

            // Now ignore vendor/ and introduce a dangling symlink inside src/vendor: hydration must throw and clean up dst/vendor.
            writeFileSync(join(dst, '.gitignore'), 'vendor/\n');
            symlinkSync('missing-target', join(src, 'vendor', 'broken-link'));
            assert.throws(() => hydrateWorktreeRuntime(src, dst), /dangling symlink/);
            assert.equal(existsSync(join(dst, 'vendor')), false);
        } finally {
            rmSync(src, { recursive: true, force: true });
            rmSync(dst, { recursive: true, force: true });
        }
    });

    it('regenerates Composer classmap inside isolated baseline so renamed classes still load at startOid', async (t) => {
        if (spawnSync('php', ['-v']).status !== 0 || spawnSync('composer', ['--version']).status !== 0) {
            t.skip('php or composer unavailable');

            return;
        }

        const root = mkdtempSync(join(tmpdir(), 'lad-composer-baseline-'));

        try {
            gitExec(root, ['init', '-b', 'develop']);
            gitExec(root, ['config', 'user.name', 'Test']);
            gitExec(root, ['config', 'user.email', 'test@example.com']);
            writeFileSync(join(root, '.gitignore'), '/vendor\n');
            writeFileSync(join(root, 'composer.json'), JSON.stringify({
                name: 'demo/app',
                autoload: { classmap: ['src/'] },
            }, null, 2));
            mkdirSync(join(root, 'src'), { recursive: true });
            writeFileSync(join(root, 'src', 'OldThing.php'), '<?php namespace Demo; class OldThing {}\n');
            gitExec(root, ['add', '.']);
            gitExec(root, ['commit', '-m', ':tada: Base with OldThing']);
            const baseOid = gitExec(root, ['rev-parse', 'HEAD']);

            // Candidate renames OldThing -> NewThing and dumps authoritative classmap.
            rmSync(join(root, 'src', 'OldThing.php'));
            writeFileSync(join(root, 'src', 'NewThing.php'), '<?php namespace Demo; class NewThing {}\n');
            const dump = spawnSync('composer', ['dump-autoload', '-a', '--no-interaction', '--quiet'], { cwd: root, encoding: 'utf8' });

            assert.equal(dump.status, 0, dump.stderr);

            await withIsolatedBaseline(root, root, baseOid, [], async (isolatedDir) => {
                const probe = spawnSync('php', ['-r', 'require "vendor/autoload.php"; echo (is_file("src/OldThing.php") ? "1" : "0") . "," . (class_exists("Demo\\\\OldThing") ? "1" : "0");'], {
                    cwd: isolatedDir,
                    encoding: 'utf8',
                });

                assert.equal(probe.status, 0, probe.stderr);
                assert.equal(probe.stdout.trim(), '1,1');
            });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('runShell returns 124 on timeout even if top-level child exited 0, drains buffered stdio, and reaps detached descendants', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-stdio-leak-'));

        try {
            // Regression #9: timeout firing during flush window after child exits 0 MUST report exitCode 124 + timedOut true.
            const timed = await runShell(
                '(trap "sleep 0.35; exit 0" TERM; sleep 1) & exit 0',
                dir,
                { memoryMax: '1G', cpuQuota: '200%' },
                { direct: true, timeoutMs: 180, killGraceMs: 1000 },
            );

            assert.equal(timed.timedOut, true);
            assert.equal(timed.exitCode, 124);
            assert.equal(timed.cleanupConfirmed, true);

            // Regression #10: bytes written to both pipes before event-loop stall MUST be drained without loss.
            const wroteMarker = join(dir, 'wrote.flag');
            const drainPending = runShell(
                `(sleep 0.13; printf hello && printf error >&2 && touch ${JSON.stringify(wroteMarker)}) & exit 0`,
                dir,
                { memoryMax: '1G', cpuQuota: '200%' },
                { direct: true, timeoutMs: 3000 },
            );

            setTimeout(() => setImmediate(() => {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 420);
            }), 60);

            const drained = await drainPending;

            assert.equal(existsSync(wroteMarker), true);
            assert.equal(drained.stdout, 'hello');
            assert.equal(drained.stderr, 'error');
            assert.equal(drained.truncated, false);
            assert.equal(drained.cleanupConfirmed, true);

            // Regression #12: truly detached descendant (separate PGID via setsid) is reaped cleanly under systemd scope!
            const useScope = systemdScopesWork();
            const cmd = useScope
                ? `node -e "const { spawn } = require('node:child_process'); const c = spawn('sleep', ['30'], { detached: true, stdio: ['ignore', process.stdout, process.stderr] }); c.unref(); console.log('DETACHED:' + c.pid);"`
                : 'sleep 30 & echo "DETACHED:$!"';
            const t0 = Date.now();
            const outcome = await runShell(
                cmd,
                dir,
                { memoryMax: '1G', cpuQuota: '200%' },
                { direct: !useScope, timeoutMs: 10_000, killGraceMs: 250 },
            );
            const elapsed = Date.now() - t0;
            const pidMatch = /DETACHED:(\d+)/.exec(outcome.stdout);

            assert.equal(outcome.exitCode, 0);
            assert.equal(outcome.timedOut, false);
            assert.equal(outcome.cleanupConfirmed, true);
            assert.ok(pidMatch !== null, `expected DETACHED:<pid> in stdout, got: ${outcome.stdout}`);
            assert.ok(elapsed < 5000, `expected prompt completion after child exit, took ${elapsed}ms`);

            const detachedPid = Number(pidMatch[1]);
            let alive = true;

            try {
                process.kill(detachedPid, 0);
            } catch {
                alive = false;
            }

            assert.equal(alive, false, `detached descendant pid ${detachedPid} must be terminated before runShell returns`);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('binds ignored .env bytes and Playwright browser cache into ControlVersion so changes invalidate gate receipts', () => {
        const { root, baseOid, cleanup } = makeLaravelLikeRepo();
        const stateHome = mkdtempSync(join(tmpdir(), 'lad-ctrl-state-'));
        const fakeHomeWithPw = mkdtempSync(join(tmpdir(), 'lad-home-pw-'));
        const fakeHomeNoPw = mkdtempSync(join(tmpdir(), 'lad-home-nopw-'));
        const prevStateHome = process.env['XDG_STATE_HOME'];
        const prevHome = process.env['HOME'];
        const prevPw = process.env['PLAYWRIGHT_BROWSERS_PATH'];
        const prevXdgCache = process.env['XDG_CACHE_HOME'];

        process.env['XDG_STATE_HOME'] = stateHome;
        mkdirSync(join(fakeHomeWithPw, '.cache', 'ms-playwright'), { recursive: true });

        try {
            const store = new RunStore(root, '20261130-010001');
            const config = loadRepositoryConfig(root);
            const { punchList, run } = makePublishFixture(root, baseOid, baseOid, store);

            // Finding #1: changing .env MUST invalidate ControlVersion!
            const cvBefore = buildControlVersion(run, punchList, config, root, 1, baseOid);

            writeFileSync(join(root, '.env'), 'APP_ENV=testing\nDB_HOST=127.0.0.1\n');
            const cvAfterEnv = buildControlVersion(run, punchList, config, root, 1, baseOid);

            assert.equal(sameControlVersion(cvBefore, cvAfterEnv), false, 'changing ignored .env must invalidate ControlVersion');

            // Finding #4: HOME with .cache/ms-playwright vs HOME without it MUST produce distinct ControlVersion.environment!
            delete process.env['PLAYWRIGHT_BROWSERS_PATH'];
            delete process.env['XDG_CACHE_HOME'];
            process.env['HOME'] = fakeHomeWithPw;
            const cvWithPw = buildControlVersion(run, punchList, config, root, 1, baseOid);

            process.env['HOME'] = fakeHomeNoPw;
            const cvNoPw = buildControlVersion(run, punchList, config, root, 1, baseOid);

            assert.notEqual(cvWithPw.environment, cvNoPw.environment, 'Playwright browser fallback availability must bind into ControlVersion.environment');
        } finally {
            if (prevStateHome === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevStateHome;
            if (prevHome === undefined) delete process.env['HOME'];
            else process.env['HOME'] = prevHome;
            if (prevPw === undefined) delete process.env['PLAYWRIGHT_BROWSERS_PATH'];
            else process.env['PLAYWRIGHT_BROWSERS_PATH'] = prevPw;
            if (prevXdgCache === undefined) delete process.env['XDG_CACHE_HOME'];
            else process.env['XDG_CACHE_HOME'] = prevXdgCache;
            rmSync(stateHome, { recursive: true, force: true });
            rmSync(fakeHomeWithPw, { recursive: true, force: true });
            rmSync(fakeHomeNoPw, { recursive: true, force: true });
            cleanup();
        }
    });

    it('allows Laravel & Playwright scratch writes, preserves XDG Playwright cache, never hides tracked symlinks, and keeps tracked files immutable under bwrap', async (t) => {
        if (!bwrapReadOnlyWorks()) {
            t.skip('bwrap read-only mount unavailable in this environment');

            return;
        }

        const { root, baseOid, cleanup } = makeLaravelLikeRepo();
        const stateHome = mkdtempSync(join(tmpdir(), 'lad-hydrate-state-'));
        const xdgCache = mkdtempSync(join(tmpdir(), 'lad-xdg-pw-'));
        const fakeHomeNoPw = mkdtempSync(join(tmpdir(), 'lad-home-empty-'));
        const prevStateHome = process.env['XDG_STATE_HOME'];
        const prevHome = process.env['HOME'];
        const prevXdgCache = process.env['XDG_CACHE_HOME'];
        const prevPw = process.env['PLAYWRIGHT_BROWSERS_PATH'];

        mkdirSync(join(xdgCache, 'ms-playwright'), { recursive: true });
        writeFileSync(join(xdgCache, 'ms-playwright', 'marker.txt'), 'ok\n');
        process.env['XDG_STATE_HOME'] = stateHome;
        process.env['HOME'] = fakeHomeNoPw;
        process.env['XDG_CACHE_HOME'] = xdgCache;
        delete process.env['PLAYWRIGHT_BROWSERS_PATH'];

        try {
            gitExec(root, ['checkout', '-b', 'feature/laravel-gate']);
            writeFileSync(join(root, 'app', 'Example.php'), '<?php // updated\n');
            // Verify gate also receives PLAYWRIGHT_BROWSERS_PATH resolved from XDG_CACHE_HOME!
            const cfgObj = JSON.parse(readFileSync(join(root, 'ladstack.json'), 'utf8')) as { gate: string[] };
            cfgObj.gate.push(`${JSON.stringify(process.execPath)} -e ${JSON.stringify('const fs = require("node:fs"); const p = process.env.PLAYWRIGHT_BROWSERS_PATH || ""; if (!p || !fs.existsSync(p + "/marker.txt")) process.exit(21);')}`);
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify(cfgObj, null, 2));
            gitExec(root, ['add', 'app/Example.php', 'ladstack.json']);
            gitExec(root, ['commit', '-m', ':sparkles: Update Example.php']);
            const topicOid = gitExec(root, ['rev-parse', 'HEAD']);
            gitExec(root, ['checkout', 'develop']);
            // Sync ladstack.json on develop so buildControlVersion sees the same config.
            writeFileSync(join(root, 'ladstack.json'), JSON.stringify(cfgObj, null, 2));
            gitExec(root, ['add', 'ladstack.json']);
            gitExec(root, ['commit', '-m', ':wrench: Add Playwright XDG check to gate']);
            const developOid = gitExec(root, ['rev-parse', 'HEAD']);

            const store = new RunStore(root, '20261130-010000');
            const config = loadRepositoryConfig(root);
            const git = new Git(root);
            const { punchList, run, state } = makePublishFixture(root, developOid, topicOid, store);
            const lease = acquireRepositoryLease(root);

            assert.ok(lease !== null);

            try {
                const outcome = await publish(
                    lease,
                    { root, config, store, git, print: () => {}, interrupted: false, lease },
                    { state, run, occurrence: 0, punchList, by: 'runner', deleteTopic: false, skipRest: false, unresolvedCritical: [] },
                );

                assert.equal(outcome.outcome, 'published', outcome.message ?? 'expected published');
                assert.equal(gitExec(root, ['rev-parse', 'develop']) !== developOid, true);
                assert.equal(readFileSync(join(root, 'app', 'Example.php'), 'utf8'), '<?php // updated\n');
            } finally {
                lease.release();
            }

            // Regression #2: tracked symlink `storage/logs/.gitkeep` MUST remain visible as a symlink inside the gate!
            const symFixture = makeLaravelLikeRepo({
                symlinkGitkeep: true,
                gateCommands: ['test -L storage/logs/.gitkeep'],
            });

            try {
                gitExec(symFixture.root, ['checkout', '-b', 'feature/laravel-gate']);
                writeFileSync(join(symFixture.root, 'app', 'Example.php'), '<?php // sym\n');
                gitExec(symFixture.root, ['add', 'app/Example.php']);
                gitExec(symFixture.root, ['commit', '-m', ':sparkles: Keep tracked symlink visible']);
                const symTopic = gitExec(symFixture.root, ['rev-parse', 'HEAD']);
                gitExec(symFixture.root, ['checkout', 'develop']);

                const symStore = new RunStore(symFixture.root, '20261130-010002');
                const symCfg = loadRepositoryConfig(symFixture.root);
                const symGit = new Git(symFixture.root);
                const symBuilt = makePublishFixture(symFixture.root, symFixture.baseOid, symTopic, symStore);
                const symLease = acquireRepositoryLease(symFixture.root);

                assert.ok(symLease !== null);

                try {
                    const symOut = await publish(
                        symLease,
                        { root: symFixture.root, config: symCfg, store: symStore, git: symGit, print: () => {}, interrupted: false, lease: symLease },
                        { state: symBuilt.state, run: symBuilt.run, occurrence: 0, punchList: symBuilt.punchList, by: 'runner', deleteTopic: false, skipRest: false, unresolvedCritical: [] },
                    );

                    assert.equal(symOut.outcome, 'published', symOut.message ?? 'tracked symlink must remain visible in gate');
                } finally {
                    symLease.release();
                }
            } finally {
                symFixture.cleanup();
            }
        } finally {
            if (prevStateHome === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevStateHome;
            if (prevHome === undefined) delete process.env['HOME'];
            else process.env['HOME'] = prevHome;
            if (prevXdgCache === undefined) delete process.env['XDG_CACHE_HOME'];
            else process.env['XDG_CACHE_HOME'] = prevXdgCache;
            if (prevPw === undefined) delete process.env['PLAYWRIGHT_BROWSERS_PATH'];
            else process.env['PLAYWRIGHT_BROWSERS_PATH'] = prevPw;
            rmSync(stateHome, { recursive: true, force: true });
            rmSync(xdgCache, { recursive: true, force: true });
            rmSync(fakeHomeNoPw, { recursive: true, force: true });
            cleanup();
        }
    });

    it('rolls back locked turn worktree, candidate ref, and keeps operator branch attached if hydration fails with EACCES', async () => {
        const { root, cleanup } = makeLaravelLikeRepo();
        const unreadable = join(root, 'vendor', 'secret.php');

        writeFileSync(unreadable, '<?php\n');
        chmodSync(unreadable, 0o000);

        const stateHome = mkdtempSync(join(tmpdir(), 'lad-rollback-state-'));
        const prevStateHome = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = stateHome;

        try {
            gitExec(root, ['checkout', '-b', 'feature/rollback-test']);
            const { drive } = await import('../src/run.ts');
            const store = new RunStore(root, '20261130-010003');
            const config = loadRepositoryConfig(root);
            const git = new Git(root);
            const punchList: PunchList = {
                schemaVersion: 1,
                id: 'rollback-test',
                kind: 'feature',
                after: 'hold',
                title: 'Rollback test',
                goal: 'Verify rollback on hydration EACCES.',
                authority: [],
                tasks: [{
                    id: 'build',
                    title: 'Build',
                    mode: 'FEATURE_IMPLEMENTATION',
                    goal: 'Build something',
                    allowed: 'code',
                    steps: ['Edit app/Example.php'],
                    outcomes: ['Edited'],
                }],
            };
            const listFile = join(store.directory, 'rollback-test.json');

            mkdirSync(store.directory, { recursive: true });
            writeFileSync(listFile, JSON.stringify(punchList));

            const state: RunState = {
                runId: store.runId,
                createdAt: new Date().toISOString(),
                repository: root,
                status: 'running',
                reason: null,
                punchLists: [{
                    id: 'rollback-test',
                    occurrence: 0,
                    file: listFile,
                    digest: createHash('sha256').update(JSON.stringify(punchList)).digest('hex'),
                    branch: 'feature/rollback-test',
                    base: 'develop',
                    after: 'hold',
                    status: 'running',
                    tasks: [{
                        id: 'build',
                        profile: 'anthropic-opus-5.5',
                        effort: 'high',
                        status: 'pending',
                        sessionId: null,
                        turns: 0,
                        rounds: 0,
                        startCommit: null,
                        endCommit: null,
                        failures: [],
                        questions: [],
                        runnerQuestion: false,
                        approvedPackages: [],
                        pendingApproval: [],
                        reverify: false,
                        result: null,
                        nextMessage: null,
                        steers: [],
                    }],
                }],
                revision: 1,
            };

            store.save(state);
            const lease = acquireRepositoryLease(root);

            assert.ok(lease !== null);

            try {
                await drive(state, { root, config, store, git, print: () => {}, interrupted: false, lease });
            } finally {
                lease.release();
            }

            // Locked worktree and candidate ref MUST be rolled back, and operator checkout MUST stay attached on feature/rollback-test!
            assert.equal(gitExec(root, ['symbolic-ref', '-q', '--short', 'HEAD']), 'feature/rollback-test');
            assert.equal(gitExec(root, ['for-each-ref', 'refs/lad/candidates']), '');
            assert.equal(git.worktrees().length, 1);
            assert.equal(store.load().status, 'failed');
        } finally {
            chmodSync(unreadable, 0o644);
            if (prevStateHome === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevStateHome;
            rmSync(stateHome, { recursive: true, force: true });
            cleanup();
        }
    });

    it('overlays Vite and Pest Browser scratch subdirs inside read-only node_modules/ and vendor/ without exposing package files or host state', async (t) => {
        if (!bwrapReadOnlyWorks()) {
            t.skip('bwrap read-only mount unavailable in this environment');

            return;
        }

        const gateScript = [
            'const fs = require("node:fs");',
            // Vite config bundling and cache writes inside node_modules/ must succeed.
            'fs.writeFileSync("node_modules/.vite-temp/vite.config.js.timestamp-1.mjs", "export default {};\\n");',
            'fs.writeFileSync("node_modules/.vite/deps.json", "{}");',
            'fs.writeFileSync("node_modules/.cache/tool.json", "{}");',
            // Pest result cache and auto-discovered package scratch subdirs inside vendor/ must succeed.
            'fs.writeFileSync("vendor/pestphp/pest/.temp/test-results", "{}");',
            'fs.writeFileSync("vendor/acme/future-tool/.cache/state.json", "{}");',
            // Pest Browser server handle write inside vendor/ must succeed and never see host stale state.
            'if (fs.existsSync("vendor/pestphp/pest-plugin-browser/.temp/playwright-server.json")) process.exit(31);',
            'fs.writeFileSync("vendor/pestphp/pest-plugin-browser/.temp/playwright-server.json", JSON.stringify({ host: "127.0.0.1", port: 9999 }));',
            // Installed package files inside node_modules/ and vendor/ must remain strictly MS_RDONLY.
            'try { fs.writeFileSync("node_modules/pkg.js", "MUTATED"); process.exit(32); } catch (e) { if (e.code !== "EROFS" && e.code !== "EACCES") process.exit(33); }',
            'try { fs.writeFileSync("vendor/pestphp/pest-plugin-browser/Plugin.php", "MUTATED"); process.exit(34); } catch (e) { if (e.code !== "EROFS" && e.code !== "EACCES") process.exit(35); }',
            'try { fs.writeFileSync("vendor/acme/future-tool/Tool.php", "MUTATED"); process.exit(36); } catch (e) { if (e.code !== "EROFS" && e.code !== "EACCES") process.exit(37); }',
        ].join(' ');
        const gateCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(gateScript)}`;

        const stateHome = mkdtempSync(join(tmpdir(), 'lad-dep-scratch-state-'));
        const prevStateHome = process.env['XDG_STATE_HOME'];

        process.env['XDG_STATE_HOME'] = stateHome;

        try {
            // Case 1: neither node_modules/.vite-temp nor vendor/pestphp/pest-plugin-browser/.temp exists on host yet.
            // Case 2: vendor/pestphp/pest-plugin-browser/.temp already exists on host with a stale playwright-server.json.
            for (const preExistingTemp of [false, true]) {
                const { root, baseOid, cleanup } = makeLaravelLikeRepo({
                    trailingSlashIgnore: preExistingTemp,
                    gateCommands: [gateCmd],
                });

                try {
                    const pestDir = join(root, 'vendor', 'pestphp', 'pest-plugin-browser');
                    const pestCoreDir = join(root, 'vendor', 'pestphp', 'pest');
                    const futureToolDir = join(root, 'vendor', 'acme', 'future-tool');

                    mkdirSync(pestDir, { recursive: true });
                    writeFileSync(join(pestDir, 'Plugin.php'), '<?php // pest browser\n');
                    mkdirSync(pestCoreDir, { recursive: true });
                    mkdirSync(join(futureToolDir, '.cache'), { recursive: true });
                    writeFileSync(join(futureToolDir, 'Tool.php'), '<?php // future tool\n');

                    if (preExistingTemp) {
                        mkdirSync(join(pestDir, '.temp'), { recursive: true });
                        writeFileSync(join(pestDir, '.temp', 'playwright-server.json'), '{"host":"stale","port":1}');
                    }

                    gitExec(root, ['checkout', '-b', 'feature/laravel-gate']);
                    writeFileSync(join(root, 'app', 'Example.php'), `<?php // updated ${preExistingTemp}\n`);
                    gitExec(root, ['add', 'app/Example.php']);
                    gitExec(root, ['commit', '-m', ':sparkles: Test Vite and Pest Browser scratch overlays']);
                    const topicOid = gitExec(root, ['rev-parse', 'HEAD']);
                    gitExec(root, ['checkout', 'develop']);

                    const store = new RunStore(root, preExistingTemp ? '20261201-010002' : '20261201-010001');
                    const config = loadRepositoryConfig(root);
                    const git = new Git(root);
                    const { punchList, run, state } = makePublishFixture(root, baseOid, topicOid, store);
                    const lease = acquireRepositoryLease(root);

                    assert.ok(lease !== null);

                    try {
                        const outcome = await publish(
                            lease,
                            { root, config, store, git, print: () => {}, interrupted: false, lease },
                            { state, run, occurrence: 0, punchList, by: 'runner', deleteTopic: false, skipRest: false, unresolvedCritical: [] },
                        );

                        assert.equal(outcome.outcome, 'published', outcome.message ?? `expected published (preExistingTemp=${preExistingTemp})`);
                    } finally {
                        lease.release();
                    }

                    // Host dependency trees must remain untouched.
                    assert.equal(existsSync(join(root, 'node_modules', '.vite-temp')), false);
                    if (preExistingTemp) {
                        assert.equal(readFileSync(join(pestDir, '.temp', 'playwright-server.json'), 'utf8'), '{"host":"stale","port":1}');
                    } else {
                        assert.equal(existsSync(join(pestDir, '.temp')), false);
                    }
                } finally {
                    cleanup();
                }
            }

            // Symlink-parent guard: prepareGateRuntimeMounts must never create placeholders through a symlinked parent dir.
            const { root, cleanup } = makeLaravelLikeRepo();
            const gateTmp = mkdtempSync(join(tmpdir(), 'lad-sym-parent-tmp-'));
            const outsideTarget = mkdtempSync(join(tmpdir(), 'lad-sym-parent-outside-'));

            try {
                rmSync(join(root, 'node_modules'), { recursive: true, force: true });
                symlinkSync(outsideTarget, join(root, 'node_modules'));

                const mounts = prepareGateRuntimeMounts(root, root, realpathSync(root), realpathSync(gateTmp));

                try {
                    assert.equal(existsSync(join(outsideTarget, '.vite-temp')), false);
                    assert.equal(mounts.rwBindPairs.some((pair) => pair.dst.includes('.vite-temp')), false);
                } finally {
                    mounts.cleanup();
                }
            } finally {
                rmSync(gateTmp, { recursive: true, force: true });
                rmSync(outsideTarget, { recursive: true, force: true });
                cleanup();
            }
        } finally {
            if (prevStateHome === undefined) delete process.env['XDG_STATE_HOME'];
            else process.env['XDG_STATE_HOME'] = prevStateHome;
            rmSync(stateHome, { recursive: true, force: true });
        }
    });
});
