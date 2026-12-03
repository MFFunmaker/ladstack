import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { bwrapReadOnlyWorks } from '../src/exec.ts';
import { sha256Hex } from '../src/kernel.ts';
import type { Observation } from '../src/kernel.ts';
import {
    computeMountedTreeDigest,
    computeVendorCacheKey,
    evaluateWarmQualification,
    executeRegisteredCheck,
    handleRunCheckRpc,
    parseTrustedJsonObservationReport,
    parseVerifierConfig,
    persistOwnershipToken,
    reapOrphanedOwnershipTokens,
    WarmModeController,
} from '../src/verifier.ts';
import type { SnapshotRunSample, VerifierExecutionContext, WarmMountKey } from '../src/verifier.ts';

function makeBaseContext(
    workDir: string,
    candidateRoot: string,
    rawVerifier: Record<string, unknown>,
    overrides: Partial<VerifierExecutionContext> = {},
): VerifierExecutionContext {
    const parsed = parseVerifierConfig(rawVerifier);

    if (!parsed.ok) {
        throw new Error(`invalid fixture verifier config: ${parsed.problems.join('; ')}`);
    }

    return {
        key: ['run-pl1', 0, 'observe', 1],
        obligationId: 'R-4',
        role: 'candidate',
        subjectKind: 'commit',
        subjectOid: 'a'.repeat(40),
        treeOid: computeMountedTreeDigest(candidateRoot),
        overlayDigest: null,
        oracleDigest: 'c'.repeat(64),
        fixtureDigest: 'd'.repeat(64),
        environmentId: 'e'.repeat(64),
        candidateRoot,
        artifactsDir: join(workDir, 'artifacts'),
        ownershipTokenDir: join(workDir, 'tokens'),
        config: parsed.config,
        permittedCheckIds: Object.keys(parsed.config.checks),
        allowSealed: false,
        ...overrides,
    };
}

