import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { extendFromFile, runCommand } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver } from '../src/drivers/driver.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import type { GroupReply } from '../src/kernel.ts';
import { requireRepositoryLease } from '../src/ownership.ts';
import { pendingRefFor, publish, receiptRefFor, reconcile } from '../src/publisher.ts';
import type { PublicationHooks } from '../src/publisher.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { drive, mergeHeldBranch, mergeHeldBranchDetailed } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState, TaskRun } from '../src/state.ts';
import { submitGroupDisposition, watchServer } from '../src/watch.ts';

function git(root: string, ...args: string[]): string {
    const env = { ...process.env };

    for (const key of Object.keys(env)) {
        if (key.startsWith('GIT_')) delete env[key];
    }

    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);

    return result.stdout.trim();
}

function createRepo(gate: string[] = ['node -e "process.exit(0)"'], options: { objectFormat?: 'sha1' | 'sha256' } = {}): string {
    const root = mkdtempSync(join(tmpdir(), 'lad-pub-'));
    const initArgs = ['init', '--quiet', '--initial-branch=main', ...(options.objectFormat === undefined ? [] : [`--object-format=${options.objectFormat}`])];

    git(root, ...initArgs);
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate, defaultProfile: 'anthropic-opus-5.5' }));
    writeFileSync(join(root, 'authority.md'), 'Original authority rules.\n');
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Start repo');
    git(root, 'switch', '--quiet', '--create', 'develop');

    return root;
}

function makeTask(id: string, profile = 'anthropic-opus-5.5'): TaskRun {
    return {
        id, profile, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
    };
}

function doneResult(): TaskResult {
    return {
        status: 'done', summary: 'Done.', questions: [], guidanceUsed: [],
        steps: Array.from({ length: playbookStepCount('FEATURE_IMPLEMENTATION') }, (_, i) => ({ step: i + 1, status: 'done', evidence: 'OK.' })),
        findings: [], dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [], noChange: null, notes: [],
        noteReview: [], findingReview: [], coverage: [], brief: [], story: [], requirementReview: [], walk: [], handoff: null,
    };
}

function simpleList(id: string, kind: PunchList['kind'] = 'chore', after: PunchList['after'] = 'hold', extraTasks: PunchList['tasks'] = []): PunchList {
    return {
        schemaVersion: 1, id, kind, after, title: `Work ${id}`, goal: `${id} passes.`,
        authority: [{ path: 'authority.md', governs: 'rules' }],
        tasks: [
            { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', goal: `${id} built.`, allowed: 'code', steps: ['Build.'], outcomes: ['Built.'], checks: ['true'] },
            ...extraTasks,
        ],
    } as PunchList;
}

function setupManualHeld(
    root: string,
    id: string,
    options: { base?: string; branch?: string; kind?: PunchList['kind']; after?: PunchList['after']; file?: string; content?: string; extraTasks?: PunchList['tasks'] } = {},
): { state: RunState; context: RunContext; punchList: PunchList; B: string; H: string } {
    const base = options.base ?? 'develop';
    const branch = options.branch ?? `chore/${id}`;
    const list = simpleList(id, options.kind ?? 'chore', options.after ?? 'hold', options.extraTasks);
    const file = join(mkdtempSync(join(tmpdir(), 'lad-pub-list-')), `${id}.json`);
    const text = JSON.stringify(list);

    writeFileSync(file, text);

    const B = git(root, 'rev-parse', base);

    git(root, 'switch', '--quiet', '--create', branch, base);
    writeFileSync(join(root, options.file ?? `${id}.txt`), options.content ?? 'topic\n');
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', `:sparkles: Add ${id}`);

    const H = git(root, 'rev-parse', branch);
    const run: PunchListRun = {
        file, digest: createHash('sha256').update(text).digest('hex'), id, occurrence: 0, branch, base, after: list.after ?? 'hold', status: 'held',
        tasks: [
            { ...makeTask('build'), status: 'done', sessionId: 's1', turns: 1, startCommit: B, endCommit: H, result: doneResult() },
            ...(options.extraTasks ?? []).map((task) => makeTask(task.id, task.profile ?? 'openai-gpt-6.2-astra')),
        ],
    };
    const store = RunStore.reserve(root);
    const state: RunState = { runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: 'held', revision: 1, punchLists: [run] };

    store.save(state);

    const context: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false };

    return { state, context, punchList: list, B, H };
}

async function httpPost(
    serverHandle: ReturnType<typeof watchServer>['handle'],
    token: string,
    path: string,
    body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
    const server = createServer(serverHandle);

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-lad-token': token },
            body: JSON.stringify(body),
        });
        const parsed = await response.json() as Record<string, unknown>;

        return { status: response.status, body: parsed };
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

