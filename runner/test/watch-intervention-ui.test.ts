import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { submit } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { mergeHeldBranchDetailed } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { RunState, TaskRun } from '../src/state.ts';
import { runView, submitGroupDisposition, watchServer } from '../src/watch.ts';

const watchHtmlPath = join(dirname(fileURLToPath(import.meta.url)), '../web/watch.html');

function git(root: string, ...args: string[]): string {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });

    assert.equal(res.status, 0, res.stderr);

    return res.stdout.trim();
}

function createRepo(): string {
    const root = mkdtempSync(join(tmpdir(), 'lad-watch-ui-'));

    git(root, 'init', '--quiet', '--initial-branch=main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['node -e "process.exit(0)"'], defaultProfile: 'anthropic-opus-5.5' }));
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Init');
    git(root, 'switch', '--quiet', '--create', 'develop');

    return root;
}

function makeTask(id: string): TaskRun {
    return {
        id,
        profile: 'anthropic-opus-5.5',
        status: 'pending',
        sessionId: null,
        startCommit: null,
        endCommit: null,
        rounds: 0,
        turns: 0,
        result: null,
        questions: [],
        runnerQuestion: false,
        nextMessage: null,
        failures: [],
        approvedPackages: [],
        pendingApproval: [],
        reverify: false,
    };
}

function doneResult(findings: ReviewFinding[] = []): TaskResult {
    return {
        status: 'done',
        summary: 'Completed.',
        questions: [],
        guidanceUsed: [],
        steps: Array.from({ length: playbookStepCount('FEATURE_IMPLEMENTATION') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'ok' })),
        findings,
        dependenciesAdded: [],
        commitMessage: null,
        commits: [],
        decisions: [],
        domainChecks: [],
        noChange: null,
        notes: [],
        noteReview: [],
        findingReview: [],
        coverage: [],
        brief: [],
        story: [],
        requirementReview: [],
        walk: [{ step: 'Done.', verdict: 'holds', evidence: 'ok', finding: null }],
        handoff: null,
    };
}

async function httpPost(
    handle: ReturnType<typeof watchServer>['handle'],
    token: string,
    path: string,
    body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
    return new Promise((resolve) => {
        const req = new EventEmitter() as IncomingMessage;

        req.method = 'POST';
        req.url = path;
        req.headers = { host: 'localhost:4170', 'x-lad-token': token };

        let status = 200;
        let raw = '';
        const res = {
            writeHead(code: number) {
                status = code;

                return res;
            },
            end(chunk?: string) {
                if (chunk) raw += chunk;
                resolve({ status, body: JSON.parse(raw || '{}') as Record<string, unknown> });
            },
        } as unknown as ServerResponse;

        handle(req, res);
        req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
        req.emit('end');
    });
}

function extractWatchScript(): string {
    const html = readFileSync(watchHtmlPath, 'utf8');
    const match = /<script>([\s\S]*)<\/script>/.exec(html);

    assert.ok(match, 'watch.html must contain an inline script block');

    return match[1]!;
}