describe('Wave 1 isolated verifier, trusted run_check RPC, and warm-mode gate (PL-1 R-4 / R-5)', () => {
    it('enforces closed registry parsing (incl. resource limits), denies sealed/extra-arg RPCs, validates trusted reports, and verifies PID identity on reaping [pl-1:R-4]', async () => {
        // Closed registry rejects unknown fields, bad check IDs, and malformed memory/cpu limits.
        const bad = parseVerifierConfig({
            environment: 'laravel-pg-1',
            maxConcurrentObservations: 1,
            extraTopLevel: true,
            checks: {
                '99-bad': {
                    adapter: 'laravel-pest',
                    executable: '/usr/bin/php',
                    args: ['observe.php'],
                    cases: ['a'],
                    resourceClass: 'postgres',
                    timeoutMs: 1000,
                },
            },
        });
        assert.equal(bad.ok, false);

        const badLimits = parseVerifierConfig({
            environment: 'laravel-pg-1',
            maxConcurrentObservations: 1,
            checks: {
                'bad-limits': {
                    adapter: 'docker-exec',
                    executable: 'php',
                    args: ['observe.php'],
                    cases: ['a'],
                    resourceClass: 'laravel',
                    timeoutMs: 1000,
                    image: 'php:8.5-cli',
                    memoryLimit: 'not-a-limit',
                    cpus: '-2',
                },
            },
        });
        assert.equal(badLimits.ok, false);
        assert.ok(badLimits.problems.some((p) => p.includes('memoryLimit')));
        assert.ok(badLimits.problems.some((p) => p.includes('cpus')));

        const workDir = mkdtempSync(join(tmpdir(), 'lad-pl1-rpc-'));

        try {
            const ctx = makeBaseContext(workDir, workDir, {
                environment: 'node-test-1',
                maxConcurrentObservations: 1,
                checks: {
                    'public-check': {
                        adapter: 'node-test',
                        executable: process.execPath,
                        args: ['sample.test.mjs'],
                        cases: ['case-1'],
                        resourceClass: 'cpu',
                        timeoutMs: 10_000,
                        sealed: false,
                    },
                    'sealed-holdout': {
                        adapter: 'node-test',
                        executable: process.execPath,
                        args: ['sealed.test.mjs'],
                        cases: ['sealed-1'],
                        resourceClass: 'cpu',
                        timeoutMs: 10_000,
                        sealed: true,
                    },
                },
            });

            let spyCalls = 0;
            const spyExecutor = async () => {
                spyCalls += 1;
                throw new Error('executor must NOT be called for denied RPCs');
            };

            // Extra model argument rejected before launch.
            const extraArg = await handleRunCheckRpc(
                { jsonrpc: '2.0', id: 1, method: 'run_check', params: { check_id: 'public-check', role: 'baseline' } },
                ctx,
                spyExecutor,
            );
            assert.ok('error' in extraArg);
            assert.equal(extraArg.error.code, -32602);
            assert.equal(spyCalls, 0);

            // Sealed check denied on public request before launch.
            const sealedDenied = await handleRunCheckRpc(
                { jsonrpc: '2.0', id: 2, method: 'run_check', params: { check_id: 'sealed-holdout' } },
                ctx,
                spyExecutor,
            );
            assert.ok('error' in sealedDenied);
            assert.equal(sealedDenied.error.code, -32003);
            assert.match(sealedDenied.error.message, /sealed/i);
            assert.equal(spyCalls, 0);

            // Unpermitted check denied before launch.
            const unpermitted = await handleRunCheckRpc(
                { jsonrpc: '2.0', id: 3, method: 'run_check', params: { check_id: 'public-check' } },
                { ...ctx, permittedCheckIds: [] },
                spyExecutor,
            );
            assert.ok('error' in unpermitted);
            assert.equal(unpermitted.error.code, -32003);
            assert.equal(spyCalls, 0);

            // Refuses bare host execution when bubblewrap isolation is unavailable!
            const unisolated = await executeRegisteredCheck(ctx.config.checks['public-check']!, {
                ...ctx,
                checkIsolationAvailable: () => false,
            });
            assert.equal(unisolated.observation.outcome, 'unavailable');
            assert.match(unisolated.diagnostics, /refusing unisolated host execution/i);

            // Trusted JSON report parser rejects 0-execution passing assertion and missing effect hash.
            const badReport = join(workDir, 'bad-report.json');
            writeFileSync(badReport, JSON.stringify({
                nonce: 'n1',
                persistedEffectHash: 'a'.repeat(64),
                cases: [{
                    caseId: 'c1',
                    assertionId: 'a1',
                    executions: 0,
                    status: 'pass',
                    expectedDigest: 'b'.repeat(64),
                    actualRef: null,
                    failureSignature: null,
                }],
            }));
            const badParsed = parseTrustedJsonObservationReport(badReport, 'n1');
            assert.equal(badParsed.ok, false);
            assert.match(badParsed.reason, /executions >= 1/i);

            // Reaper refuses to signal a live PID with mismatched or missing start ticks (retaining the token if unknown).
            const reapDir = join(workDir, 'reap-tokens');
            persistOwnershipToken(reapDir, {
                token: 'tok-reused-pid',
                observationId: 'obs-old',
                checkId: 'public-check',
                createdAt: new Date().toISOString(),
                pid: process.pid,
                processStartTicks: '0', // deliberately mismatched start ticks!
            });
            const reapRes = reapOrphanedOwnershipTokens(reapDir, { stopDocker: false });
            assert.equal(reapRes.processesSignaled, 0, 'reaper must NEVER signal a PID whose start ticks do not match');

            // Vendor cache key reacts to every dependency/image/classmap input.
            const baseKey = computeVendorCacheKey({
                composerJsonBytes: '{"require":{}}',
                composerLockBytes: '{"packages":[]}',
                localPathDeps: { 'packages/a': 'v1' },
                phpImageDigest: 'sha256:php85',
                phpExtensions: ['pdo_pgsql', 'redis'],
                composerBuild: '2.8.0',
                approvedPlugins: ['pestphp/pest-plugin'],
                installFlags: ['--no-interaction', '--prefer-dist'],
                classmapInputs: { 'app/Models/User.php': 'class User {}' },
            });
            const changedClassmapKey = computeVendorCacheKey({
                composerJsonBytes: '{"require":{}}',
                composerLockBytes: '{"packages":[]}',
                localPathDeps: { 'packages/a': 'v1' },
                phpImageDigest: 'sha256:php85',
                phpExtensions: ['pdo_pgsql', 'redis'],
                composerBuild: '2.8.0',
                approvedPlugins: ['pestphp/pest-plugin'],
                installFlags: ['--no-interaction', '--prefer-dist'],
                classmapInputs: { 'app/Models/User.php': 'class User { public int $id; }' },
            });
            assert.notEqual(baseKey, changedClassmapKey, 'classmap change must invalidate vendor cache key');
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('runs isolated node:test checks and isolated PHP/Laravel per-observation service resets with zero leakage and token-scoped cleanup [pl-1:R-4]', async () => {
        if (!bwrapReadOnlyWorks()) {
            return; // Sandbox without bwrap; unisolated refusal is tested deterministically above.
        }

        const workDir = mkdtempSync(join(tmpdir(), 'lad-pl1-observe-'));

        try {
            // 1. Live isolated node:test adapter against fixtures/verifier/node-sample.
            const nodeFixtureDir = resolve(process.cwd(), 'fixtures/verifier/node-sample');
            const nodeCtx = makeBaseContext(workDir, nodeFixtureDir, {
                environment: 'node-24-isolated',
                maxConcurrentObservations: 1,
                checks: {
                    'node-sample': {
                        adapter: 'node-test',
                        executable: process.execPath,
                        args: ['sample.test.mjs'],
                        cases: ['passes deterministic arithmetic assertion', 'detects adverse assertion failure when LAD_FAIL_CASE=1'],
                        resourceClass: 'cpu',
                        timeoutMs: 15_000,
                    },
                },
            });

            // Plant an unrelated sibling observation token to prove completion does NOT sweep the shared token dir!
            persistOwnershipToken(nodeCtx.ownershipTokenDir, {
                token: 'tok-sibling-live',
                observationId: 'obs-sibling',
                checkId: 'other',
                createdAt: new Date().toISOString(),
            });

            const passRes = await handleRunCheckRpc(
                { jsonrpc: '2.0', id: 'n1', method: 'run_check', params: { check_id: 'node-sample' } },
                nodeCtx,
            );
            assert.ok('result' in passRes, `expected pass result, got ${JSON.stringify(passRes)}`);
            assert.equal(passRes.result.outcome, 'pass');
            assert.equal(passRes.observation.executed.length, 2);
            assert.equal(passRes.observation.treeOid, computeMountedTreeDigest(nodeFixtureDir));
            assert.equal(existsSync(join(nodeCtx.ownershipTokenDir, 'tok-sibling-live.json')), true, 'ordinary completion must NEVER sweep another observation token');

            const artifactFile = join(nodeCtx.artifactsDir, `${passRes.observation.observationId}.json`);
            assert.equal(existsSync(artifactFile), true);
            assert.equal(sha256Hex(readFileSync(artifactFile)), passRes.observation.artifactRef);

            // Forced adverse failure produces outcome='assertionFailure' + non-null failureSignature.
            const failRes = await handleRunCheckRpc(
                { jsonrpc: '2.0', id: 'n2', method: 'run_check', params: { check_id: 'node-sample' } },
                { ...nodeCtx, role: 'adverse', controllerEnv: { LAD_FAIL_CASE: '1' } },
            );
            assert.ok('result' in failRes);
            assert.equal(failRes.result.outcome, 'assertionFailure');
            assert.ok(failRes.observation.executed.some((e) => e.status === 'assertionFailure' && e.failureSignature !== null));

            // 2. Live isolated PHP/Laravel harness with read-only vendor cache mount: two consecutive observations
            //    MUST NOT leak DB/cache/queue/mail!
            const phpFixtureDir = resolve(process.cwd(), 'fixtures/verifier/laravel-harness');
            const vendorCacheDir = join(workDir, 'vendor-cache');
            mkdirSync(vendorCacheDir, { recursive: true });
            writeFileSync(join(vendorCacheDir, 'autoload.php'), '<?php // cached vendor\n');
            const phpBin = spawnSync('which', ['php'], { encoding: 'utf8' }).stdout.trim() || '/usr/bin/php';
            const phpCtx = makeBaseContext(workDir, phpFixtureDir, {
                environment: 'laravel-pg-1',
                maxConcurrentObservations: 1,
                checks: {
                    'hours-equal': {
                        adapter: 'laravel-pest',
                        executable: phpBin,
                        args: ['observe.php', 'hours-equal', '{report}'],
                        cases: ['laravel:hours-equal:isolation'],
                        report: 'selected.json',
                        resourceClass: 'laravel',
                        timeoutMs: 10_000,
                    },
                    'timeout-worker': {
                        adapter: 'laravel-pest',
                        executable: phpBin,
                        args: ['observe.php', 'timeout-worker', '{report}'],
                        cases: ['laravel:timeout-worker:isolation'],
                        report: 'selected.json',
                        resourceClass: 'postgres',
                        timeoutMs: 250,
                    },
                },
            }, {
                ownershipTokenDir: join(workDir, 'php-tokens'),
            });

            const obs1 = await handleRunCheckRpc(
                { jsonrpc: '2.0', id: 'p1', method: 'run_check', params: { check_id: 'hours-equal' } },
                phpCtx,
            );
            assert.ok('result' in obs1);
            assert.equal(obs1.result.outcome, 'pass', `observation 1 must pass (diagnostics=${obs1.result.diagnostics})`);

            const obs2 = await handleRunCheckRpc(
                { jsonrpc: '2.0', id: 'p2', method: 'run_check', params: { check_id: 'hours-equal' } },
                phpCtx,
            );
            assert.ok('result' in obs2);
            assert.equal(obs2.result.outcome, 'pass', 'second observation must NOT inherit DB row, queued job, cached value, or mail');
            assert.notEqual(obs1.observation.nonce, obs2.observation.nonce, 'every observation must get a distinct nonce');

            // 3. Timed-out database/PHP worker enforces server-side timeout and confirms process-group cleanup!
            const timedOut = await handleRunCheckRpc(
                { jsonrpc: '2.0', id: 'p3', method: 'run_check', params: { check_id: 'timeout-worker' } },
                phpCtx,
            );
            assert.ok('result' in timedOut);
            assert.equal(timedOut.result.outcome, 'timeout');
            assert.equal(reapOrphanedOwnershipTokens(phpCtx.ownershipTokenDir, { stopDocker: false }).reapedTokens.length, 0);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('enforces ten distinct valid snapshots, full assertion parity, >=50% latency cut, and persistent fault quarantine for warm mode [pl-1:R-5]', () => {
        const mountKey: WarmMountKey = {
            subjectOid: '1'.repeat(40),
            treeOid: '2'.repeat(40),
            vendorCacheKey: '3'.repeat(64),
            imageDigest: '4'.repeat(64),
            registryDigest: '5'.repeat(64),
            environmentId: '6'.repeat(64),
        };
        const mkSample = (
            id: string,
            durationMs: number,
            overrides: Partial<SnapshotRunSample> = {},
            obsOverrides: Partial<Observation> = {},
        ): SnapshotRunSample => {
            const obs: Observation = {
                key: ['run-w', 0, 'qualify-warm', 1],
                observationId: `obs-${id}`,
                nonce: `nonce-${id}`,
                obligationId: 'R-5',
                checkId: 'hours-equal',
                role: 'candidate',
                subjectKind: 'commit',
                subjectOid: mountKey.subjectOid,
                treeOid: mountKey.treeOid,
                overlayDigest: null,
                oracleDigest: 'a'.repeat(64),
                fixtureDigest: 'b'.repeat(64),
                registryDigest: mountKey.registryDigest,
                environmentId: mountKey.environmentId,
                selectedCases: ['laravel:hours-equal:isolation'],
                executed: [{
                    caseId: 'laravel:hours-equal:isolation',
                    assertionId: 'clean-service-state',
                    executions: 1,
                    status: 'pass',
                    expectedDigest: 'c'.repeat(64),
                    actualRef: null,
                    failureSignature: null,
                }],
                outcome: 'pass',
                artifactRef: 'd'.repeat(64),
                ...obsOverrides,
            };

            return {
                snapshotId: id,
                observation: obs,
                persistedEffectHash: 'e'.repeat(64),
                durationMs,
                ...overrides,
            };
        };

        const tenGoodPairs = Array.from({ length: 10 }, (_, idx) => ({
            cold: mkSample(`s${idx}`, 100 + idx),
            warm: mkSample(`s${idx}`, 30 + (idx % 3)),
        }));

        // 1. Fewer than 10 snapshots -> stays disabled.
        assert.equal(evaluateWarmQualification(mountKey, tenGoodPairs.slice(0, 9)).qualified, false);

        // 2. Ten copies of ONE snapshot -> rejected (requires 10 DISTINCT snapshots!).
        assert.equal(evaluateWarmQualification(mountKey, Array.from({ length: 10 }, () => tenGoodPairs[0]!)).qualified, false);

        // 3. Mismatched cold vs warm snapshot IDs -> rejected.
        assert.equal(
            evaluateWarmQualification(mountKey, tenGoodPairs.map((p, i) => (i === 0 ? { cold: p.cold, warm: mkSample('wrong-id', 20) } : p))).qualified,
            false,
        );

        // 4. Cold-side leak -> rejected.
        assert.equal(
            evaluateWarmQualification(mountKey, tenGoodPairs.map((p, i) => (i === 2 ? { cold: mkSample(`s${i}`, 100, { leakedState: true }), warm: p.warm } : p))).qualified,
            false,
        );

        // 5. Changed assertion expectedDigest -> rejected.
        assert.equal(
            evaluateWarmQualification(mountKey, tenGoodPairs.map((p, i) => (i === 3
                ? {
                    cold: p.cold,
                    warm: mkSample(`s${i}`, 20, {}, {
                        executed: [{
                            ...p.warm.observation.executed[0]!,
                            expectedDigest: '9'.repeat(64),
                        }],
                    }),
                }
                : p))).qualified,
            false,
        );

        // 6. Zero executions or paired timeouts -> rejected.
        assert.equal(
            evaluateWarmQualification(mountKey, tenGoodPairs.map((p, i) => (i === 4
                ? {
                    cold: mkSample(`s${i}`, 100, {}, { executed: [] }),
                    warm: mkSample(`s${i}`, 20, {}, { executed: [] }),
                }
                : p))).qualified,
            false,
        );
        assert.equal(
            evaluateWarmQualification(mountKey, tenGoodPairs.map((p, i) => (i === 5
                ? {
                    cold: mkSample(`s${i}`, 100, {}, { outcome: 'timeout' }),
                    warm: mkSample(`s${i}`, 20, {}, { outcome: 'timeout' }),
                }
                : p))).qualified,
            false,
        );

        // 7. Negative or NaN warm timing -> rejected.
        assert.equal(
            evaluateWarmQualification(mountKey, tenGoodPairs.map((p, i) => (i === 6 ? { cold: p.cold, warm: mkSample(`s${i}`, -5) } : p))).qualified,
            false,
        );
        assert.equal(
            evaluateWarmQualification(mountKey, tenGoodPairs.map((p, i) => (i === 6 ? { cold: p.cold, warm: mkSample(`s${i}`, Number.NaN) } : p))).qualified,
            false,
        );

        // 8. Insufficient latency improvement (50.1ms warm vs 100ms cold) -> rejected; 50.0ms passes.
        assert.equal(
            evaluateWarmQualification(mountKey, tenGoodPairs.map((p, i) => ({ cold: mkSample(`s${i}`, 100), warm: mkSample(`s${i}`, 50.1) }))).qualified,
            false,
        );
        assert.equal(
            evaluateWarmQualification(mountKey, tenGoodPairs.map((p, i) => ({ cold: mkSample(`s${i}`, 100), warm: mkSample(`s${i}`, 50.0) }))).qualified,
            true,
        );

        // 9. Controller: fault quarantine CANNOT be cleared by qualify() — ONLY confirmQuiescence() clears it!
        const controller = new WarmModeController();
        assert.equal(controller.qualify(mountKey, tenGoodPairs).qualified, true);
        assert.equal(controller.canUseWarmFor(mountKey), true);

        // Changed subjectOid immediately invalidates warm mode.
        assert.equal(controller.canUseWarmFor({ ...mountKey, subjectOid: '9'.repeat(40) }), false);
        assert.equal(controller.isWarmEnabled, false);

        // Re-qualify, then trip on fault: qualify() MUST stay rejected while quarantined!
        assert.equal(controller.qualify(mountKey, tenGoodPairs).qualified, true);
        controller.tripOnFault('timed-out postgres worker');
        assert.equal(controller.isWarmEnabled, false);
        assert.equal(controller.isQuarantined, true);

        const blockedRequal = controller.qualify(mountKey, tenGoodPairs);
        assert.equal(blockedRequal.qualified, false, 'qualify() must NOT clear fault quarantine');
        assert.equal(controller.isQuarantined, true);
        assert.equal(controller.isWarmEnabled, false);

        controller.confirmQuiescence();
        assert.equal(controller.isQuarantined, false);
        assert.equal(controller.isWarmEnabled, false, 'must still re-qualify after confirming quiescence');
        assert.equal(controller.qualify(mountKey, tenGoodPairs).qualified, true);
    });

    it('rejects unrecorded Docker exit-0 and qualifies 10 real cold docker run vs warm docker exec pairs with SQLite assertion reports [pl-1:R-4,R-5]', async () => {
        const probe = spawnSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], { encoding: 'utf8', timeout: 5000 });

        if (probe.status !== 0) {
            return; // Sandbox or host without Docker daemon; deterministic tests above still enforce full contract.
        }

        const images = probe.stdout
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== '' && !line.includes('<none>'));
        const phpImage = images.find((img) => /^php:8\.\d+-cli$/.test(img));

        if (phpImage === undefined) return;

        const workDir = mkdtempSync(join(tmpdir(), 'lad-pl1-docker-qual-'));
        const phpFixtureDir = resolve(process.cwd(), 'fixtures/verifier/laravel-harness');
        const warmObsDir = join(workDir, 'warm-obs');
        const warmContainerName = `lad-warm-qual-${Date.now()}`;

        mkdirSync(warmObsDir, { recursive: true });

        try {
            const ctx = makeBaseContext(workDir, phpFixtureDir, {
                environment: 'docker-php-sqlite',
                maxConcurrentObservations: 1,
                checks: {
                    'no-report-echo': {
                        adapter: 'docker-exec',
                        executable: 'sh',
                        args: ['-c', 'echo ok'],
                        cases: ['fake-case'],
                        report: 'selected.json',
                        resourceClass: 'cpu',
                        timeoutMs: 10_000,
                        image: phpImage,
                        memoryLimit: '128m',
                        cpus: '1.0',
                        pidsLimit: 64,
                    },
                    'laravel-sqlite': {
                        adapter: 'docker-exec',
                        executable: 'php',
                        args: ['observe.php', 'laravel-sqlite', '{report}'],
                        cases: ['laravel:laravel-sqlite:isolation'],
                        report: 'selected.json',
                        resourceClass: 'laravel',
                        timeoutMs: 15_000,
                        image: phpImage,
                        memoryLimit: '256m',
                        cpus: '1.0',
                        pidsLimit: 64,
                    },
                },
            });

            // 1. Docker exit 0 WITHOUT a trusted assertion report MUST NOT pass (no invented evidence!).
            const noReport = await executeRegisteredCheck(ctx.config.checks['no-report-echo']!, ctx);
            assert.equal(noReport.observation.outcome, 'error', 'Docker exit 0 without trusted report must never pass');
            assert.equal(noReport.observation.executed.length, 0);

            // 2. Start ONE warm container with the exact same read-only /work mount and isolated per-obs /obs dir.
            const started = spawnSync(
                'docker',
                [
                    'run', '-d', '--rm',
                    '--name', warmContainerName,
                    '--read-only',
                    '--network', 'none',
                    '--label', `lad.owner=warm-${Date.now()}`,
                    '--memory', '256m',
                    '--cpus', '1.0',
                    '--pids-limit', '64',
                    '-v', `${phpFixtureDir}:/work:ro`,
                    '-v', `${warmObsDir}:/obs:rw`,
                    '-w', '/work',
                    phpImage,
                    'sh', '-c', 'sleep 60',
                ],
                { encoding: 'utf8', timeout: 10_000 },
            );

            assert.equal(started.status, 0, `failed to start warm php container: ${started.stderr}`);

            const mountKey: WarmMountKey = {
                subjectOid: ctx.subjectOid,
                treeOid: computeMountedTreeDigest(phpFixtureDir),
                vendorCacheKey: sha256Hex('vendor-v1'),
                imageDigest: sha256Hex(phpImage),
                registryDigest: ctx.config.registryDigest,
                environmentId: ctx.environmentId,
            };

            const controller = new WarmModeController({ stateDir: join(warmObsDir, '..', 'warm-state') });
            const pairs: { cold: SnapshotRunSample; warm: SnapshotRunSample }[] = [];

            for (let i = 0; i < 10; i += 1) {
                const snapId = `snap-${i}`;
                const coldOut = await executeRegisteredCheck(ctx.config.checks['laravel-sqlite']!, ctx);
                const warmOut = await executeRegisteredCheck(ctx.config.checks['laravel-sqlite']!, {
                    ...ctx,
                    warmModeController: controller,
                    warmMountKey: mountKey,
                    allowUnqualifiedWarmTrial: true,
                    warmContainer: {
                        containerName: warmContainerName,
                        hostObsMountDir: warmObsDir,
                        containerObsMountDir: '/obs',
                    },
                });

                assert.equal(coldOut.observation.outcome, 'pass', `cold ${snapId} failed: ${coldOut.diagnostics}`);
                assert.equal(warmOut.observation.outcome, 'pass', `warm ${snapId} failed: ${warmOut.diagnostics}`);
                assert.equal(coldOut.observation.executed.length, 1);
                assert.equal(warmOut.observation.executed.length, 1);

                pairs.push({
                    cold: {
                        snapshotId: snapId,
                        observation: coldOut.observation,
                        persistedEffectHash: coldOut.persistedEffectHash,
                        durationMs: coldOut.durationMs,
                        leakedState: coldOut.leakedState,
                    },
                    warm: {
                        snapshotId: snapId,
                        observation: warmOut.observation,
                        persistedEffectHash: warmOut.persistedEffectHash,
                        durationMs: warmOut.durationMs,
                        leakedState: warmOut.leakedState,
                    },
                });
            }

            const report = controller.qualify(mountKey, pairs);

            assert.equal(report.parityMatches, 10, `all 10 real Docker SQLite pairs must match parity (${report.reason})`);
            assert.equal(report.leaksDetected, 0);
            assert.equal(report.qualified, true, `10 real cold docker run vs warm docker exec pairs must qualify (${report.reason})`);
            assert.equal(controller.canUseWarmFor(mountKey), true);
        } finally {
            spawnSync('docker', ['rm', '-f', warmContainerName], { timeout: 5000 });
            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