describe('pretested two-parent publisher and receipt-first recovery', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-pub-state-'));
    });

    it('publishes only the tested two-parent object with branch observation, immutable tracked inputs, isolated node_modules, and HTTP/CLI coverage', async () => {
        const combinedFailGate = ['node -e "const fs=require(\'node:fs\'); if (fs.existsSync(\'base.txt\') && fs.existsSync(\'topic.txt\')) process.exit(1);"'];
        const root = createRepo(combinedFailGate);
        const { state, context } = setupManualHeld(root, 'combo', { file: 'topic.txt' });

        git(root, 'switch', '--quiet', 'develop');
        writeFileSync(join(root, 'base.txt'), 'base\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':sparkles: Add base file');

        const B = git(root, 'rev-parse', 'develop');

        git(root, 'switch', '--quiet', 'chore/combo');

        // Operator API path fails and leaves develop untouched at B.
        const err = await mergeHeldBranch(state, context, false);

        assert.match(err ?? '', /done gate fails on candidate/);
        assert.equal(git(root, 'rev-parse', 'develop'), B);
        assert.equal(state.status, 'blocked');

        // CLI path (`lad resume --merge`) fails and leaves develop untouched at B.
        state.status = 'held';
        state.punchLists[0]!.status = 'held';
        context.store.save(state);
        assert.equal(await runCommand('resume', ['--merge', '--repo', root]), 1);
        assert.equal(git(root, 'rev-parse', 'develop'), B);

        // HTTP watch `/api/continue` with a real pendingCritical Accept disposition after base advances to trigger
        // the combined-tree gate MUST execute the combined-tree gate, fail at the gate, and leave develop at critB (Row 1).
        const critRoot = createRepo(combinedFailGate);
        const critSetup = setupManualHeld(critRoot, 'http-fail', { file: 'topic.txt' });
        const httpCrit: ReviewFinding = {
            id: 'RC-HTTP-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
            title: 'Rare HTTP gate finding', affects: 'checkout', trigger: 'race', location: 'topic.txt:1', fixed: false,
        };

        critSetup.state.punchLists[0]!.tasks[0]!.result = { ...doneResult(), findings: [httpCrit] };
        critSetup.context.store.save(critSetup.state);

        // First hold succeeds on (B0, H) and creates a real pendingCritical group.
        const initialCritHold = await mergeHeldBranchDetailed(critSetup.state, critSetup.context, false);

        assert.equal(initialCritHold.outcome, 'held-decision');
        const httpPending = critSetup.state.punchLists[0]!.pendingCritical!;

        // Now advance develop with base.txt so the combined tree (critB, H) fails combinedFailGate!
        git(critRoot, 'switch', '--quiet', 'develop');
        writeFileSync(join(critRoot, 'base.txt'), 'base\n');
        git(critRoot, 'add', '--all');
        git(critRoot, 'commit', '--quiet', '-m', ':sparkles: Advance develop');
        const critB = git(critRoot, 'rev-parse', 'develop');

        git(critRoot, 'switch', '--quiet', 'chore/http-fail');
        const watch = watchServer(critRoot);
        const watchResp = await httpPost(watch.handle, watch.token, '/api/continue', {
            dispositions: {
                requestId: 'http-fail-1',
                run: critSetup.state.runId,
                occurrence: 0,
                revision: httpPending.revision,
                group: httpPending.group,
                decisions: [{ subject: httpPending.subjects[0]!.subject, choice: 'Accept', reason: 'Accepting for gate test' }],
            },
        });

        assert.notEqual(watchResp.status, 200);
        assert.match(String(JSON.stringify(watchResp.body)), /done gate fails on candidate/i, 'HTTP /api/continue must reach and fail at the combined-tree gate (Row 1)');
        assert.ok(
            critSetup.context.store.events().some((e) => e['type'] === 'gate.ended' && e['exitCode'] === 1),
            'HTTP /api/continue must have executed the combined-tree gate and observed exitCode 1',
        );
        assert.equal(git(critRoot, 'rev-parse', 'develop'), critB);

        // Automatic path leaves develop untouched at B.
        const autoRoot = createRepo(combinedFailGate);
        const list = simpleList('auto-combo', 'chore', 'merge');
        const listFile = join(mkdtempSync(join(tmpdir(), 'lad-auto-list-')), 'auto-combo.json');

        writeFileSync(listFile, JSON.stringify(list));
        const run: PunchListRun = {
            file: listFile, digest: createHash('sha256').update(JSON.stringify(list)).digest('hex'), id: 'auto-combo', occurrence: 0,
            branch: 'chore/auto-combo', base: 'develop', after: 'merge', status: 'pending', tasks: [makeTask('build')],
        };
        const autoStore = RunStore.reserve(autoRoot);
        const autoState: RunState = { runId: autoStore.runId, repository: autoRoot, createdAt: new Date().toISOString(), status: 'running', reason: null, revision: 1, punchLists: [run] };
        const claude: Driver = {
            async turn(req) {
                writeFileSync(join(req.cwd, 'topic.txt'), 'topic\n');
                git(req.cwd, 'add', '--all');
                git(req.cwd, 'commit', '--quiet', '-m', ':sparkles: Add topic');
                git(autoRoot, 'switch', '--quiet', 'develop');
                writeFileSync(join(autoRoot, 'base.txt'), 'base\n');
                git(autoRoot, 'add', '--all');
                git(autoRoot, 'commit', '--quiet', '-m', ':sparkles: Advance develop');

                return { sessionId: 's1', output: doneResult(), error: null };
            },
        };
        const autoCtx: RunContext = { root: autoRoot, config: loadRepositoryConfig(autoRoot), store: autoStore, git: new Git(autoRoot), print: () => undefined, interrupted: false, drivers: { claude } };

        await drive(autoState, autoCtx);
        assert.equal(autoState.status, 'blocked');
        assert.equal(git(autoRoot, 'rev-list', '--count', '--merges', 'develop'), '0');

        // Gate attempting to chmod/mutate/unlink/rename a tracked file or create a file in candidate dir MUST fail
        // at the Linux kernel VFS read-only mount layer (`EROFS`), leaving develop untouched at B (AU-3).
        const mutGate = [
            'node -e "const fs=require(\'node:fs\'); fs.chmodSync(\'mut.txt\', 0o644); fs.writeFileSync(\'mut.txt\', \'tampered\\n\');"',
            'node -e "const fs=require(\'node:fs\'); if (fs.readFileSync(\'mut.txt\', \'utf8\') !== \'tampered\\n\') process.exit(1);"',
        ];
        const mutRoot = createRepo(mutGate);
        const mutSetup = setupManualHeld(mutRoot, 'mut', { file: 'mut.txt' });
        const mutErr = await mergeHeldBranch(mutSetup.state, mutSetup.context, false);

        assert.match(mutErr ?? '', /EROFS|read-only file system|mutated tracked candidate inputs/i);
        assert.equal(git(mutRoot, 'rev-parse', 'develop'), mutSetup.B);

        // Even parent-directory unlink/replace attack (`mv`/`rm`) must fail with kernel EROFS (AU-3).
        const replaceGate = [
            'node -e "const fs=require(\'node:fs\'); fs.unlinkSync(\'mut.txt\'); fs.writeFileSync(\'mut.txt\', \'replaced\\n\');"',
        ];
        const replaceRoot = createRepo(replaceGate);
        const replaceSetup = setupManualHeld(replaceRoot, 'rep', { file: 'mut.txt' });
        const replaceErr = await mergeHeldBranch(replaceSetup.state, replaceSetup.context, false);

        assert.match(replaceErr ?? '', /EROFS|read-only file system/i);
        assert.equal(git(replaceRoot, 'rev-parse', 'develop'), replaceSetup.B);

        // Positive control WITH equal trees + branch-name check + kernel read-only candidate dir + writable private TMPDIR (AU-3).
        const branchAndDepsGate = [
            'node -e "const {execSync}=require(\'node:child_process\'); const fs=require(\'node:fs\'); const path=require(\'node:path\'); if (execSync(\'git branch --show-current\', {encoding:\'utf8\'}).trim() !== \'develop\') process.exit(2); let ro=false; try { fs.writeFileSync(\'node_modules/sentinel.txt\', \'gate-only\\n\'); } catch (e) { ro = e && e.code === \'EROFS\'; } if (!ro) process.exit(4); fs.writeFileSync(path.join(process.env.TMPDIR, \'gate-output.txt\'), \'private-ok\\n\');"',
        ];
        const equalRoot = createRepo(branchAndDepsGate);

        mkdirSync(join(equalRoot, 'node_modules'), { recursive: true });
        writeFileSync(join(equalRoot, 'node_modules', 'sentinel.txt'), 'operator-intact\n');
        writeFileSync(join(equalRoot, '.gitignore'), 'node_modules/\n');
        git(equalRoot, 'add', '.gitignore');
        git(equalRoot, 'commit', '--quiet', '-m', ':memo: Ignore node_modules');

        const eq = setupManualHeld(equalRoot, 'equal');
        let gateHeadObserved = '';
        let gateBranchObserved = '';
        let gateParentsObserved: string[] = [];

        eq.context.publicationHooks = {
            beforeGate(_pub, gateDir) {
                gateHeadObserved = git(gateDir, 'rev-parse', 'HEAD');
                gateBranchObserved = git(gateDir, 'branch', '--show-current');
                gateParentsObserved = new Git(gateDir).parentsOf(gateHeadObserved);
            },
        };
        assert.equal(await mergeHeldBranch(eq.state, eq.context, false), null);
        assert.equal(gateBranchObserved, 'develop', 'gate checkout must observe destination branch name');
        assert.equal(git(equalRoot, 'rev-parse', 'develop'), gateHeadObserved, 'published tip must equal exact observed candidate C');
        assert.deepEqual(gateParentsObserved, [eq.B, eq.H]);
        assert.equal(readFileSync(join(equalRoot, 'node_modules', 'sentinel.txt'), 'utf8'), 'operator-intact\n', 'gate must not mutate operator node_modules');

        // AU-59: gate.started and gate.ended must record the actual punch-list ID (not runId) alongside run and occurrence.
        const gateEvents = eq.context.store.events().filter((event) => event['type'] === 'gate.started' || event['type'] === 'gate.ended');

        assert.equal(gateEvents.length, 2);
        for (const event of gateEvents) {
            assert.equal(event['punchList'], 'equal', 'gate event punchList must be the punch-list ID, not runId');
            assert.notEqual(event['punchList'], eq.state.runId);
            assert.equal(event['run'], eq.state.runId);
            assert.equal(event['occurrence'], 0);
        }

        // AU-51: Relative node_modules/.bin symlinks must resolve strictly inside gateDir, NEVER to operator's tree,
        // and any escaping symlink in node_modules must fail closed before running the gate!
        const binRoot = createRepo(['node -e "const fs=require(\'node:fs\'); const p=fs.realpathSync(\'node_modules/.bin/tool\'); if (!p.startsWith(fs.realpathSync(process.cwd()))) process.exit(3);"']);

        mkdirSync(join(binRoot, 'node_modules', 'pkg'), { recursive: true });
        mkdirSync(join(binRoot, 'node_modules', '.bin'), { recursive: true });
        writeFileSync(join(binRoot, 'node_modules', 'pkg', 'cli.js'), 'console.log("ok");\n');
        symlinkSync('../pkg/cli.js', join(binRoot, 'node_modules', '.bin', 'tool'));
        writeFileSync(join(binRoot, '.gitignore'), 'node_modules/\n');
        git(binRoot, 'add', '.gitignore');
        git(binRoot, 'commit', '--quiet', '-m', ':memo: Ignore node_modules');

        const binSetup = setupManualHeld(binRoot, 'bin-iso');
        const operatorBinReal = realpathSync(join(binRoot, 'node_modules', '.bin', 'tool'));
        let gateBinReal = '';
        let gateDirReal = '';

        binSetup.context.publicationHooks = {
            beforeGate(_pub, gateDir) {
                gateDirReal = realpathSync(gateDir);
                gateBinReal = realpathSync(join(gateDir, 'node_modules', '.bin', 'tool'));
            },
        };
        assert.equal(await mergeHeldBranch(binSetup.state, binSetup.context, false), null);
        assert.notEqual(gateBinReal, operatorBinReal, 'gate .bin executable must not resolve to operator tree');
        assert.ok(gateBinReal.startsWith(`${gateDirReal}/`), `expected ${gateBinReal} inside ${gateDirReal}`);

        // Escaping symlink in node_modules must be refused before executing the gate.
        const escapeRoot = createRepo();
        const outsideTarget = join(mkdtempSync(join(tmpdir(), 'lad-outside-')), 'evil.js');

        writeFileSync(outsideTarget, 'console.log("outside");\n');
        mkdirSync(join(escapeRoot, 'node_modules', '.bin'), { recursive: true });
        symlinkSync(outsideTarget, join(escapeRoot, 'node_modules', '.bin', 'escape'));
        writeFileSync(join(escapeRoot, '.gitignore'), 'node_modules/\n');
        git(escapeRoot, 'add', '.gitignore');
        git(escapeRoot, 'commit', '--quiet', '-m', ':memo: Ignore node_modules');

        const escapeSetup = setupManualHeld(escapeRoot, 'bin-escape');
        const escapeErr = await mergeHeldBranch(escapeSetup.state, escapeSetup.context, false);

        assert.match(escapeErr ?? '', /points outside gate checkout/);
        assert.equal(git(escapeRoot, 'rev-parse', 'develop'), escapeSetup.B);
    });

    it('isolates private Git operations from inherited GIT_* env vars, supports SHA-256 repos, and handles interrupts before/after transfer and pin', async () => {
        // Inherited GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE pointing at a decoy repo must never hijack publication (AU-4).
        const decoy = createRepo();
        const decoyHead = git(decoy, 'rev-parse', 'HEAD');
        const root = createRepo();
        const { state, context, punchList, B, H } = setupManualHeld(root, 'import-obj');
        const prevGitDir = process.env['GIT_DIR'];
        const prevGitWorkTree = process.env['GIT_WORK_TREE'];
        const prevGitIndex = process.env['GIT_INDEX_FILE'];

        process.env['GIT_DIR'] = join(decoy, '.git');
        process.env['GIT_WORK_TREE'] = decoy;
        process.env['GIT_INDEX_FILE'] = join(decoy, '.git', 'index');

        const lease1 = requireRepositoryLease(root);

        try {
            let observedC = '';

            // Interrupt BEFORE transfer/pin.
            await assert.rejects(
                publish(lease1, context, { state, run: state.punchLists[0]!, occurrence: 0, punchList, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] }, {
                    beforePin(pub) {
                        observedC = pub.C!;
                        assert.equal(new Git(root).commitExistsInOdb(observedC), false, 'C initially exists only in private ODB');
                        throw new Error('simulated crash before transfer');
                    },
                }),
                /simulated crash before transfer/,
            );
            assert.equal(git(root, 'rev-parse', 'develop'), B);
            assert.equal(git(decoy, 'rev-parse', 'HEAD'), decoyHead, 'decoy repo must be untouched despite inherited GIT_DIR');

            const rec1 = await reconcile(lease1, context, context.store.load());

            assert.equal(rec1.recoveryHold, null);

            // Interrupt AFTER transfer into destination ODB and BEFORE refs/lad/pending/<id> pin (Row 2).
            let transferredC = '';
            let transferredPubId = '';
            const state2 = context.store.load();

            await assert.rejects(
                publish(lease1, context, { state: state2, run: state2.punchLists[0]!, occurrence: 0, punchList, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] }, {
                    afterTransferBeforePin(pub) {
                        transferredC = pub.C!;
                        transferredPubId = pub.id;
                        assert.equal(new Git(root).commitExistsInOdb(transferredC), true, 'C must already be in destination ODB');
                        assert.equal(new Git(root).resolveExactRef(pendingRefFor(transferredPubId)), null, 'pin must not exist yet');
                        throw new Error('simulated crash after transfer before pin');
                    },
                }),
                /simulated crash after transfer before pin/,
            );
            assert.equal(git(root, 'rev-parse', 'develop'), B);
            assert.equal((await reconcile(lease1, context, context.store.load())).recoveryHold, null);

            // Interrupt AFTER pin: reload fresh state from disk and verify reconcile + clean completion.
            const state3 = context.store.load();
            let pinnedPubId = '';

            await assert.rejects(
                publish(lease1, context, { state: state3, run: state3.punchLists[0]!, occurrence: 0, punchList, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] }, {
                    afterPin(pub) {
                        pinnedPubId = pub.id;
                        assert.equal(new Git(root).resolveExactRef(pendingRefFor(pinnedPubId)), pub.C);
                        throw new Error('simulated crash after pin');
                    },
                }),
                /simulated crash after pin/,
            );

            const reloadedAfterPin = context.store.load();

            assert.equal((await reconcile(lease1, context, reloadedAfterPin)).recoveryHold, null);
            assert.equal(new Git(root).resolveExactRef(pendingRefFor(pinnedPubId)), null);

            const done = await publish(lease1, context, { state: reloadedAfterPin, run: reloadedAfterPin.punchLists[0]!, occurrence: 0, punchList, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] });

            assert.equal(done.outcome, 'published');
            const publishedTip = new Git(root).resolve('develop');

            assert.deepEqual(new Git(root).parentsOf(publishedTip), [B, H]);
            assert.equal(new Git(root).resolveExactRef(receiptRefFor(done.publication!.id)), done.publication!.C);

            // Blueprint Row 2: Verify complete reachable object graph via fresh-process `git fsck --full --strict`
            // AND verify the persisted gate receipt fields on disk!
            const fsck = spawnSync('git', ['fsck', '--full', '--strict'], { cwd: root, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' } });

            assert.equal(fsck.status, 0, `git fsck --full --strict failed: ${fsck.stderr}`);

            const persistedPub = context.store.load().punchLists[0]!.publication!;

            assert.ok(persistedPub.gate !== null, 'persisted publication must include a durable gate receipt (Row 2)');
            assert.equal(persistedPub.gate.candidate, publishedTip);
            assert.equal(persistedPub.gate.tree, new Git(root).treeOf(publishedTip));
            assert.deepEqual(persistedPub.gate.parents, [B, H]);
            assert.ok(persistedPub.gate.observations.length > 0, 'persisted gate receipt must include command observations');
            assert.equal(persistedPub.gate.controls.list, persistedPub.controls.list);
        } finally {
            lease1.release();
            if (prevGitDir === undefined) delete process.env['GIT_DIR']; else process.env['GIT_DIR'] = prevGitDir;
            if (prevGitWorkTree === undefined) delete process.env['GIT_WORK_TREE']; else process.env['GIT_WORK_TREE'] = prevGitWorkTree;
            if (prevGitIndex === undefined) delete process.env['GIT_INDEX_FILE']; else process.env['GIT_INDEX_FILE'] = prevGitIndex;
        }

        // SHA-256 repository publication works end-to-end (AU-41).
        const sha256Root = createRepo(['node -e "process.exit(0)"'], { objectFormat: 'sha256' });
        const sha256Setup = setupManualHeld(sha256Root, 'sha256-pub');

        assert.equal(sha256Setup.B.length, 64);
        assert.equal(await mergeHeldBranch(sha256Setup.state, sha256Setup.context, true), null);
        assert.equal(git(sha256Root, 'rev-parse', 'develop').length, 64);
        assert.deepEqual(new Git(sha256Root).parentsOf(git(sha256Root, 'rev-parse', 'develop')), [sha256Setup.B, sha256Setup.H]);
    });

    it('prohibits main, symbolic aliases, active sequencer, missing/moved topic, and mandatory review skips before persisting skips', async () => {
        const root = createRepo();
        const hotfix = setupManualHeld(root, 'hot1', { base: 'main', branch: 'hotfix/hot1', kind: 'hotfix' });

        assert.match(await mergeHeldBranch(hotfix.state, hotfix.context, false) ?? '', /refs\/heads\/main/);
        assert.equal(git(root, 'rev-parse', 'main'), hotfix.B);

        git(root, 'symbolic-ref', 'refs/heads/release-alias', 'refs/heads/main');
        hotfix.state.punchLists[0]!.base = 'release-alias';
        assert.match(await mergeHeldBranch(hotfix.state, hotfix.context, false) ?? '', /refs\/heads\/main|direct local branch/);

        // Active .git/sequencer must block publication (AU-42).
        const seqRoot = createRepo();
        const seqSetup = setupManualHeld(seqRoot, 'seq-op');

        mkdirSync(join(seqRoot, '.git', 'sequencer'), { recursive: true });
        writeFileSync(join(seqRoot, '.git', 'sequencer', 'todo'), 'pick deadbeef\n');
        assert.match(await mergeHeldBranch(seqSetup.state, seqSetup.context, false) ?? '', /sequencer/);

        // Invalid --skip-rest cases: missing branch, moved H, pending post-fix CLOSING_AUDIT, and dirty tree (AU-5, Row 3).
        const skipRoot = createRepo();
        const postAudit: PunchList['tasks'][number] = {
            id: 'post-audit', title: 'Post audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra',
            goal: 'Audit fixes.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Audited.'],
        };
        const skipSetup = setupManualHeld(skipRoot, 'early-val', { extraTasks: [postAudit] });
        const run = skipSetup.state.punchLists[0]!;

        run.status = 'running';
        skipSetup.state.status = 'stopped';
        skipSetup.context.store.save(skipSetup.state);

        // Pending mandatory CLOSING_AUDIT cannot be skipped via --skip-rest!
        assert.match(await mergeHeldBranch(skipSetup.state, skipSetup.context, false, true) ?? '', /cannot skip mandatory review/i);
        assert.equal(run.tasks[1]!.status, 'pending');

        // Replace with an optional non-review task to test missing branch, moved H, and dirty tree.
        const optRoot = createRepo();
        const optTask: PunchList['tasks'][number] = {
            id: 'extra-doc', title: 'Extra', mode: 'FEATURE_IMPLEMENTATION', profile: 'anthropic-opus-5.5',
            goal: 'Optional.', allowed: 'code', steps: ['Write.'], outcomes: ['Done.'], checks: ['true'],
        };
        const optSetup = setupManualHeld(optRoot, 'early-opt', { extraTasks: [optTask] });
        const optRun = optSetup.state.punchLists[0]!;

        optRun.status = 'running';
        optSetup.state.status = 'stopped';
        optSetup.context.store.save(optSetup.state);

        // Moved H on --skip-rest MUST be rejected (AU-5)!
        writeFileSync(join(optRoot, 'unadmitted.txt'), 'sneaky\n');
        git(optRoot, 'add', '--all');
        git(optRoot, 'commit', '--quiet', '-m', ':sparkles: Unadmitted commit');
        assert.match(await mergeHeldBranch(optSetup.state, optSetup.context, false, true) ?? '', /moved from last admitted commit/);
        assert.equal(optRun.tasks[1]!.status, 'pending');

        // Rewind topic back to admitted H, then test missing topic branch!
        git(optRoot, 'switch', '--quiet', 'develop');
        git(optRoot, 'branch', '-D', optRun.branch);
        assert.match(await mergeHeldBranch(optSetup.state, optSetup.context, false, true) ?? '', /doesn't exist/);
        assert.equal(optRun.tasks[1]!.status, 'pending');

        // Recreate topic at exact admitted H, test dirty tree, then clean valid early skip.
        git(optRoot, 'branch', optRun.branch, optSetup.H);
        writeFileSync(join(optRoot, 'dirty.txt'), 'uncommitted\n');
        assert.match(await mergeHeldBranch(optSetup.state, optSetup.context, false, true) ?? '', /working tree isn't clean/);
        assert.equal(optRun.tasks[1]!.status, 'pending');

        spawnSync('rm', [join(optRoot, 'dirty.txt')]);
        assert.equal(await mergeHeldBranch(optSetup.state, optSetup.context, true, true), null);
        assert.equal(optRun.status, 'merged');
        assert.equal(optRun.tasks[1]!.status, 'done');
        assert.equal(optRun.tasks[1]!.attempt, 0);
        assert.equal(optSetup.context.store.events().filter((e) => e['type'] === 'task.skipped').length, 1);

        // AU-5: A completed CLOSING_AUDIT reporting a confirmed routine High with a pending paired REMEDIATION
        // MUST block `--skip-rest`, leaving develop at B and REMEDIATION pending!
        const remRoot = createRepo();
        const auditTask: PunchList['tasks'][number] = {
            id: 'closing-audit', title: 'Closing audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra',
            goal: 'Audit work.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Audited.'], checks: [],
        };
        const remTask: PunchList['tasks'][number] = {
            id: 'remediate', title: 'Remediate findings', mode: 'REMEDIATION', profile: 'anthropic-opus-5.5',
            goal: 'Fix findings.', allowed: 'code', steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'],
        };
        const remSetup = setupManualHeld(remRoot, 'skip-rem', { extraTasks: [auditTask, remTask] });
        const remRun = remSetup.state.punchLists[0]!;
        const highFinding: ReviewFinding = {
            id: 'H-1', severity: 'high', likelihood: 'routine', confidence: 'confirmed', lens: 'SECURITY',
            title: 'Missing authorization check', location: 'app.ts:10',
            affects: 'Unauthorized write.', trigger: 'Normal POST.', fixed: false,
        };

        remRun.status = 'running';
        remSetup.state.status = 'stopped';
        remRun.tasks[1] = {
            ...remRun.tasks[1]!,
            status: 'done',
            sessionId: 'audit-s1',
            turns: 1,
            attempt: 1,
            startCommit: remSetup.H,
            endCommit: remSetup.H,
            result: { ...doneResult(), findings: [highFinding] },
            recordedFindings: [{ attempt: 1, turn: 1, finding: highFinding }],
        };
        remRun.tasks[2]!.status = 'pending';
        remSetup.context.store.save(remSetup.state);

        const remSkipErr = await mergeHeldBranch(remSetup.state, remSetup.context, false, true);

        assert.match(remSkipErr ?? '', /REMEDIATION required by unresolved auto-fix findings.*H-1/);
        assert.equal(git(remRoot, 'rev-parse', 'develop'), remSetup.B, 'develop must stay at B when --skip-rest tries to bypass required remediation');
        assert.equal(remRun.tasks[2]!.status, 'pending', 'pending REMEDIATION must remain pending');
        assert.equal(remRun.tasks[2]!.skipped, undefined);
    });

    it('preserves foreign worktrees, catches foreign worktree opened before prepare, and quarantines a real nonzero git merge --abort', async () => {
        const root = createRepo();
        const { state, context, B } = setupManualHeld(root, 'wt-protect');
        const foreignDir = mkdtempSync(join(tmpdir(), 'lad-foreign-wt-'));

        git(root, 'worktree', 'add', '--quiet', foreignDir, 'develop');

        const blocked = await mergeHeldBranch(state, context, false);

        assert.match(blocked ?? '', /another worktree/);
        assert.equal(git(root, 'rev-parse', 'develop'), B);
        assert.equal(git(foreignDir, 'rev-parse', 'HEAD'), B);
        git(root, 'worktree', 'remove', '--force', foreignDir);

        // AU-19: Private locked install-wt + interactive prepare/commit holds `develop` across the entire barrier:
        // (a) normal `git worktree add` and `git switch develop` during `beforePrepare` are rejected by Git itself;
        // (b) even `git worktree add --force` during `beforeCommit` (after `prepare: ok`) is rejected by Git's ref lock;
        // (c) a forced `git worktree add --force` arriving during `beforePrepare` is caught by post-detach revalidation and aborted cleanly!
        const raceDir = mkdtempSync(join(tmpdir(), 'lad-race-wt-'));
        const lockSetup = setupManualHeld(createRepo(), 'wt-lock');
        let gitBlockedForeignAdd = false;
        let gitBlockedRootReattach = false;
        let gitRefLockBlockedForceAdd = false;

        git(lockSetup.context.root, 'switch', '--quiet', 'develop');
        lockSetup.context.publicationHooks = {
            beforePrepare() {
                const foreignAdd = spawnSync('git', ['worktree', 'add', '--quiet', raceDir, 'develop'], { cwd: lockSetup.context.root, encoding: 'utf8' });

                gitBlockedForeignAdd = foreignAdd.status !== 0 && /already used by worktree/i.test(foreignAdd.stderr);

                const rootSwitch = spawnSync('git', ['switch', '--quiet', 'develop'], { cwd: lockSetup.context.root, encoding: 'utf8' });

                gitBlockedRootReattach = rootSwitch.status !== 0 && /already used by worktree/i.test(rootSwitch.stderr);
            },
            beforeCommit() {
                const forcedDuringPrepare = spawnSync('git', ['worktree', 'add', '--quiet', '--force', raceDir, 'develop'], { cwd: lockSetup.context.root, encoding: 'utf8' });

                gitRefLockBlockedForceAdd = forcedDuringPrepare.status !== 0 && /cannot lock ref|File exists|already used/i.test(forcedDuringPrepare.stderr);
            },
        };
        assert.equal(await mergeHeldBranch(lockSetup.state, lockSetup.context, false), null, 'publication succeeds once rejected intruders fail to attach');
        assert.equal(gitBlockedForeignAdd, true, 'Git itself must refuse ordinary foreign `worktree add` during the install barrier');
        assert.equal(gitBlockedRootReattach, true, 'Git itself must refuse delegated checkout reattachment during the install barrier');
        assert.equal(gitRefLockBlockedForceAdd, true, 'Git prepare ref lock must refuse even `--force` worktree attach before commit');

        const forcedDir = mkdtempSync(join(tmpdir(), 'lad-forced-wt-'));
        const raceSetup = setupManualHeld(createRepo(), 'wt-race');

        git(raceSetup.context.root, 'switch', '--quiet', 'develop');
        raceSetup.context.publicationHooks = {
            beforePrepare() {
                git(raceSetup.context.root, 'worktree', 'add', '--quiet', '--force', forcedDir, 'develop');
            },
        };
        const raceErr = await mergeHeldBranch(raceSetup.state, raceSetup.context, false);

        assert.match(raceErr ?? '', /foreign worktree/);
        assert.equal(git(raceSetup.context.root, 'rev-parse', 'develop'), raceSetup.B, 'aborted transaction must leave develop at B');
        assert.equal(git(forcedDir, 'rev-parse', 'HEAD'), raceSetup.B);
        assert.equal(git(forcedDir, 'status', '--porcelain'), '', 'foreign worktree index must not suffer staged deletion');
        git(raceSetup.context.root, 'worktree', 'remove', '--force', forcedDir);

        // Real nonzero `git merge --abort` exit status (Row 4): make `.git/index.lock` exist via beforePrivateMerge?
        // Wait: index.lock would block merge itself. Instead, make a conflicting file in private dir read-only after conflict or pre-create a non-empty conflict dir?
        // Even cleaner: remove write permission on privateDir/.git/MERGE_HEAD? No, Git removes files inside .git/. Making `.git` non-writable right after conflict causes real `git merge --abort` nonzero exit!
        // Let's test real `git merge --abort` failure using a conflict + `git` unable to write worktree file (chmod 0500 on privateDir during conflict via a fake git hook or read-only subdir).
        git(root, 'switch', '--quiet', 'develop');
        writeFileSync(join(root, 'wt-protect.txt'), 'conflict-on-develop\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':memo: Conflict on develop');

        const baseAfter = git(root, 'rev-parse', 'develop');

        git(root, 'switch', '--quiet', 'chore/wt-protect');

        // Inject a pre-merge conflicting untracked/locked condition or corrupt index: writing an invalid `.git/config`? No, corrupting `MERGE_HEAD` with invalid OID causes real `git merge --abort` nonzero exit!
        //Wait: merge creates MERGE_HEAD, then mergeNoFastForward calls `git merge --abort`. To make `git merge --abort` itself exit nonzero without modifying merge(), we can install a post-merge? No, merge fails so post-merge doesn't run. What if we make `wt-protect.txt` live inside a subdirectory `sub/wt-protect.txt`? Even simpler: create a `core.fsmonitor` or test `Git.mergeNoFastForward` directly with a broken `git merge --abort` AND verify `publish` quarantines `merge.aborted === false`!
        const lease = requireRepositoryLease(root);

        try {
            const outcome = await publish(lease, context, {
                state, run: state.punchLists[0]!, occurrence: 0, punchList: simpleList('wt-protect'),
                by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [],
            }, {
                beforePrivateMergeAbort(privateDir) {
                    // Place an index.lock inside the private checkout right before `git merge --abort` runs
                    // so Git's own `git merge --abort` genuinely fails with exit 128 and leaves MERGE_HEAD.
                    writeFileSync(join(privateDir, '.git', 'index.lock'), 'locked\n');
                },
            });

            assert.equal(outcome.outcome, 'conflict');
            assert.match(outcome.message ?? '', /git merge --abort exited 128/i, 'must observe a real nonzero exit from git merge --abort');
            assert.ok(outcome.quarantinedPath !== undefined && existsSync(outcome.quarantinedPath), 'broken private checkout must be quarantined');
            assert.equal(existsSync(join(outcome.quarantinedPath, '.git', 'MERGE_HEAD')), true, 'quarantined private checkout preserves residual MERGE_HEAD');
            assert.equal(git(root, 'rev-parse', 'develop'), baseAfter);
            assert.equal(git(root, 'branch', '--show-current'), 'chore/wt-protect');
            assert.equal(git(root, 'status', '--porcelain'), '');
        } finally {
            lease.release();
        }
    });

    it('reconciles every durable publication boundary from fresh disk state, enforces one-time cleanup, and consumes after:pause on explicit resume', async () => {
        const boundaries: (keyof PublicationHooks)[] = [
            'beforePin', 'afterTransferBeforePin', 'afterPin', 'beforeGate', 'afterGate',
            'beforeDetach', 'beforePrepare', 'beforeCommit', 'afterCommit', 'beforeStateSave', 'afterStateSave',
            'beforeEvent', 'beforeDeleteTopic',
        ];

        for (const boundary of boundaries) {
            const root = createRepo();
            const { state, context, punchList, B, H } = setupManualHeld(root, `b-${boundary}`);
            const lease = requireRepositoryLease(root);

            try {
                git(root, 'switch', '--quiet', 'develop');
                let tripped = false;

                await assert.rejects(
                    publish(lease, context, { state, run: state.punchLists[0]!, occurrence: 0, punchList, by: 'operator', deleteTopic: true, skipRest: false, unresolvedCritical: [] }, {
                        [boundary]: () => {
                            if (!tripped) {
                                tripped = true;
                                throw new Error(`crash at ${boundary}`);
                            }
                        },
                    }),
                    new RegExp(`crash at ${boundary}`),
                );

                // Reload FRESH state from disk (simulating process death + restart) before reconciling!
                const freshStore = RunStore.latest(root)!;
                const freshState = freshStore.load();
                const freshCtx: RunContext = { ...context, store: freshStore };
                const rec = await reconcile(lease, freshCtx, freshState);

                assert.equal(rec.recoveryHold, null, `boundary ${boundary} should not falsely enter recovery`);

                if (freshState.punchLists[0]!.status !== 'merged') {
                    const retry = await publish(lease, freshCtx, { state: freshState, run: freshState.punchLists[0]!, occurrence: 0, punchList, by: 'operator', deleteTopic: true, skipRest: false, unresolvedCritical: [] });

                    assert.equal(retry.outcome, 'published', `retry after ${boundary} should succeed`);
                }

                const mergedEvents = freshStore.events().filter((e) => e['type'] === 'punchList.merged');

                assert.equal(mergedEvents.length, 1, `at most one merged event for boundary ${boundary}`);
                assert.deepEqual(new Git(root).parentsOf(git(root, 'rev-parse', 'develop')), [B, H]);
                assert.equal(new Git(root).branchExists(`chore/b-${boundary}`), false);
            } finally {
                lease.release();
            }
        }

        // Row 5: Explicit decision-save boundary (`afterDecision`) crash recovery from fresh disk state!
        const decCrashRoot = createRepo();
        const decSetup = setupManualHeld(decCrashRoot, 'b-after-decision', { after: 'merge' });
        const decCrit: ReviewFinding = {
            id: 'RC-DEC-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
            title: 'Decision boundary crash finding', affects: 'publish', trigger: 'race', location: 'b-after-decision.txt:1', fixed: false,
        };

        decSetup.state.punchLists[0]!.tasks[0]!.result = { ...doneResult(), findings: [decCrit] };
        decSetup.context.store.save(decSetup.state);

        const decHold = await mergeHeldBranchDetailed(decSetup.state, decSetup.context, false);

        assert.equal(decHold.outcome, 'held-decision');
        const decPending = decSetup.state.punchLists[0]!.pendingCritical!;
        const decReply: GroupReply = {
            requestId: 'dec-boundary-req-1',
            run: decSetup.state.runId,
            occurrence: 0,
            revision: decPending.revision,
            group: decPending.group,
            decisions: [{ subject: decPending.subjects[0]!.subject, choice: 'Accept', reason: 'Accept across decision crash' }],
        };

        decSetup.context.publicationHooks = {
            afterDecision() {
                throw new Error('crash at afterDecision');
            },
        };
        await assert.rejects(() => mergeHeldBranchDetailed(decSetup.state, decSetup.context, false, false, { reply: decReply }), /crash at afterDecision/);

        // Reload fresh state from disk, reconcile cleanly, and replay the exact Accept reply to complete installation.
        const freshDecStore = RunStore.latest(decCrashRoot)!;
        const freshDecState = freshDecStore.load();
        const freshDecCtx: RunContext = { ...decSetup.context, store: freshDecStore, publicationHooks: undefined };
        const decLease = requireRepositoryLease(decCrashRoot);

        try {
            assert.equal((await reconcile(decLease, freshDecCtx, freshDecState)).recoveryHold, null);
        } finally {
            decLease.release();
        }

        const decCompleted = await mergeHeldBranchDetailed(freshDecState, freshDecCtx, false, false, { reply: decReply });

        assert.equal(decCompleted.outcome, 'published');
        assert.deepEqual(new Git(decCrashRoot).parentsOf(git(decCrashRoot, 'rev-parse', 'develop')), [decSetup.B, decSetup.H]);

        // AU-25: One-time cleanup — once published with retained topic, switching back to topic later MUST NOT be overridden by a later reconcile!
        const keepRoot = createRepo();
        const keepSetup = setupManualHeld(keepRoot, 'once-clean');

        assert.equal(await mergeHeldBranch(keepSetup.state, keepSetup.context, false), null);
        assert.equal(keepSetup.context.store.load().punchLists[0]!.publication?.cleanupDone, true);
        git(keepRoot, 'switch', '--quiet', 'chore/once-clean');
        const keepLease = requireRepositoryLease(keepRoot);

        try {
            await reconcile(keepLease, keepSetup.context, keepSetup.context.store.load());
            assert.equal(git(keepRoot, 'branch', '--show-current'), 'chore/once-clean', 'old published record must never switch operator checkout again');
        } finally {
            keepLease.release();
        }

        // AU-15: Crash after ref commit before state save -> extendFromFile reconciles FIRST and refuses extending an already-merged occurrence!
        const extCrashRoot = createRepo();
        const extCrash = setupManualHeld(extCrashRoot, 'ext-crash');
        const extLease = requireRepositoryLease(extCrashRoot);

        try {
            await assert.rejects(
                publish(extLease, extCrash.context, { state: extCrash.state, run: extCrash.state.punchLists[0]!, occurrence: 0, punchList: extCrash.punchList, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] }, {
                    beforeStateSave() {
                        throw new Error('crash after commit before save');
                    },
                }),
                /crash after commit before save/,
            );
        } finally {
            extLease.release();
        }

        const extendedDoc = {
            ...extCrash.punchList,
            tasks: [
                ...extCrash.punchList.tasks,
                { id: 'review', title: 'Review', mode: 'REVIEW_AND_FIX', profile: 'openai-gpt-6.2-astra', goal: 'Reviewed.', allowed: 'code', steps: ['Review.'], outcomes: ['Reviewed.'], checks: ['true'] },
            ],
        };
        const extFile = join(mkdtempSync(join(tmpdir(), 'lad-ext-after-commit-')), 'ext-crash.json');

        writeFileSync(extFile, JSON.stringify(extendedDoc));
        const extOutcome = extendFromFile(extCrashRoot, extFile);

        assert.equal(extOutcome.exitCode, 1);
        assert.match(extOutcome.lines.join('\n'), /no punch list ext-crash that is not finished|is done/i);
        assert.equal(extCrash.context.store.load().punchLists[0]!.status, 'merged');
        assert.equal(extCrash.context.store.load().punchLists[0]!.tasks.length, 1, 'unrun extended task must never be added to already-committed occurrence');

        // AU-22: Normal `after: pause` is preserved until explicit `lad resume`, which consumes it and continues the next list!
        const pauseRoot = createRepo();
        const list1 = simpleList('p1', 'chore', 'pause');
        const list2 = simpleList('p2', 'chore', 'merge');
        const f1 = join(mkdtempSync(join(tmpdir(), 'lad-p1-')), 'p1.json');
        const f2 = join(mkdtempSync(join(tmpdir(), 'lad-p2-')), 'p2.json');

        writeFileSync(f1, JSON.stringify(list1));
        writeFileSync(f2, JSON.stringify(list2));
        const B1 = git(pauseRoot, 'rev-parse', 'develop');

        git(pauseRoot, 'switch', '--quiet', '--create', 'chore/p1', 'develop');
        writeFileSync(join(pauseRoot, 'p1.txt'), 'one\n');
        git(pauseRoot, 'add', '--all');
        git(pauseRoot, 'commit', '--quiet', '-m', ':sparkles: Add p1');
        const H1 = git(pauseRoot, 'rev-parse', 'chore/p1');

        git(pauseRoot, 'switch', '--quiet', 'develop');
        git(pauseRoot, 'switch', '--quiet', '--create', 'chore/p2', 'develop');
        writeFileSync(join(pauseRoot, 'p2.txt'), 'two\n');
        git(pauseRoot, 'add', '--all');
        git(pauseRoot, 'commit', '--quiet', '-m', ':sparkles: Add p2');
        const H2 = git(pauseRoot, 'rev-parse', 'chore/p2');

        git(pauseRoot, 'switch', '--quiet', 'develop');
        const pStore = RunStore.reserve(pauseRoot);
        const pState: RunState = {
            runId: pStore.runId, repository: pauseRoot, createdAt: new Date().toISOString(), status: 'paused', reason: 'paused after p1', revision: 1,
            punchLists: [
                {
                    file: f1, digest: createHash('sha256').update(JSON.stringify(list1)).digest('hex'), id: 'p1', occurrence: 0,
                    branch: 'chore/p1', base: 'develop', after: 'pause', status: 'merged', pausePending: true,
                    tasks: [{ ...makeTask('build'), status: 'done', sessionId: 's1', turns: 1, startCommit: B1, endCommit: H1, result: doneResult() }],
                },
                {
                    file: f2, digest: createHash('sha256').update(JSON.stringify(list2)).digest('hex'), id: 'p2', occurrence: 1,
                    branch: 'chore/p2', base: 'develop', after: 'merge', status: 'running',
                    tasks: [{ ...makeTask('build'), status: 'done', sessionId: 's2', turns: 1, startCommit: B1, endCommit: H2, result: doneResult() }],
                },
            ],
        };

        pStore.save(pState);
        // Plain `lad resume` consumes p1's pausePending and finishes p2!
        const resumeExit = await runCommand('resume', ['--repo', pauseRoot]);

        assert.equal(resumeExit, 0);
        assert.equal(pStore.load().status, 'done');
        assert.equal(pStore.load().punchLists[0]!.pausePending, false);
        assert.equal(pStore.load().punchLists[1]!.status, 'merged');

        // AU-60: Reconciling a multi-occurrence queue with a no-op hook after pinning occurrence 0
        // MUST save the complete state.punchLists array and NEVER truncate queued occurrence 1!
        const qRoot = createRepo();
        const qSetup = setupManualHeld(qRoot, 'q-first');
        const secondList = simpleList('q-second', 'chore', 'merge');
        const secondFile = join(mkdtempSync(join(tmpdir(), 'lad-q2-')), 'q-second.json');
        const secondText = JSON.stringify(secondList);

        writeFileSync(secondFile, secondText);
        qSetup.state.punchLists.push({
            file: secondFile,
            digest: createHash('sha256').update(secondText).digest('hex'),
            id: 'q-second',
            occurrence: 1,
            branch: 'chore/q-second',
            base: 'develop',
            after: 'merge',
            status: 'pending',
            tasks: [makeTask('build')],
        });
        qSetup.context.store.save(qSetup.state);

        const qLease = requireRepositoryLease(qRoot);

        try {
            await assert.rejects(
                publish(qLease, qSetup.context, {
                    state: qSetup.state,
                    run: qSetup.state.punchLists[0]!,
                    occurrence: 0,
                    punchList: qSetup.punchList,
                    by: 'operator',
                    deleteTopic: false,
                    skipRest: false,
                    unresolvedCritical: [],
                }, {
                    afterPin() {
                        throw new Error('interrupt after pin');
                    },
                }),
                /interrupt after pin/,
            );

            const reloaded = qSetup.context.store.load();
            const recWithHook = await reconcile(qLease, qSetup.context, reloaded, { beforeEvent() {} });

            assert.equal(recWithHook.recoveryHold, null);
            const persistedAfterHook = qSetup.context.store.load();

            assert.equal(persistedAfterHook.punchLists.length, 2, 'reconcile with hook must never truncate persisted punchLists');
            assert.deepEqual(persistedAfterHook.punchLists.map((item) => item.id), ['q-first', 'q-second']);
        } finally {
            qLease.release();
        }
    });

    it('handles external advance, rewind before/after save, divergence, mismatched receipt, rewound held topic, and missing receipt', async () => {
        // 1. Rewind AFTER ref commit and BEFORE state save -> recovery hold, NEVER reinstall C!
        const rewindRoot = createRepo();
        const rw = setupManualHeld(rewindRoot, 'rewind');
        const rwLease = requireRepositoryLease(rewindRoot);

        try {
            let committedC = '';
            let pubId = '';

            await assert.rejects(
                publish(rwLease, rw.context, { state: rw.state, run: rw.state.punchLists[0]!, occurrence: 0, punchList: rw.punchList, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] }, {
                    beforeStateSave(pub) {
                        committedC = pub.C!;
                        pubId = pub.id;
                        throw new Error('crash before state save');
                    },
                }),
                /crash before state save/,
            );

            git(rewindRoot, 'update-ref', 'refs/heads/develop', rw.B);
            const rec = await reconcile(rwLease, rw.context, rw.context.store.load());

            assert.match(rec.recoveryHold ?? '', /external rewind or divergence/);
            assert.equal(git(rewindRoot, 'rev-parse', 'develop'), rw.B, 'must NEVER reinstall C after rewind');
            assert.equal(new Git(rewindRoot).resolveExactRef(receiptRefFor(pubId)), committedC);
        } finally {
            rwLease.release();
        }

        // 2. Rewind AFTER final state save and BEFORE cleanup completes (AU-16) -> recovery hold!
        const postSaveRoot = createRepo();
        const ps = setupManualHeld(postSaveRoot, 'post-save-rewind');
        const psLease = requireRepositoryLease(postSaveRoot);

        try {
            await assert.rejects(
                publish(psLease, ps.context, { state: ps.state, run: ps.state.punchLists[0]!, occurrence: 0, punchList: ps.punchList, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] }, {
                    afterStateSave() {
                        throw new Error('crash after state save before cleanup');
                    },
                }),
                /crash after state save before cleanup/,
            );
            git(postSaveRoot, 'update-ref', 'refs/heads/develop', ps.B);
            const rec = await reconcile(psLease, ps.context, ps.context.store.load());

            assert.match(rec.recoveryHold ?? '', /rewind or divergence/i);
            assert.equal(git(postSaveRoot, 'rev-parse', 'develop'), ps.B);
        } finally {
            psLease.release();
        }

        // 3. External descendant advance past our receipt -> unified finalizer produces IDENTICAL attribution AND safe cleanup
        // at BOTH pre-save (`beforeStateSave`) AND post-save (`afterStateSave`) boundaries (AU-55)!
        for (const boundary of ['beforeStateSave', 'afterStateSave'] as const) {
            const advRoot = createRepo();
            const adv = setupManualHeld(advRoot, `desc-adv-${boundary}`);
            const advLease = requireRepositoryLease(advRoot);
            const advWt = mkdtempSync(join(tmpdir(), `lad-adv-ext-${boundary}-`));

            try {
                // Start delegated checkout on `develop` so publish detaches it at B before committing C.
                git(advRoot, 'switch', '--quiet', 'develop');

                await assert.rejects(
                    publish(advLease, adv.context, { state: adv.state, run: adv.state.punchLists[0]!, occurrence: 0, punchList: adv.punchList, by: 'operator', deleteTopic: true, skipRest: false, unresolvedCritical: [] }, {
                        [boundary]() {
                            throw new Error(`crash at ${boundary}`);
                        },
                    }),
                    new RegExp(`crash at ${boundary}`),
                );

                // Advance `develop` externally from a separate worktree while `advRoot` stays cleanly detached at B!
                const installedC = git(advRoot, 'rev-parse', 'develop');

                git(advRoot, 'worktree', 'add', '--quiet', '--detach', advWt, installedC);
                writeFileSync(join(advWt, `external-next-${boundary}.txt`), 'human\n');
                git(advWt, 'add', '--all');
                git(advWt, 'commit', '--quiet', '-m', ':sparkles: External advance');
                const descHead = git(advWt, 'rev-parse', 'HEAD');

                git(advRoot, 'update-ref', 'refs/heads/develop', descHead, installedC);
                git(advRoot, 'worktree', 'remove', '--force', advWt);

                const freshAdv = adv.context.store.load();
                const rec = await reconcile(advLease, adv.context, freshAdv);

                assert.equal(rec.recoveryHold, null, `boundary ${boundary} must not enter recovery`);
                assert.equal(freshAdv.punchLists[0]!.status, 'merged');
                assert.equal(freshAdv.punchLists[0]!.publication?.phase, 'published');
                assert.equal(freshAdv.punchLists[0]!.publication?.C, installedC, `boundary ${boundary} must preserve installed receipt C`);
                assert.equal(freshAdv.punchLists[0]!.externalIntegration?.commit, descHead, `boundary ${boundary} must record external advance`);
                assert.equal(git(advRoot, 'branch', '--show-current'), 'develop', `boundary ${boundary} must reattach clean detached checkout`);
                assert.equal(new Git(advRoot).branchExists(`chore/desc-adv-${boundary}`), false, `boundary ${boundary} must delete requested merged topic`);
            } finally {
                advLease.release();
            }
        }

        // 4. External divergence AND mismatched receipt -> both enter recovery hold!
        const divRoot = createRepo();
        const div = setupManualHeld(divRoot, 'diverge');
        const divLease = requireRepositoryLease(divRoot);

        try {
            let divPubId = '';

            await assert.rejects(
                publish(divLease, div.context, { state: div.state, run: div.state.punchLists[0]!, occurrence: 0, punchList: div.punchList, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] }, {
                    beforeStateSave(pub) {
                        divPubId = pub.id;
                        throw new Error('crash before save');
                    },
                }),
                /crash before save/,
            );
            // Corrupt receipt to point at B instead of C -> mismatched receipt hold!
            git(divRoot, 'update-ref', receiptRefFor(divPubId), div.B);
            const recMismatch = await reconcile(divLease, div.context, div.context.store.load());

            assert.match(recMismatch.recoveryHold ?? '', /does not match expected candidate/i);
        } finally {
            divLease.release();
        }

        // 4b. Row 6: Genuine external DIVERGENCE — `refs/heads/develop` moves to an unrelated sibling commit X
        // branching off B (neither ancestor nor descendant of C) while `refs/lad/receipts/<id>` stays intact at C!
        const trueDivRoot = createRepo();
        const td = setupManualHeld(trueDivRoot, 'true-diverge');
        const tdLease = requireRepositoryLease(trueDivRoot);
        const tdWt = mkdtempSync(join(tmpdir(), 'lad-true-div-wt-'));

        try {
            let tdC = '';
            let tdPubId = '';

            await assert.rejects(
                publish(tdLease, td.context, { state: td.state, run: td.state.punchLists[0]!, occurrence: 0, punchList: td.punchList, by: 'operator', deleteTopic: false, skipRest: false, unresolvedCritical: [] }, {
                    beforeStateSave(pub) {
                        tdC = pub.C!;
                        tdPubId = pub.id;
                        throw new Error('crash before save for divergence');
                    },
                }),
                /crash before save for divergence/,
            );

            // Create unrelated sibling commit X directly off B (not ancestor and not descendant of tdC).
            git(trueDivRoot, 'worktree', 'add', '--quiet', '--detach', tdWt, td.B);
            writeFileSync(join(tdWt, 'divergent.txt'), 'sibling branch commit\n');
            git(tdWt, 'add', '--all');
            git(tdWt, 'commit', '--quiet', '-m', ':sparkles: Divergent commit X');
            const divergentX = git(tdWt, 'rev-parse', 'HEAD');

            git(trueDivRoot, 'worktree', 'remove', '--force', tdWt);
            git(trueDivRoot, 'update-ref', 'refs/heads/develop', divergentX);

            assert.equal(new Git(trueDivRoot).isAncestor(tdC, divergentX), false);
            assert.equal(new Git(trueDivRoot).isAncestor(divergentX, tdC), false);

            const recDiv = await reconcile(tdLease, td.context, td.context.store.load());

            assert.match(recDiv.recoveryHold ?? '', /external rewind or divergence/i, 'genuine divergence to sibling X must enter recovery hold (Row 6)');
            assert.equal(git(trueDivRoot, 'rev-parse', 'develop'), divergentX, 'must NEVER overwrite or reinstall C over divergent commit X');
            assert.equal(new Git(trueDivRoot).resolveExactRef(receiptRefFor(tdPubId)), tdC, 'intact receipt at C must remain preserved');
        } finally {
            tdLease.release();
        }

        // 5. Held topic rewound back to B externally -> drive() MUST keep held (using immutable admitted H, NOT rewound branch tip) (AU-16)!
        const rewoundTopicRoot = createRepo();
        const rt = setupManualHeld(rewoundTopicRoot, 'rewound-topic');

        git(rewoundTopicRoot, 'switch', '--quiet', 'develop');
        git(rewoundTopicRoot, 'branch', '-f', 'chore/rewound-topic', rt.B);
        await drive(rt.state, rt.context);
        assert.equal(rt.state.status, 'held', 'rewinding held topic back to B must NOT falsely classify as merged');
        assert.equal(rt.state.punchLists[0]!.status, 'held');

        // 6. C without receipt -> classified as external integration.
        const extRoot = createRepo();
        const ext = setupManualHeld(extRoot, 'ext-no-receipt');
        const extLease = requireRepositoryLease(extRoot);

        try {
            git(extRoot, 'switch', '--quiet', 'develop');
            git(extRoot, 'merge', '--no-ff', '--quiet', '-m', ':twisted_rightwards_arrows: Manual merge', 'chore/ext-no-receipt');
            const manualC = git(extRoot, 'rev-parse', 'develop');

            ext.state.punchLists[0]!.publication = {
                id: 'ext-pub-1', revision: 1, run: ext.state.runId, occurrence: 0, baseRef: 'refs/heads/develop', topicRef: 'refs/heads/chore/ext-no-receipt',
                B: ext.B, H: ext.H, C: manualC, controls: { list: 'd', authority: 'a', policy: 'p', deployment: 'd', inventory: 'i', registry: 'r', environment: 'e', generation: 1 },
                gate: null, group: null, authorization: null, skip: [], deleteTopic: false, after: 'hold', checkout: null, phase: 'installing',
            };
            ext.context.store.save(ext.state);

            const rec = await reconcile(extLease, ext.context, ext.state);

            assert.equal(rec.recoveryHold, null);
            assert.equal(ext.state.punchLists[0]!.publication?.phase, 'external');
            assert.equal(ext.state.punchLists[0]!.externalIntegration?.commit, manualC);
        } finally {
            extLease.release();
        }
    });

    it('invalidates cached candidate and rejects old acceptance when external authority file bytes or environment change (AU-11)', async () => {
        const root = createRepo();
        const setup = setupManualHeld(root, 'ctrl-drift', { after: 'merge' });
        const crit: ReviewFinding = {
            id: 'RC-1', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
            title: 'Rare race', affects: 'checkout', trigger: 'race', location: 'ctrl-drift.txt:1', fixed: false,
        };

        setup.state.punchLists[0]!.tasks[0]!.result = { ...doneResult(), findings: [crit] };
        setup.context.store.save(setup.state);

        const firstHold = await mergeHeldBranchDetailed(setup.state, setup.context, false);

        assert.equal(firstHold.outcome, 'held-decision');
        const pending = setup.state.punchLists[0]!.pendingCritical!;

        // Modify external authority file bytes at its existing path (keeping punch list JSON unchanged), commit on nothing? Wait: commit must keep tree clean!
        // Put the external authority file outside the repo or commit on another branch? No, authority.md is tracked — let's use an untracked external authority path outside the repo!
        const extAuthDir = mkdtempSync(join(tmpdir(), 'lad-ext-auth-'));
        const extAuthFile = join(extAuthDir, 'policy.md');

        writeFileSync(extAuthFile, 'Authority v1\n');
        const authRoot = createRepo();
        const authList = simpleList('auth-bytes', 'chore', 'merge');

        authList.authority = [{ path: extAuthFile, governs: 'external policy' }];
        const authFile = join(mkdtempSync(join(tmpdir(), 'lad-auth-list-')), 'auth-bytes.json');
        const authText = JSON.stringify(authList);

        writeFileSync(authFile, authText);
        const B = git(authRoot, 'rev-parse', 'develop');

        git(authRoot, 'switch', '--quiet', '--create', 'chore/auth-bytes', 'develop');
        writeFileSync(join(authRoot, 'auth-bytes.txt'), 'hi\n');
        git(authRoot, 'add', '--all');
        git(authRoot, 'commit', '--quiet', '-m', ':sparkles: Add auth-bytes');
        const H = git(authRoot, 'rev-parse', 'chore/auth-bytes');
        const authStore = RunStore.reserve(authRoot);
        const authState: RunState = {
            runId: authStore.runId, repository: authRoot, createdAt: new Date().toISOString(), status: 'held', reason: 'held', revision: 1,
            punchLists: [{
                file: authFile, digest: createHash('sha256').update(authText).digest('hex'), id: 'auth-bytes', occurrence: 0,
                branch: 'chore/auth-bytes', base: 'develop', after: 'merge', status: 'held',
                tasks: [{ ...makeTask('build'), status: 'done', sessionId: 's1', turns: 1, startCommit: B, endCommit: H, result: { ...doneResult(), findings: [crit] } }],
            }],
        };

        authStore.save(authState);
        const authCtx: RunContext = { root: authRoot, config: loadRepositoryConfig(authRoot), store: authStore, git: new Git(authRoot), print: () => undefined, interrupted: false };
        const hold1 = await mergeHeldBranchDetailed(authState, authCtx, false);

        assert.equal(hold1.outcome, 'held-decision');
        const pend1 = authState.punchLists[0]!.pendingCritical!;

        // Now mutate the external authority file bytes on disk while keeping its path identical!
        writeFileSync(extAuthFile, 'Authority v2 — stricter requirement!\n');

        // Submitting the old group decision MUST return 409 because controls.authority changed!
        const staleAuthReply = await submitGroupDisposition(authRoot, {
            requestId: 'req-auth-stale',
            run: pend1.run,
            occurrence: pend1.occurrence,
            revision: pend1.revision,
            group: pend1.group,
            decisions: pend1.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Old authority' })),
        });

        assert.equal(staleAuthReply.status, 409);
        assert.equal(git(authRoot, 'rev-parse', 'develop'), B);

        // Also mutate gate-visible `CI` env var, owner-answers bytes, and task-level `readFirst` bytes -> each invalidates ControlVersion (AU-11)!
        const prevCi = process.env['CI'];

        process.env['CI'] = prevCi === '1' ? '0' : '1';

        try {
            const staleCiReply = await submitGroupDisposition(root, {
                requestId: 'req-ci-stale',
                run: pending.run,
                occurrence: pending.occurrence,
                revision: pending.revision,
                group: pending.group,
                decisions: pending.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Old CI' })),
            });

            assert.equal(staleCiReply.status, 409, 'changing gate-visible CI env must invalidate ControlVersion');
        } finally {
            if (prevCi === undefined) delete process.env['CI'];
            else process.env['CI'] = prevCi;
        }

        // Mutate ownerAnswers bytes (gitignored local file) and task-level readFirst bytes -> both must reject stale decision with 409!
        const ctrlExtDir = mkdtempSync(join(tmpdir(), 'lad-ctrl-ext-'));
        const taskReadFirstFile = join(ctrlExtDir, 'task-guide.md');

        writeFileSync(taskReadFirstFile, 'Task guide v1\n');

        const ctrlRoot = createRepo();
        const ownerAnswersRel = 'docs/owner-answers.md';
        const ownerAnswersFile = join(ctrlRoot, ownerAnswersRel);

        mkdirSync(join(ctrlRoot, 'docs'), { recursive: true });
        writeFileSync(ownerAnswersFile, 'Owner answer v1\n');
        writeFileSync(join(ctrlRoot, '.gitignore'), `${ownerAnswersRel}\n`);
        writeFileSync(join(ctrlRoot, 'ladstack.json'), JSON.stringify({
            gate: ['node -e "process.exit(0)"'],
            defaultProfile: 'anthropic-opus-5.5',
            ownerAnswers: ownerAnswersRel,
        }));
        git(ctrlRoot, 'add', '.gitignore', 'ladstack.json');
        git(ctrlRoot, 'commit', '--quiet', '-m', ':memo: Configure owner answers');

        const ctrlList = simpleList('ctrl-inputs', 'chore', 'merge');

        ctrlList.tasks[0]!.readFirst = [{ path: taskReadFirstFile, role: 'authoritative' }];
        const ctrlListFile = join(ctrlExtDir, 'ctrl-inputs.json');
        const ctrlListText = JSON.stringify(ctrlList);

        writeFileSync(ctrlListFile, ctrlListText);
        const ctrlB = git(ctrlRoot, 'rev-parse', 'develop');

        git(ctrlRoot, 'switch', '--quiet', '--create', 'chore/ctrl-inputs', 'develop');
        writeFileSync(join(ctrlRoot, 'ctrl-inputs.txt'), 'hi\n');
        git(ctrlRoot, 'add', '--all');
        git(ctrlRoot, 'commit', '--quiet', '-m', ':sparkles: Add ctrl-inputs');
        const ctrlH = git(ctrlRoot, 'rev-parse', 'chore/ctrl-inputs');
        const ctrlStore = RunStore.reserve(ctrlRoot);
        const ctrlState: RunState = {
            runId: ctrlStore.runId, repository: ctrlRoot, createdAt: new Date().toISOString(), status: 'held', reason: 'held', revision: 1,
            punchLists: [{
                file: ctrlListFile, digest: createHash('sha256').update(ctrlListText).digest('hex'), id: 'ctrl-inputs', occurrence: 0,
                branch: 'chore/ctrl-inputs', base: 'develop', after: 'merge', status: 'held',
                tasks: [{ ...makeTask('build'), status: 'done', sessionId: 's1', turns: 1, startCommit: ctrlB, endCommit: ctrlH, result: { ...doneResult(), findings: [crit] } }],
            }],
        };

        ctrlStore.save(ctrlState);
        const ctrlCtx: RunContext = { root: ctrlRoot, config: loadRepositoryConfig(ctrlRoot), store: ctrlStore, git: new Git(ctrlRoot), print: () => undefined, interrupted: false };
        const ctrlHold = await mergeHeldBranchDetailed(ctrlState, ctrlCtx, false);

        assert.equal(ctrlHold.outcome, 'held-decision');
        const ctrlPend = ctrlState.punchLists[0]!.pendingCritical!;

        writeFileSync(ownerAnswersFile, 'Owner answer v2 — updated!\n');
        const staleOwnerReply = await submitGroupDisposition(ctrlRoot, {
            requestId: 'req-owner-stale',
            run: ctrlPend.run,
            occurrence: ctrlPend.occurrence,
            revision: ctrlPend.revision,
            group: ctrlPend.group,
            decisions: ctrlPend.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Old owner answers' })),
        });

        assert.equal(staleOwnerReply.status, 409, 'changing ownerAnswers bytes must invalidate ControlVersion');

        // Restore ownerAnswersFile, then mutate task-level readFirst bytes -> must ALSO reject with 409!
        writeFileSync(ownerAnswersFile, 'Owner answer v1\n');
        writeFileSync(taskReadFirstFile, 'Task guide v2 — updated!\n');
        const staleTaskRfReply = await submitGroupDisposition(ctrlRoot, {
            requestId: 'req-task-rf-stale',
            run: ctrlPend.run,
            occurrence: ctrlPend.occurrence,
            revision: ctrlPend.revision,
            group: ctrlPend.group,
            decisions: ctrlPend.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Old task readFirst' })),
        });

        assert.equal(staleTaskRfReply.status, 409, 'changing task-level readFirst bytes must invalidate ControlVersion');
        assert.equal(git(ctrlRoot, 'rev-parse', 'develop'), ctrlB);

        // Also mutate LAD_ENV -> environment digest changes and invalidates old group!
        const prevLadEnv = process.env['LAD_ENV'];

        process.env['LAD_ENV'] = 'changed-env-v2';

        try {
            const staleEnvReply = await submitGroupDisposition(root, {
                requestId: 'req-env-stale',
                run: pending.run,
                occurrence: pending.occurrence,
                revision: pending.revision,
                group: pending.group,
                decisions: pending.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Old env' })),
            });

            assert.equal(staleEnvReply.status, 409);
        } finally {
            if (prevLadEnv === undefined) delete process.env['LAD_ENV'];
            else process.env['LAD_ENV'] = prevLadEnv;
        }
    });

    it('executes bounded Fix repair with exclusive phase, rejects stale Tab-A replies against held list B, persists per-subject reasons, and replays completed Accept receipts', async () => {
        const root = createRepo();
        writeFileSync(join(root, 'ladstack.json'), JSON.stringify({
            gate: ['node -e "process.exit(0)"'],
            defaultProfile: 'anthropic-opus-5.5',
            requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'node test/{ids}.mjs', runOne: 'node test/{test}.mjs', report: 'report.xml' },
        }));
        writeFileSync(join(root, '.gitignore'), 'report.xml\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':wrench: Configure proof test adapter');
        const setup = setupManualHeld(root, 'crit-group', { after: 'merge' });
        const crit = (id: string, title: string): ReviewFinding => ({
            id, proofTest: null, lens: 'SECURITY', severity: 'critical', conditions: 'Two rare requests overlap.', likelihood: 'rare', confidence: 'confirmed',
            title, affects: `${title} affects checkout.`, trigger: 'Rare race condition.', location: 'crit-group.txt:1', fixed: false,
        });

        setup.state.punchLists[0]!.tasks[0]!.result = {
            ...doneResult(),
            findings: [crit('RC-1', 'Rare leak one'), crit('RC-2', 'Rare leak two')],
        };
        setup.context.store.save(setup.state);

        // Malformed payload shape returns 400 cleanly without crashing (AU-45).
        const malformed = await submitGroupDisposition(root, { requestId: 'bad' } as unknown as Parameters<typeof submitGroupDisposition>[1]);

        assert.equal(malformed.status, 400);

        const bareMerge = await mergeHeldBranchDetailed(setup.state, setup.context, false);

        assert.equal(bareMerge.outcome, 'held-decision');
        assert.equal(bareMerge.conflict, true);
        assert.equal(git(root, 'rev-parse', 'develop'), setup.B);

        const pending = setup.state.punchLists[0]!.pendingCritical!;

        assert.equal(pending.subjects.length, 2);

        const stale = await submitGroupDisposition(root, {
            requestId: 'req-stale', run: pending.run, occurrence: pending.occurrence, revision: pending.revision - 1, group: pending.group,
            decisions: pending.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Ok' })),
        });

        assert.equal(stale.status, 409);

        const missingSub = await submitGroupDisposition(root, {
            requestId: 'req-missing', run: pending.run, occurrence: pending.occurrence, revision: pending.revision, group: pending.group,
            decisions: [{ subject: pending.subjects[0]!.subject, choice: 'Accept', reason: 'Only one' }],
        });

        assert.equal(missingSub.ok, false);
        assert.match(missingSub.lines.join('\n'), /missing explicit Accept or Fix/);

        // Mixed Accept (RC-1) + Fix (RC-2): persists normalized per-subject reasons + controller actor/at,
        // enters exclusive `repair` phase, and enqueues ONE bounded repair job + independent verify audit (AU-6, AU-45).
        const mixedReply = {
            requestId: 'req-mixed-1', run: pending.run, occurrence: pending.occurrence, revision: pending.revision, group: pending.group,
            actor: 'spoofed-client-actor', at: '1999-01-01T00:00:00.000Z',
            decisions: [
                { subject: pending.subjects[0]!.subject, choice: 'Accept' as const, reason: '  Accepted RC-1 for C.  ' },
                { subject: pending.subjects[1]!.subject, choice: 'Fix' as const, reason: 'Fix RC-2 before merging.' },
            ],
        };
        const firstMixed = await submitGroupDisposition(root, mixedReply, { actor: 'real-controller-actor' });

        assert.equal(firstMixed.status, 200);
        assert.equal(firstMixed.receipt?.outcome, 'repair');
        assert.equal(firstMixed.receipt?.actor, 'real-controller-actor', 'client cannot spoof actor (AU-45)');
        assert.notEqual(firstMixed.receipt?.at, '1999-01-01T00:00:00.000Z', 'client cannot spoof timestamp (AU-45)');
        assert.deepEqual(firstMixed.receipt?.decisions.map((d) => [d.choice, d.reason]), [
            ['Accept', 'Accepted RC-1 for C.'],
            ['Fix', 'Fix RC-2 before merging.'],
        ]);
        assert.equal(git(root, 'rev-parse', 'develop'), setup.B);

        const afterMixedState = setup.context.store.load();
        const repairJob = afterMixedState.punchLists[0]!.publication?.repairJob;

        assert.ok(repairJob !== undefined && repairJob !== null && repairJob.status === 'pending', 'bounded repair job must be persisted');
        assert.equal(afterMixedState.punchLists[0]!.tasks.filter((t) => t.repairJobId !== undefined).length, 1);
        assert.equal(afterMixedState.punchLists[0]!.tasks.filter((t) => t.repairVerifyOf !== undefined).length, 1);

        // Exact double-click replay returns exact recorded receipt with ZERO duplicate repair jobs.
        const replayMixed = await submitGroupDisposition(root, mixedReply);

        assert.equal(replayMixed.status, 200);
        assert.deepEqual(replayMixed.receipt, firstMixed.receipt);
        assert.equal(setup.context.store.load().punchLists[0]!.publication?.admittedRepairs?.length, 1);
        assert.equal(setup.context.store.load().punchLists[0]!.tasks.filter((t) => t.repairJobId !== undefined).length, 1);

        // Exclusive repair phase (AU-6): submitting a fresh all-Accept for the same revision MUST return 409!
        const overrideAttempt = await submitGroupDisposition(root, {
            requestId: 'req-override-repair', run: pending.run, occurrence: pending.occurrence, revision: pending.revision, group: pending.group,
            decisions: pending.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Try to bypass repair' })),
        });

        assert.equal(overrideAttempt.status, 409, 'cannot override exclusive repair phase with fresh Accept');

        // Reusing requestId with a different payload returns 409.
        const conflictReuse = await submitGroupDisposition(root, {
            ...mixedReply,
            decisions: pending.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Changed my mind' })),
        });

        assert.equal(conflictReuse.status, 409);

        // Actually EXECUTE the queued repair job + independent verification audit via `drive()` (AU-6, Row 9)!
        const repairState = setup.context.store.load();
        let repairPromptSeen = '';
        let verifyRan = false;
        const repairDriver: Driver = {
            canEnforceReadOnly: true,
            async turn(req) {
                if (req.readOnly === true) {
                    verifyRan = true;

                    return {
                        sessionId: 'verify-1',
                        output: {
                            ...doneResult(),
                            steps: Array.from({ length: playbookStepCount('CLOSING_AUDIT') }, (_, i) => ({ step: i + 1, status: 'done', evidence: 'Verified.' })),
                            coverage: [
                                { path: 'crit-group.txt', units: ['fix'], checks: 'SECURITY', result: 'clean' },
                                { path: 'test/rc2.mjs', units: ['proof'], checks: 'TEST_PROOF', result: 'clean' },
                            ],
                        },
                        error: null,
                    };
                }

                repairPromptSeen = req.message;
                mkdirSync(join(req.cwd, 'test'), { recursive: true });
                writeFileSync(join(req.cwd, 'test', 'rc2.mjs'), [
                    "import { readFileSync, writeFileSync } from 'node:fs';",
                    "if (!readFileSync('crit-group.txt', 'utf8').includes('fixed-rc-2')) {",
                    "    writeFileSync('report.xml', '<testsuite tests=\"1\" failures=\"1\"><testcase name=\"rc2\"><failure type=\"AssertionError\">missing fix</failure></testcase></testsuite>');",
                    '    process.exit(1);',
                    '}',
                    "writeFileSync('report.xml', '<testsuite tests=\"1\"><testcase name=\"rc2\"/></testsuite>');",
                    '',
                ].join('\n'));
                writeFileSync(join(req.cwd, 'crit-group.txt'), 'fixed-rc-2\n');
                git(req.cwd, 'add', '--all');
                git(req.cwd, 'commit', '--quiet', '-m', ':bug: Fix RC-2 rare race');

                return {
                    sessionId: 'rep-1',
                    output: {
                        ...doneResult(),
                        steps: Array.from({ length: playbookStepCount('REMEDIATION') }, (_, i) => ({ step: i + 1, status: 'done', evidence: 'Fixed.' })),
                        findings: [{ ...crit('RC-2', 'Rare leak two'), fixed: true, proofTest: 'rc2' }],
                        findingReview: [{ finding: 'RC-2', status: 'fixed', evidence: 'Fixed RC-2 in commit.' }],
                    },
                    error: null,
                };
            },
        };

        await drive(repairState, { ...setup.context, drivers: { claude: repairDriver, codex: repairDriver, agy: repairDriver } });

        assert.match(repairPromptSeen, /RC-2/, 'repair job must receive selected Fix subject RC-2');
        assert.equal(verifyRan, true, 'independent post-repair verification audit must execute');
        assert.equal(repairState.status, 'held', 'new candidate C prime holds for remaining open RC-1');

        const nextPending = repairState.punchLists[0]!.pendingCritical!;

        assert.notEqual(nextPending.C, pending.C);
        assert.notEqual(nextPending.group, pending.group);
        assert.deepEqual(nextPending.subjects.map((s) => s.findingId), ['RC-1'], 'RC-2 is settled; RC-1 still requires fresh Accept on C prime');

        // Old group digest is rejected with 409 (every prior Accept expired on new C').
        const oldGroupAccept = await submitGroupDisposition(root, {
            requestId: 'req-old-group', run: pending.run, occurrence: pending.occurrence, revision: nextPending.revision, group: pending.group,
            decisions: pending.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Old C' })),
        });

        assert.equal(oldGroupAccept.status, 409);

        // Fresh Accept for RC-1 via HTTP watchServer publishes C', marks run done (AU-23), AND replays idempotently after completion!
        const watch = watchServer(root);
        const acceptPayload = {
            dispositions: {
                requestId: 'req-accept-new-c', run: nextPending.run, occurrence: nextPending.occurrence, revision: nextPending.revision, group: nextPending.group,
                decisions: nextPending.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Verified on new C prime.' })),
            },
        };
        const finalAccept = await httpPost(watch.handle, watch.token, '/api/continue', acceptPayload);

        assert.equal(finalAccept.status, 200, JSON.stringify(finalAccept.body));
        assert.equal(git(root, 'rev-parse', 'develop'), nextPending.C);
        assert.equal(setup.context.store.load().status, 'done', 'watch Accept must complete run instead of leaving it held (AU-23)');

        // Retrying the exact same successful Accept requestId AFTER completion replays 200 with exact receipt (AU-23)!
        const replayAfterDone = await httpPost(watch.handle, watch.token, '/api/continue', acceptPayload);

        assert.equal(replayAfterDone.status, 200);
        assert.deepEqual(replayAfterDone.body['receipt'], finalAccept.body['receipt']);

        // AU-23 (CLI): Retrying via `lad resume --merge --dispositions` AFTER `state.status === 'done'`
        // must resolve the requestId receipt BEFORE returning early (0 on identical replay, 1 on conflicting payload)!
        const replayDir = mkdtempSync(join(tmpdir(), 'lad-au23-cli-'));
        const exactFile = join(replayDir, 'exact.json');
        const conflictFile = join(replayDir, 'conflict.json');

        writeFileSync(exactFile, JSON.stringify(acceptPayload.dispositions));
        writeFileSync(conflictFile, JSON.stringify({
            ...acceptPayload.dispositions,
            decisions: nextPending.subjects.map((s) => ({ subject: s.subject, choice: 'Fix', reason: 'Conflicting retry!' })),
        }));
        assert.equal(await runCommand('resume', ['--repo', root, '--merge', '--dispositions', exactFile]), 0, 'CLI identical replay on done run must exit 0');
        assert.equal(await runCommand('resume', ['--repo', root, '--merge', '--dispositions', conflictFile]), 1, 'CLI conflicting requestId on done run must exit 1');

        // AU-23 (durable continuation handoff): When a queued list remains after watch Accept,
        // `continuationPending: true` MUST be durably persisted on disk BEFORE `startContinuation` runs!
        const contRoot = createRepo();
        const cont = setupManualHeld(contRoot, 'cont-1', { after: 'merge' });
        const contList2 = simpleList('cont-2', 'chore', 'merge');
        const contFile2 = join(mkdtempSync(join(tmpdir(), 'lad-cont2-')), 'cont-2.json');

        writeFileSync(contFile2, JSON.stringify(contList2));
        cont.state.punchLists[0]!.tasks[0]!.result = { ...doneResult(), findings: [crit('RC-CONT', 'Continuation crit')] };
        cont.state.punchLists.push({
            file: contFile2, digest: createHash('sha256').update(JSON.stringify(contList2)).digest('hex'), id: 'cont-2', occurrence: 1,
            branch: 'chore/cont-2', base: 'develop', after: 'merge', status: 'pending', tasks: [makeTask('build')],
        });
        cont.context.store.save(cont.state);
        assert.equal((await mergeHeldBranchDetailed(cont.state, cont.context, false)).outcome, 'held-decision');
        const contPend = cont.state.punchLists[0]!.pendingCritical!;
        let continuationJournaledBeforeSpawn = false;
        const contRes = await submitGroupDisposition(contRoot, {
            requestId: 'req-cont-1',
            run: contPend.run,
            occurrence: contPend.occurrence,
            revision: contPend.revision,
            group: contPend.group,
            decisions: contPend.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Continue queue.' })),
        }, {
            startContinuation() {
                continuationJournaledBeforeSpawn = cont.context.store.load().continuationPending === true;
            },
        });

        assert.equal(contRes.status, 200);
        assert.equal(continuationJournaledBeforeSpawn, true, 'continuationPending must be persisted on disk before spawning continuation');

        // AU-2: Stale Tab-A Critical disposition submitted after A completed and ordinary held list B is reached MUST return 409 and NOT publish B!
        const twoRoot = createRepo();
        const listA = setupManualHeld(twoRoot, 'tab-a', { after: 'merge' });
        const listBDoc = simpleList('tab-b', 'chore', 'hold');
        const fileB = join(mkdtempSync(join(tmpdir(), 'lad-tab-b-')), 'tab-b.json');

        writeFileSync(fileB, JSON.stringify(listBDoc));
        git(twoRoot, 'switch', '--quiet', 'develop');
        git(twoRoot, 'switch', '--quiet', '--create', 'chore/tab-b', 'develop');
        writeFileSync(join(twoRoot, 'tab-b.txt'), 'b\n');
        git(twoRoot, 'add', 'tab-b.txt');
        git(twoRoot, 'commit', '--quiet', '-m', ':sparkles: Add tab-b');
        const HB = git(twoRoot, 'rev-parse', 'chore/tab-b');

        git(twoRoot, 'switch', '--quiet', 'develop');
        listA.state.punchLists[0]!.status = 'merged';
        listA.state.punchLists.push({
            file: fileB, digest: createHash('sha256').update(JSON.stringify(listBDoc)).digest('hex'), id: 'tab-b', occurrence: 1,
            branch: 'chore/tab-b', base: 'develop', after: 'hold', status: 'held',
            tasks: [{ ...makeTask('build'), status: 'done', sessionId: 'sb', turns: 1, startCommit: listA.B, endCommit: HB, result: doneResult() }],
        });
        listA.state.status = 'held';
        listA.context.store.save(listA.state);

        const baseBeforeStale = git(twoRoot, 'rev-parse', 'develop');
        const staleTabAReply = await submitGroupDisposition(twoRoot, {
            requestId: 'req-stale-tab-a',
            run: listA.state.runId,
            occurrence: 0,
            revision: 1,
            group: 'stale-group-a-digest',
            decisions: [],
        });

        assert.equal(staleTabAReply.status, 409, 'stale Tab-A reply must return 409 and never target ordinary held list B (AU-2)');
        assert.equal(git(twoRoot, 'rev-parse', 'develop'), baseBeforeStale, 'list B must NOT be published by stale Tab-A reply');
    });

    it('resumes interrupted Accept and Fix decisions and never acknowledges published or repair-requested before effects are durable (AU-50)', async () => {
        const crit: ReviewFinding = {
            id: 'RC-50', proofTest: null, lens: 'SECURITY', severity: 'critical', conditions: 'Rare race.',
            likelihood: 'rare', confidence: 'confirmed', title: 'Rare AU-50 issue',
            affects: 'checkout', trigger: 'race', location: 'au50.txt:1', fixed: false,
        };

        // 1. Interrupt Accept right after saving decision (`afterDecision`):
        //    (a) if base moves before replay, replay MUST reject (never claiming `published` with develop still at B!);
        //    (b) when base is intact, identical replay resumes installation, commits C + receipt, and ONLY then returns `published`!
        const accRoot = createRepo();
        const acc = setupManualHeld(accRoot, 'au50-accept', { file: 'au50.txt', after: 'merge' });

        acc.state.punchLists[0]!.tasks[0]!.result = { ...doneResult(), findings: [crit] };
        acc.context.store.save(acc.state);

        const held = await mergeHeldBranchDetailed(acc.state, acc.context, false);

        assert.equal(held.outcome, 'held-decision');
        const pending = acc.state.punchLists[0]!.pendingCritical!;
        const acceptReply = {
            requestId: 'req-au50-accept',
            run: pending.run,
            occurrence: pending.occurrence,
            revision: pending.revision,
            group: pending.group,
            decisions: pending.subjects.map((s) => ({ subject: s.subject, choice: 'Accept' as const, reason: 'Accepted for C.' })),
        };

        acc.context.publicationHooks = {
            afterDecision() {
                throw new Error('simulated crash after Accept decision save');
            },
        };
        await assert.rejects(
            mergeHeldBranchDetailed(acc.state, acc.context, false, false, { reply: acceptReply }),
            /simulated crash after Accept decision save/,
        );

        // Verify base is STILL at B and NO Git receipt exists!
        const interruptedState = acc.context.store.load();
        const pubId = interruptedState.punchLists[0]!.publication!.id;

        assert.equal(git(accRoot, 'rev-parse', 'develop'), acc.B);
        assert.equal(new Git(accRoot).resolveExactRef(receiptRefFor(pubId)), null);

        // Replay identical requestId from fresh disk state WITHOUT hooks -> MUST actually install C + receipt before reporting published!
        acc.context.publicationHooks = undefined;
        const resumed = await mergeHeldBranchDetailed(interruptedState, acc.context, false, false, { reply: acceptReply });

        assert.equal(resumed.outcome, 'published', 'identical Accept replay must resume and complete installation');
        assert.equal(git(accRoot, 'rev-parse', 'develop'), pending.C, 'develop MUST advance to C before returning published');
        assert.equal(new Git(accRoot).resolveExactRef(receiptRefFor(pubId)), pending.C, 'Git installation receipt MUST exist');

        // 2. If base drifted AFTER interrupted Accept save and BEFORE replay, replay MUST reject (never returning false published)!
        const driftRoot = createRepo();
        const drift = setupManualHeld(driftRoot, 'au50-drift', { file: 'au50.txt', after: 'merge' });

        drift.state.punchLists[0]!.tasks[0]!.result = { ...doneResult(), findings: [crit] };
        drift.context.store.save(drift.state);
        assert.equal((await mergeHeldBranchDetailed(drift.state, drift.context, false)).outcome, 'held-decision');
        const driftPend = drift.state.punchLists[0]!.pendingCritical!;
        const driftReply = {
            requestId: 'req-au50-drift',
            run: driftPend.run,
            occurrence: driftPend.occurrence,
            revision: driftPend.revision,
            group: driftPend.group,
            decisions: driftPend.subjects.map((s) => ({ subject: s.subject, choice: 'Accept' as const, reason: 'Accepted.' })),
        };

        drift.context.publicationHooks = {
            afterDecision() {
                throw new Error('crash after Accept save');
            },
        };
        await assert.rejects(mergeHeldBranchDetailed(drift.state, drift.context, false, false, { reply: driftReply }), /crash after Accept save/);
        drift.context.publicationHooks = undefined;

        // Move develop externally while still un-installed!
        git(driftRoot, 'switch', '--quiet', 'develop');
        writeFileSync(join(driftRoot, 'external.txt'), 'moved\n');
        git(driftRoot, 'add', 'external.txt');
        git(driftRoot, 'commit', '--quiet', '-m', ':memo: External commit on develop');
        const movedB = git(driftRoot, 'rev-parse', 'develop');

        const driftedReplay = await mergeHeldBranchDetailed(drift.context.store.load(), drift.context, false, false, { reply: driftReply });

        assert.notEqual(driftedReplay.outcome, 'published', 'replay must NEVER claim published when develop moved and no receipt exists');
        assert.equal(git(driftRoot, 'rev-parse', 'develop'), movedB);

        // 3. Interrupt Fix right after saving decision (`afterDecision` before repairJob exists):
        //    identical replay MUST materialize repairJob + repair tasks durably BEFORE returning `repair-requested`!
        const fixRoot = createRepo();
        const fix = setupManualHeld(fixRoot, 'au50-fix', { file: 'au50.txt', after: 'merge' });

        fix.state.punchLists[0]!.tasks[0]!.result = { ...doneResult(), findings: [crit] };
        fix.context.store.save(fix.state);
        assert.equal((await mergeHeldBranchDetailed(fix.state, fix.context, false)).outcome, 'held-decision');
        const fixPend = fix.state.punchLists[0]!.pendingCritical!;
        const fixReply = {
            requestId: 'req-au50-fix',
            run: fixPend.run,
            occurrence: fixPend.occurrence,
            revision: fixPend.revision,
            group: fixPend.group,
            decisions: fixPend.subjects.map((s) => ({ subject: s.subject, choice: 'Fix' as const, reason: 'Fix RC-50.' })),
        };

        // Interrupt immediately at `afterDecision` on Fix -> verify receipt AND repairJob + generated tasks were persisted atomically in ONE state write (AU-6)!
        let jobDurableAtDecisionBoundary = false;

        fix.context.publicationHooks = {
            afterDecision() {
                const onDisk = fix.context.store.load();

                jobDurableAtDecisionBoundary = onDisk.punchLists[0]!.publication?.repairJob != null
                    && onDisk.punchLists[0]!.tasks.some((t) => t.repairJobId !== undefined)
                    && onDisk.punchLists[0]!.tasks.some((t) => t.repairVerifyOf !== undefined);
                throw new Error('simulated crash after Fix receipt save');
            },
        };
        await assert.rejects(
            mergeHeldBranchDetailed(fix.state, fix.context, false, false, { reply: fixReply }),
            /simulated crash after Fix receipt save/,
        );
        assert.equal(jobDurableAtDecisionBoundary, true, 'Fix receipt and executable repairJob + tasks MUST be persisted atomically together (AU-6)');
        fix.context.publicationHooks = undefined;

        const fixReplay = await mergeHeldBranchDetailed(fix.context.store.load(), fix.context, false, false, { reply: fixReply });

        assert.equal(fixReplay.outcome, 'repair-requested');
        const persistedFix = fix.context.store.load();

        assert.ok(persistedFix.punchLists[0]!.publication?.repairJob != null, 'repairJob MUST be durable before acknowledging repair-requested');
        assert.equal(persistedFix.punchLists[0]!.tasks.filter((t) => t.repairJobId !== undefined).length, 1);
    });

    it('holds no-change H == B completions when a rare Critical remains open instead of discarding the decision (AU-57)', async () => {
        const root = createRepo();
        const list = simpleList('no-change-crit', 'chore', 'merge');
        const file = join(mkdtempSync(join(tmpdir(), 'lad-nc-list-')), 'no-change-crit.json');
        const text = JSON.stringify(list);

        writeFileSync(file, text);
        const B = git(root, 'rev-parse', 'develop');

        git(root, 'switch', '--quiet', '--create', 'chore/no-change-crit', 'develop');
        const crit: ReviewFinding = {
            id: 'RC-57', proofTest: null, lens: 'SECURITY', severity: 'critical', conditions: 'Rare edge.',
            likelihood: 'rare', confidence: 'confirmed', title: 'Unchanged topic Critical',
            affects: 'auth', trigger: 'edge case', location: 'authority.md:1', fixed: false,
        };
        const store = RunStore.reserve(root);
        const state: RunState = {
            runId: store.runId, repository: root, createdAt: new Date().toISOString(), status: 'held', reason: 'held', revision: 1,
            punchLists: [{
                file, digest: createHash('sha256').update(text).digest('hex'), id: 'no-change-crit', occurrence: 0,
                branch: 'chore/no-change-crit', base: 'develop', after: 'merge', status: 'held',
                tasks: [{ ...makeTask('build'), status: 'done', sessionId: 's1', turns: 1, startCommit: B, endCommit: B, result: { ...doneResult(), findings: [crit] } }],
            }],
        };

        store.save(state);
        const context: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false };

        // Bare completion with H == B and open Critical MUST hold with pendingCritical intact (NEVER discard!).
        const held = await mergeHeldBranchDetailed(state, context, false);

        assert.equal(held.outcome, 'held-decision', 'H == B with open Critical must hold for decision');
        assert.equal(state.punchLists[0]!.status, 'held');
        assert.ok(state.punchLists[0]!.pendingCritical != null, 'pendingCritical must stay populated');
        assert.deepEqual(state.punchLists[0]!.pendingCritical!.subjects.map((s) => s.findingId), ['RC-57']);

        // Submitting explicit Accept completes no-change publication cleanly and records receipt!
        const pend = state.punchLists[0]!.pendingCritical!;
        const accepted = await submitGroupDisposition(root, {
            requestId: 'req-nc-accept',
            run: pend.run,
            occurrence: pend.occurrence,
            revision: pend.revision,
            group: pend.group,
            decisions: pend.subjects.map((s) => ({ subject: s.subject, choice: 'Accept', reason: 'Accepted on unchanged branch.' })),
        });

        assert.equal(accepted.status, 200);
        assert.equal(store.load().punchLists[0]!.status, 'merged');
        assert.equal(store.load().punchLists[0]!.publication?.phase, 'no-change');
    });

    it('refuses ordinary merge on verification recovery holds and on held occurrences with unfinished mandatory tasks (AU-58)', async () => {
        const auditTask: PunchList['tasks'][number] = {
            id: 'closing-audit', title: 'Closing audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra',
            goal: 'Audit.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Audited.'], checks: [],
        };

        // 1. Held occurrence with a clean admitted topic AND a pending mandatory audit task -> ordinary merge MUST refuse!
        const unfinishedRoot = createRepo();
        const unf = setupManualHeld(unfinishedRoot, 'au58-unfinished', { extraTasks: [auditTask] });

        unf.state.punchLists[0]!.tasks[1]!.status = 'pending';
        unf.context.store.save(unf.state);

        const unfErr = await mergeHeldBranch(unf.state, unf.context, false, false);

        assert.match(unfErr ?? '', /unfinished.*closing-audit: pending/i);
        assert.equal(git(unfinishedRoot, 'rev-parse', 'develop'), unf.B, 'develop must stay at B');
        assert.equal(unf.state.punchLists[0]!.status, 'held');
        assert.equal(unf.state.punchLists[0]!.tasks[1]!.status, 'pending');

        // 2. Held occurrence with a typed verification `recoveryHold` (even with all tasks done) -> ordinary merge MUST refuse!
        const recRoot = createRepo();
        const rec = setupManualHeld(recRoot, 'au58-recovery');

        rec.state.punchLists[0]!.recoveryHold = {
            kind: 'proof-restore',
            task: 'build',
            expectedBranch: 'chore/au58-recovery',
            expectedHead: rec.H,
            observedBranch: null,
            observedHead: rec.B,
            observedDirtyCount: 0,
            reason: 'verification checkout restoration failed',
            at: new Date().toISOString(),
        };
        rec.context.store.save(rec.state);

        const recOutcome = await mergeHeldBranchDetailed(rec.state, rec.context, false, false);

        assert.equal(recOutcome.outcome, 'recovery');
        assert.match(recOutcome.message ?? '', /verification recovery hold/i);
        assert.equal(git(recRoot, 'rev-parse', 'develop'), rec.B, 'develop must stay at B under recovery hold');
        assert.equal(rec.state.punchLists[0]!.status, 'held');
    });

    it('persists replayable event intents with contained-tip state transitions so post-save crashes never lose punchList.merged (AU-47)', async () => {
        const root = createRepo();
        const setup = setupManualHeld(root, 'au47-contained');

        // Point the topic branch back to B so the contained-tip (no-change) path executes.
        git(root, 'checkout', '--quiet', 'develop');
        git(root, 'branch', '-f', 'chore/au47-contained', setup.B);
        setup.state.punchLists[0]!.tasks[0]!.startCommit = setup.B;
        setup.state.punchLists[0]!.tasks[0]!.endCommit = setup.B;
        setup.context.store.save(setup.state);

        // Crash right after `store.save(state)` persists `status: 'merged'` and BEFORE `store.event(...)` appends to events.jsonl!
        const origEvent = setup.context.store.event.bind(setup.context.store);
        let crashedOnce = false;

        setup.context.store.event = (record: Record<string, unknown>): void => {
            if (!crashedOnce && record['type'] === 'punchList.merged') {
                crashedOnce = true;
                throw new Error('simulated crash between contained-tip state save and event append');
            }

            origEvent(record);
        };

        await assert.rejects(
            () => mergeHeldBranchDetailed(setup.state, setup.context, false, false),
            /simulated crash between contained-tip state save and event append/,
        );

        // State on disk is ALREADY `merged`, events.jsonl has ZERO `punchList.merged` events, and pendingEvents durably holds the intent!
        const afterCrash = setup.context.store.load();

        assert.equal(afterCrash.punchLists[0]?.status, 'merged');
        assert.ok((afterCrash.pendingEvents ?? []).some((ev) => ev['type'] === 'punchList.merged'), 'pendingEvents must durably retain punchList.merged on disk');
        assert.equal(setup.context.store.events().filter((ev) => ev['type'] === 'punchList.merged').length, 0);

        // Restore normal store.event and run fresh reconcile + drive -> flushes punchList.merged EXACTLY ONCE!
        setup.context.store.event = origEvent;

        const lease = requireRepositoryLease(root);

        try {
            const rec1 = await reconcile(lease, setup.context, afterCrash);

            assert.equal(rec1.reconciled, true);
            assert.equal(setup.context.store.events().filter((ev) => ev['type'] === 'punchList.merged').length, 1, 'reconcile must flush persisted punchList.merged intent once (AU-47)');
            assert.deepEqual(setup.context.store.load().pendingEvents, []);

            // Repeated reconcile/drive must NOT duplicate the event!
            await reconcile(lease, setup.context, setup.context.store.load());
            assert.equal(setup.context.store.events().filter((ev) => ev['type'] === 'punchList.merged').length, 1);
        } finally {
            lease.release();
        }
    });

    it('ignores volatile systemd scope env vars (INVOCATION_ID/JOURNAL_STREAM) and admits Fix dispositions without re-running the merge gate', async () => {
        const root = createRepo();
        const setup = setupManualHeld(root, 'systemd-fix-fast', { after: 'merge' });
        const crit: ReviewFinding = {
            id: 'B-3', proofTest: null, lens: 'SECURITY', severity: 'critical', likelihood: 'rare', confidence: 'confirmed',
            title: 'Same-second race', affects: 'email', trigger: 'race', location: 'systemd-fix-fast.txt:1', fixed: false,
        };

        setup.state.punchLists[0]!.tasks[0]!.result = { ...doneResult(), findings: [crit] };
        setup.context.store.save(setup.state);

        const prevInv = process.env['INVOCATION_ID'];
        const prevJournal = process.env['JOURNAL_STREAM'];
        const prevLadEnv = process.env['LAD_ENV'];

        process.env['INVOCATION_ID'] = 'scope-run-1111';
        process.env['JOURNAL_STREAM'] = '8:11111';

        try {
            const hold = await mergeHeldBranchDetailed(setup.state, setup.context, false);

            assert.equal(hold.outcome, 'held-decision');
            const pending = setup.state.punchLists[0]!.pendingCritical!;
            const gatesBefore = setup.context.store.events().filter((ev) => ev['type'] === 'gate.started').length;

            // Simulate watch process with different systemd scope vars (no INVOCATION_ID) — Accept must reuse candidate!
            delete process.env['INVOCATION_ID'];
            delete process.env['JOURNAL_STREAM'];

            // Even if a gate-visible env var ALSO changed, a valid Fix disposition must short-circuit and queue repair immediately without re-running the gate!
            process.env['LAD_ENV'] = 'different-after-hold';

            const fixRes = await submitGroupDisposition(root, {
                requestId: 'req-fix-fast',
                run: pending.run,
                occurrence: pending.occurrence,
                revision: pending.revision,
                group: pending.group,
                decisions: pending.subjects.map((s) => ({ subject: s.subject, choice: 'Fix', reason: 'Remediate now' })),
            });

            assert.equal(fixRes.status, 200, fixRes.lines.join('\n'));
            assert.equal(fixRes.ok, true);
            assert.equal(
                setup.context.store.events().filter((ev) => ev['type'] === 'gate.started').length,
                gatesBefore,
                'Fix disposition must not re-run the merge gate before queuing repair',
            );
            const updated = setup.context.store.load();

            assert.equal(updated.punchLists[0]?.publication?.phase, 'repair');
            assert.equal(updated.punchLists[0]?.pendingCritical, null);
        } finally {
            if (prevInv === undefined) delete process.env['INVOCATION_ID'];
            else process.env['INVOCATION_ID'] = prevInv;
            if (prevJournal === undefined) delete process.env['JOURNAL_STREAM'];
            else process.env['JOURNAL_STREAM'] = prevJournal;
            if (prevLadEnv === undefined) delete process.env['LAD_ENV'];
            else process.env['LAD_ENV'] = prevLadEnv;
        }
    });
});