/** Loads the pure state-derivation helpers from watch.html into a lightweight VM context. */
function loadWatchUiHelpers(): {
    setState: (nextView: unknown, nextEvents: unknown[], nextLocalAction?: unknown) => void;
    activeActivity: () => Record<string, unknown> | null;
    gateProgress: (candidate?: string | null) => Record<string, unknown> | null;
    headlineParts: () => (string | { figure: string })[];
    nowLine: () => string;
    stopPending: () => boolean;
} {
    const script = extractWatchScript();
    const startIdx = script.indexOf('/* ---------- post-intervention and publication state ---------- */');
    const endIdx = script.indexOf('/* ---------- focus and redraws ---------- */');

    assert.ok(startIdx > 0 && endIdx > startIdx, 'expected post-intervention helper section in watch.html');

    const slice = script.slice(startIdx, endIdx);
    const sandbox: Record<string, unknown> = {
        Date,
        Math,
        Set,
        Map,
        Array,
        Object,
        String,
        Number,
        Boolean,
        view: null,
        events: [],
        STATUS_WORDS: { running: 'running', held: 'held for your review', stopped: 'stopped', paused: 'paused', done: 'done', abandoned: 'abandoned' },
        isTerminalRunStatus: (status: string) => status === 'done' || status === 'abandoned',
        allTasks: () => ((sandbox['view'] as { run?: { punchLists?: { tasks: unknown[] }[] } } | null)?.run?.punchLists ?? []).flatMap((list) => list.tasks),
        activeTask: () => {
            const tasks = (sandbox['allTasks'] as () => { status: string }[])();

            return tasks.find((task) => task.status !== 'done') ?? tasks.at(-1);
        },
        unreachable: () => {
            const run = (sandbox['view'] as { run?: { status: string; driven: boolean } } | null)?.run;

            return run?.status === 'running' && !run.driven;
        },
        span: (from: string, to: string | number = Date.now()) => {
            const seconds = Math.max(0, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 1000));
            const minutes = Math.floor(seconds / 60);

            return minutes > 0 ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
        },
        $: () => ({ textContent: '', querySelectorAll: () => [] }),
    };

    const harness = `
        ${slice}
        function __setState(v, e, a) {
            view = v;
            events.length = 0;
            for (const item of e) events.push(item);
            localAction = a ?? null;
        }
        ({ setState: __setState, activeActivity, gateProgress, headlineParts, nowLine, stopPending });
    `;

    return vm.runInNewContext(harness, sandbox) as ReturnType<typeof loadWatchUiHelpers>;
}

describe('Watch UI post-intervention clarity and live publication progress', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-watch-ui-state-'));
    });

    it('parses watch.html script cleanly and includes intervention banner and state SSE wiring', () => {
        const html = readFileSync(watchHtmlPath, 'utf8');
        const script = extractWatchScript();

        assert.doesNotThrow(() => new vm.Script(script), 'watch.html inline script must be syntactically valid JS');

        const echo = readFileSync(new URL('../../brand/lad-stack-mark-on-dark.svg', import.meta.url), 'utf8');
        const layers = echo.match(/<path\b[^>]*\/>/g) ?? [];

        assert.equal(layers.length, 4);
        for (const layer of layers) assert.ok(html.includes(layer), 'watch header must include every layer of the original Echo mark');
        assert.match(html, /id="intervention"/, 'must include full-width live intervention card');
        assert.match(html, /id="abandon"/, 'must include Abandon run trigger button');
        assert.match(html, /id="abandon-confirm"/, 'must include inline Abandon run confirmation form');
        assert.match(html, /\/api\/abandon/, 'must wire Abandon confirmation form to POST /api/abandon');
        assert.match(html, /addEventListener\('state'/, 'must subscribe to server state SSE notifications');
        assert.match(html, /reply\.reconfirm/, 'must handle fresh-candidate reconfirm responses smoothly');

        const ui = loadWatchUiHelpers();

        ui.setState({
            run: {
                status: 'abandoned',
                driven: false,
                reason: 'Abandoned by operator: redoing punch list',
                punchLists: [{ id: 'pl-1', status: 'abandoned', tasks: [{ id: 't1', status: 'needs_input' }] }],
            },
        }, []);
        assert.deepEqual([...ui.headlineParts()], ['Run abandoned'], 'abandoned run headline must never be overridden by a historical needs_input task');
        assert.equal(ui.nowLine(), 'Abandoned by operator: redoing punch list');
    });

    it('derives live gate checklist and headline during an active gate (and stays silent when not driven)', () => {
        const ui = loadWatchUiHelpers();
        const t0 = new Date(Date.now() - 120_000).toISOString();
        const t1 = new Date(Date.now() - 110_000).toISOString();
        const t2 = new Date(Date.now() - 95_000).toISOString();
        const events = [
            { at: new Date(Date.now() - 600_000).toISOString(), type: 'run.halted', status: 'held', reason: 'left 1 critical open' },
            // Abandoned earlier gate attempt whose process was killed mid-step.
            { at: new Date(Date.now() - 300_000).toISOString(), type: 'gate.started', candidate: '5111b12c00000000000000000000000000000000', where: 'develop@5111b12c', command: 'npm run build' },
            // Active fresh gate attempt.
            { at: t0, type: 'gate.started', candidate: '402cdd5b00000000000000000000000000000000', where: 'develop@402cdd5b', command: 'npm run build' },
            { at: t1, type: 'gate.ended', candidate: '402cdd5b00000000000000000000000000000000', where: 'develop@402cdd5b', command: 'npm run build', exitCode: 0 },
            { at: t2, type: 'gate.started', candidate: '402cdd5b00000000000000000000000000000000', where: 'develop@402cdd5b', command: 'php artisan test --compact' },
        ];
        const baseView = {
            run: {
                status: 'held',
                driven: true,
                revision: 10,
                stopPending: false,
                intervention: null,
                gate: ['npm run build', 'php artisan test --compact', 'composer test:pg'],
                punchLists: [{
                    id: 'pl-1',
                    branch: 'bugfix/pl-1',
                    base: 'develop',
                    status: 'held',
                    publication: null,
                    tasks: [{ id: 't1', status: 'done' }],
                }],
            },
        };

        // Fallback works even when publication field is absent (e.g. older watch server) as long as driven === true.
        ui.setState(baseView, events);
        const active = ui.activeActivity();

        assert.ok(active, 'activeActivity must detect live gate when repo lease is driven');
        assert.equal(active['kind'], 'testing');
        assert.equal(active['candidate'], '402cdd5b00000000000000000000000000000000');

        const gate = active['gate'] as { passed: number; total: number; currentStep: number; running: { command: string } | null };

        assert.equal(gate.passed, 1);
        assert.equal(gate.total, 3);
        assert.equal(gate.currentStep, 2);
        assert.equal(gate.running?.command, 'php artisan test --compact');
        assert.deepEqual(JSON.parse(JSON.stringify(ui.headlineParts())), ['Testing gate ', { figure: '2' }, ' of 3']);
        assert.match(ui.nowLine(), /Candidate 402cdd5b/);
        assert.match(ui.nowLine(), /php artisan test --compact/);
        assert.match(ui.nowLine(), /1 of 3 checks passed/);

        // When NOT driven, an abandoned gate.started event must NOT falsely look active.
        ui.setState({ run: { ...baseView.run, driven: false } }, events);
        assert.equal(ui.activeActivity(), null);
        assert.deepEqual(JSON.parse(JSON.stringify(ui.headlineParts())), [{ figure: '1' }, ' of 1 done; the branch waits for you']);

        // Pending stop request while running displays an explicit sentence.
        ui.setState({ run: { ...baseView.run, status: 'running', driven: true, stopPending: true } }, []);
        assert.equal(ui.stopPending(), true);
        assert.equal(ui.nowLine(), 'Stop requested — finishing the current turn, then stopping.');
    });

    it('exposes publication phase, stopPending, and returns reconfirm: true when environment change rebuilds a verified candidate', async () => {
        const root = createRepo();
        const listFile = join(mkdtempSync(join(tmpdir(), 'lad-watch-pl-')), 'reconfirm.json');
        const list: PunchList = {
            schemaVersion: 1,
            id: 'reconfirm',
            kind: 'chore',
            after: 'merge',
            title: 'Reconfirm flow',
            goal: 'reconfirm.txt exists.',
            authority: [{ path: 'ladstack.json', governs: 'all' }],
            tasks: [{ id: 'work', title: 'Work', mode: 'FEATURE_IMPLEMENTATION', goal: 'Write file.', allowed: 'code', steps: ['Write.'], outcomes: ['Exists.'], checks: ['test -f reconfirm.txt'] }],
        } as PunchList;
        const listText = JSON.stringify(list);

        writeFileSync(listFile, listText);

        const B = git(root, 'rev-parse', 'develop');

        git(root, 'switch', '--quiet', '--create', 'chore/reconfirm', 'develop');
        writeFileSync(join(root, 'reconfirm.txt'), 'ok\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':sparkles: Add reconfirm.txt');
        const H = git(root, 'rev-parse', 'chore/reconfirm');

        const crit: ReviewFinding = {
            id: 'RC-1',
            proofTest: null,
            lens: 'SECURITY',
            severity: 'critical',
            conditions: 'Rare concurrent sequence.',
            likelihood: 'rare',
            confidence: 'confirmed',
            title: 'Rare race condition',
            affects: 'History ordering.',
            trigger: 'Two simultaneous requests.',
            location: 'reconfirm.txt:1',
            fixed: false,
        };
        const store = RunStore.reserve(root);
        const state: RunState = {
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'running',
            reason: null,
            revision: 1,
            punchLists: [{
                file: listFile,
                digest: createHash('sha256').update(listText).digest('hex'),
                id: 'reconfirm',
                occurrence: 0,
                branch: 'chore/reconfirm',
                base: 'develop',
                after: 'merge',
                status: 'running',
                tasks: [{ ...makeTask('work'), status: 'done', sessionId: 's1', turns: 1, startCommit: B, endCommit: H, result: doneResult([crit]) }],
            }],
        };

        store.save(state);

        // 1. Queuing a stop request while running surfaces stopPending: true in runView().
        const stopRes = submit(root, { kind: 'stop' });

        assert.equal(stopRes.exitCode, 0);
        const viewBeforeHold = runView(root) as { run: { stopPending: boolean; intervention: unknown } };

        assert.equal(viewBeforeHold.run.stopPending, true, 'runView must report pending stop requests durably');
        assert.equal(viewBeforeHold.run.intervention, null);

        // 2. Hold at decision phase and verify runView exposes sanitized publication state.
        state.status = 'held';
        state.punchLists[0]!.status = 'held';
        store.save(state);
        const ctx: RunContext = { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: () => undefined, interrupted: false };
        const held = await mergeHeldBranchDetailed(state, ctx, false);

        assert.equal(held.outcome, 'held-decision');
        const pending1 = state.punchLists[0]!.pendingCritical!;
        const heldView = runView(root) as { run: { stopPending: boolean; punchLists: { publication: { phase: string; C: string } | null }[] } };

        assert.equal(heldView.run.stopPending, false);
        assert.equal(heldView.run.punchLists[0]?.publication?.phase, 'decision');
        assert.equal(heldView.run.punchLists[0]?.publication?.C, pending1.C);

        // 3. Change gate-visible env var so submitGroupDisposition must rebuild & gate fresh candidate C', returning 409 + reconfirm: true.
        const prevEnv = process.env['LAD_ENV'];

        process.env['LAD_ENV'] = 'watch-reconfirm-test-v2';

        try {
            const watch = watchServer(root);
            const firstHttp = await httpPost(watch.handle, watch.token, '/api/continue', {
                deleteBranch: false,
                dispositions: {
                    requestId: 'req-watch-reconfirm-1',
                    run: pending1.run,
                    occurrence: pending1.occurrence,
                    revision: pending1.revision,
                    group: pending1.group,
                    decisions: pending1.subjects.map((subject) => ({ subject: subject.subject, choice: 'Accept', reason: '' })),
                },
            });

            assert.equal(firstHttp.status, 409);
            assert.equal(firstHttp.body['reconfirm'], true, 'HTTP /api/continue must signal reconfirm: true after rebuilding a verified candidate');
            assert.ok(typeof firstHttp.body['candidate'] === 'string' && firstHttp.body['candidate'].length >= 8);
            assert.match(String((firstHttp.body['lines'] as string[]).join('\n')), /All pre-merge checks passed on/);

            // 4. Confirming on the freshly verified candidate merges immediately and finishes the run!
            const pending2 = store.load().punchLists[0]!.pendingCritical!;
            const second = await submitGroupDisposition(root, {
                requestId: 'req-watch-reconfirm-2',
                run: pending2.run,
                occurrence: pending2.occurrence,
                revision: pending2.revision,
                group: pending2.group,
                decisions: pending2.subjects.map((subject) => ({ subject: subject.subject, choice: 'Accept', reason: '' })),
            });

            assert.equal(second.status, 200);
            assert.equal(second.ok, true);
            assert.equal(store.load().status, 'done');
            assert.equal(git(root, 'rev-parse', 'develop'), pending2.C);
        } finally {
            if (prevEnv === undefined) delete process.env['LAD_ENV'];
            else process.env['LAD_ENV'] = prevEnv;
        }
    });
});
