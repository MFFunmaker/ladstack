import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { beforeEach, describe, it } from 'node:test';
import { describeSettings, submit } from '../src/commands.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { claudeEnvironment } from '../src/drivers/claude.ts';
import { codexCommand } from '../src/drivers/codex.ts';
import type { Driver, TurnOutcome, TurnRequest } from '../src/drivers/driver.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { findProfile, resolveSettings, settingsProblems } from '../src/profiles.ts';
import { validatePunchListText } from '../src/punch-list.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { TaskResult } from '../src/result.ts';
import { drive, handleInbox, settingsOf } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState, TaskRun } from '../src/state.ts';
import { inboxRequest, linesFrom, runView, watchServer } from '../src/watch.ts';

function git(root: string, ...args: string[]): string {
    const outcome = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(outcome.status, 0, outcome.stderr);

    return outcome.stdout.trim();
}

function repository(): string {
    const root = mkdtempSync(join(tmpdir(), 'ladstack-steer-'));
    git(root, 'init', '--quiet', '--initial-branch=main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['test -f ladstack.json'], defaultProfile: 'anthropic-opus-5.5' }));
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Start the repository');
    git(root, 'branch', 'develop');
    git(root, 'switch', '--quiet', 'develop');

    return root;
}

function punchList(): PunchList {
    const task = { allowed: 'code' as const, steps: ['Do it.'], outcomes: ['It is done.'], checks: ['test -f ladstack.json'] };

    return {
        schemaVersion: 1,
        id: 'greeting',
        kind: 'feature',
        title: 'Greeting',
        goal: 'The repository greets its readers.',
        authority: [{ path: 'ladstack.json', governs: 'everything' }],
        tasks: [
            { ...task, id: 'write-greeting', title: 'Write the greeting', mode: 'FEATURE_IMPLEMENTATION', goal: 'hello.txt says hello.' },
            { ...task, id: 'write-farewell', title: 'Write the farewell', mode: 'FEATURE_IMPLEMENTATION', goal: 'bye.txt says goodbye.' },
            { ...task, id: 'review', title: 'Review', mode: 'REVIEW_AND_FIX', profile: 'openai-gpt-6-astra', goal: 'A second vendor reviewed the branch.' },
        ],
    };
}

/** The files these tests write, each covered, so that a scripted review passes the runner's coverage check. */
const testCoverage = ['hello.txt', 'bye.txt', 'GREETING.md', 'hello.test.txt', 'signed.txt', 'ladstack.json', 'package.json', 'test/R-1.mjs', 'test/names-the-reader.mjs', 'test/R-2.mjs', 'test/F-1.mjs'].map((path) => ({ path, units: ['the whole file'], checks: 'read it', result: 'clean' as const }));

/** A review, a post-review, and an audit list what they checked in each changed file; other tasks list nothing. */
const coverageFor = (mode: string): TaskResult['coverage'] => (mode === 'REVIEW_AND_FIX' || mode === 'POST_REVIEW' || mode === 'CLOSING_AUDIT' ? testCoverage : []);

function result(mode: string, overrides: Partial<TaskResult> = {}): TaskResult {
    return {
        status: 'done', summary: 'Did the task.', questions: [], guidanceUsed: [],
        steps: Array.from({ length: playbookStepCount(mode) }, (_, index) => ({ step: index + 1, status: 'done', evidence: 'Shown by the test.' })),
        findings: [], dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [], noChange: null, notes: [], noteReview: [], findingReview: [], coverage: coverageFor(mode), brief: [], story: [], requirementReview: [], walk: [{ step: 'The operator does the work.', verdict: 'holds', evidence: 'app/Work.php:1 does it.', finding: null }], handoff: null,
        ...overrides,
    };
}

type Turn = (request: TurnRequest) => unknown | Promise<unknown>;

/** A driver that plays scripted turns and records each request. A turn that returns a TurnOutcome is passed through unchanged. */
function scripted(turns: Turn[]): Driver & { requests: TurnRequest[] } {
    const requests: TurnRequest[] = [];

    return {
        canEnforceReadOnly: true,
        requests,
        async turn(request): Promise<TurnOutcome> {
            requests.push(request);
            const next = turns.shift();
            assert.ok(next !== undefined, 'the runner asked for more turns than the script has');
            const output = await next(request);

            return output !== null && typeof output === 'object' && 'sessionId' in output ? output as TurnOutcome : { sessionId: 'session-1', output, error: null };
        },
    };
}

function taskRun(id: string, profile: string): TaskRun {
    return {
        id, profile, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
    };
}

function start(root: string, drivers: RunContext['drivers']): { state: RunState; context: RunContext; lines: string[] } {
    const document = punchList();
    const file = join(mkdtempSync(join(tmpdir(), 'ladstack-list-')), 'greeting.json');
    const text = JSON.stringify(document);
    writeFileSync(file, text);

    const run: PunchListRun = {
        file, digest: createHash('sha256').update(text).digest('hex'), id: document.id, branch: `feature/${document.id}`, base: 'develop', after: 'hold', status: 'pending',
        tasks: document.tasks.map((task) => taskRun(task.id, task.profile ?? 'anthropic-opus-5.5')),
    };
    const runId = `test-${Date.now()}`;
    const store = new RunStore(root, runId);
    const state: RunState = { runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null, punchLists: [run] };
    const lines: string[] = [];

    store.save(state);

    return { state, lines, context: { root, config: loadRepositoryConfig(root), store, git: new Git(root), print: (line) => lines.push(line), interrupted: false, drivers, inboxIntervalMs: 5 } };
}

const commit = (request: TurnRequest, file: string): TaskResult => {
    writeFileSync(join(request.cwd, file), 'text\n');
    git(request.cwd, 'add', file);
    git(request.cwd, 'commit', '--quiet', '-m', `:sparkles: Write ${file}`);

    return result('FEATURE_IMPLEMENTATION');
};

const review = (): TaskResult => result('REVIEW_AND_FIX', { noChange: 'The review found nothing to fix.' });

describe('settings', () => {
    it('take each field from the first source that names it, and the effort from the profile when no source names one', () => {
        assert.deepEqual(resolveSettings([{ effort: 'max' }, { profile: 'anthropic-fable-5.2', effort: 'xhigh' }, { profile: 'anthropic-opus-5.5', subagentProfile: 'anthropic-opus-5.5' }]), {
            profile: 'anthropic-fable-5.2', effort: 'max', subagentProfile: 'anthropic-opus-5.5', subagentEffort: null,
        });
        assert.deepEqual(resolveSettings([{}, { profile: 'openai-gpt-6.2-astra' }]), { profile: 'openai-gpt-6.2-astra', effort: 'high', subagentProfile: null, subagentEffort: null });
        // null is a choice: the command line's "default" replaces the repository's subagent profile.
        assert.equal(resolveSettings([{ subagentProfile: null }, { profile: 'anthropic-fable-5.2', subagentProfile: 'anthropic-opus-5.5' }]).subagentProfile, null);
    });

    it('refuse an effort the model does not take, and list the efforts it takes', () => {
        const settings = { profile: 'anthropic-fable-5.2', effort: 'ultra', subagentProfile: null, subagentEffort: null };

        assert.deepEqual(settingsProblems(settings), ['effort "ultra" is not one that anthropic-fable-5.2 takes; its efforts are high, xhigh, max']);
        assert.deepEqual(settingsProblems({ ...settings, effort: 'max' }), []);
        assert.deepEqual(settingsProblems({ ...settings, profile: 'openai-gpt-6.2-astra' }), []);
        assert.match(settingsProblems({ ...settings, effort: 'medium' })[0] ?? '', /its efforts are high, xhigh, max/);
    });

    it('refuse what the runtime cannot give its subagents', () => {
        const claude = { profile: 'anthropic-fable-5.2', effort: 'high', subagentProfile: null, subagentEffort: null };
        const codex = { ...claude, profile: 'openai-gpt-6.2-astra' };

        assert.deepEqual(settingsProblems({ ...claude, subagentProfile: 'anthropic-opus-5.5' }), []);
        assert.match(settingsProblems({ ...claude, subagentProfile: 'openai-gpt-6.2-sol' })[0] ?? '', /runs on codex, but the main agent runs on claude; the profiles for claude are anthropic-opus-5\.5, anthropic-fable-5\.1, anthropic-fable-5\.2/);
        assert.deepEqual(settingsProblems({ ...claude, subagentEffort: 'max' }), ["subagents on claude take the main agent's effort, high; leave the subagent effort out"]);
        assert.deepEqual(settingsProblems({ ...claude, subagentEffort: 'high' }), []);
        assert.deepEqual(settingsProblems({ ...codex, subagentProfile: 'openai-gpt-6.2-sol', subagentEffort: 'xhigh' }), []);
        assert.match(settingsProblems({ ...codex, subagentProfile: 'openai-gpt-6.1-sol' })[0] ?? '', /has no confirmed model ID/);
    });

    it('reach each runtime in the form it reads', () => {
        const request: TurnRequest = {
            cwd: '/repo', message: '', sessionId: null, profile: findProfile('openai-gpt-6.2-astra')!, effort: 'xhigh', subagentModel: 'gpt-6.2-sol', subagentEffort: 'high',
            schema: {}, readDirectories: [], writableDirectories: [], caps: { memoryMax: '24G', cpuQuota: '1600%' }, feed: () => {}, transcript: () => {},
        };
        const codex = codexCommand(request, '/tmp/schema.json');

        assert.ok(codex.includes('model_reasoning_effort="xhigh"'));
        assert.ok(codex.includes('agents.default_subagent_model="gpt-6.2-sol"'));
        assert.ok(codex.includes('agents.default_subagent_reasoning_effort="high"'));
        assert.ok(!codexCommand({ ...request, subagentModel: null, subagentEffort: null }, '/tmp/schema.json').some((part) => part.startsWith('agents.')));
        assert.deepEqual(claudeEnvironment({ effort: 'max', subagentModel: 'claude-opus-5-5' }), { CLAUDE_CODE_EFFORT_LEVEL: 'max', CLAUDE_CODE_SUBAGENT_MODEL: 'claude-opus-5-5', CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' });
        assert.deepEqual(claudeEnvironment({ effort: 'high', subagentModel: null }), { CLAUDE_CODE_EFFORT_LEVEL: 'high' });
    });

    it('are checked when a punch list is validated, with the command line between the task and the defaults', () => {
        const document = punchList();
        const errors = (list: PunchList, commandLine = {}): string[] => validatePunchListText(JSON.stringify(list), { defaultProfile: 'anthropic-opus-5.5', commandLine }).findings
            .filter((finding) => finding.severity === 'error').map((finding) => `${finding.where}: ${finding.message}`);

        assert.deepEqual(errors(document), []);
        assert.deepEqual(errors(document, { effort: 'xhigh' }), []);
        assert.match(errors({ ...document, defaults: { effort: 'ultra' } }).join('\n'), /write-greeting.*effort "ultra" is not one that anthropic-opus-5\.5 takes/);
        // The command line names the builders' profile, and the review keeps its own, so both are from one vendor.
        assert.match(errors(document, { profile: 'openai-gpt-6.2-sol' }).join('\n'), /is from openai, like .*a second vendor reviews the work/);
        assert.equal(describeSettings({ profile: 'anthropic-fable-5.2', effort: 'xhigh', subagentProfile: 'anthropic-opus-5.5', subagentEffort: null }), 'anthropic-fable-5.2 at xhigh, subagents on anthropic-opus-5.5');
    });
});

describe('requests to a run', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'ladstack-state-'));
    });

    it('rejects inbox settings requests that would give a generated repair verifier the same vendor as its repair job (AU-53)', () => {
        const root = repository();
        const { state, context } = start(root, {});

        state.punchLists[0]!.tasks.push(
            { ...taskRun('repair-abc', 'anthropic-opus-5.5'), repairJobId: 'abc', repairSubjects: [] },
            { ...taskRun('repair-abc-audit', 'openai-gpt-6.2-astra'), repairVerifyOf: 'abc' },
        );
        context.store.save(state);

        // Attempt to change the pending generated verifier to Anthropic (matching its repairer's vendor) -> MUST be rejected!
        context.store.send({ kind: 'set', task: 'repair-abc-audit', settings: { profile: 'anthropic-fable-5.2' } });
        handleInbox(state, context);

        const verifyTask = state.punchLists[0]!.tasks.find((t) => t.id === 'repair-abc-audit')!;
        const rejected = context.store.events().filter((e) => e['type'] === 'settings.rejected');

        assert.equal(verifyTask.profile, 'openai-gpt-6.2-astra', 'verifier must keep its independent vendor profile');
        assert.equal(rejected.length, 1);
        assert.match(String(rejected[0]?.['reason'] ?? ''), /same vendor/i);

        // Changing the verifier to a DIFFERENT independent vendor (Google) succeeds cleanly!
        context.store.send({ kind: 'set', task: 'repair-abc-audit', settings: { profile: 'google-gemini-4-neon' } });
        handleInbox(state, context);
        assert.equal(verifyTask.profile, 'google-gemini-4-neon');
    });

    it('records the process that drives the run only while it drives', async () => {
        const root = repository();
        let during: number | null = null;
        const { state, context } = start(root, {
            claude: scripted([(request) => {
                during = context.store.runnerPid();

                return commit(request, 'hello.txt');
            }, (request) => commit(request, 'bye.txt')]),
            codex: scripted([review]),
        });

        await drive(state, context);

        assert.equal(state.status, 'held', state.reason ?? '');
        assert.equal(during, process.pid);
        assert.equal(context.store.runnerPid(), null);
    });

    it('gives the agent a message that arrived before its turn, after the task', async () => {
        const root = repository();
        const claude = scripted([(request) => commit(request, 'hello.txt'), (request) => commit(request, 'bye.txt')]);
        const { state, context } = start(root, { claude, codex: scripted([review]) });

        context.store.send({ kind: 'steer', text: 'Write the greeting in French.', now: false });
        await drive(state, context);

        assert.match(claude.requests[0]?.message ?? '', /ENTRYPOINT\.md[\s\S]*The user sent you this message while you work on the task\.[\s\S]*Write the greeting in French\./);
        assert.doesNotMatch(claude.requests[1]?.message ?? '', /French/);
        assert.equal(claude.requests.length, 2);
    });

    it('passes a message to a turn that is running when the runtime can take one', async () => {
        const root = repository();
        const received: string[] = [];
        const claude = scripted([async (request) => {
            request.onLive?.((text) => {
                received.push(text);
                request.delivered?.(text);
            });
            context.store.send({ kind: 'steer', text: 'Use a capital H.', now: false });

            while (received.length === 0) await delay(5);

            return commit(request, 'hello.txt');
        }, (request) => commit(request, 'bye.txt')]);
        const { state, context } = start(root, { claude, codex: scripted([review]) });

        await drive(state, context);

        assert.equal(state.status, 'held', state.reason ?? '');
        assert.match(received[0] ?? '', /Use a capital H\./);
        // The agent received it during the turn, so no turn repeats it.
        assert.equal(claude.requests.length, 2);
        assert.deepEqual(context.store.events().filter((event) => String(event['type']).startsWith('steer')).map((event) => event['type']), ['steer', 'steer.delivered']);
    });

    it('sends a message in a new turn, before it checks the result, when the runtime cannot take one during a turn', async () => {
        const root = repository();
        const claude = scripted([async (request) => {
            context.store.send({ kind: 'steer', text: 'Also greet in Spanish.', now: false });
            await delay(40);

            // No commit: the checks would fail if the runner ran them on this result.
            return result('FEATURE_IMPLEMENTATION');
        }, (request) => commit(request, 'hello.txt'), (request) => commit(request, 'bye.txt')]);
        const { state, context } = start(root, { claude, codex: scripted([review]) });

        await drive(state, context);

        assert.equal(state.status, 'held', state.reason ?? '');
        assert.match(claude.requests[1]?.message ?? '', /^The user sent you this message[\s\S]*Also greet in Spanish\./);
        assert.equal(state.punchLists[0]?.tasks[0]?.rounds, 0);
    });

    it('stops a turn to deliver a message marked now, and continues the session with it', async () => {
        const root = repository();
        const claude = scripted([async (request) => {
            context.store.send({ kind: 'steer', text: 'Stop. The file is named hello.txt.', now: true });

            while (request.signal?.aborted !== true) await delay(5);

            return { sessionId: 'session-1', output: null, error: 'the runtime exited 143' };
        }, (request) => commit(request, 'hello.txt'), (request) => commit(request, 'bye.txt')]);
        const { state, context } = start(root, { claude, codex: scripted([review]) });

        await drive(state, context);

        assert.equal(state.status, 'held', state.reason ?? '');
        assert.match(claude.requests[1]?.message ?? '', /^The runner stopped your last turn[\s\S]*did not finish[\s\S]*The file is named hello\.txt\./);
        assert.equal(claude.requests[1]?.sessionId, 'session-1');
    });

    it('changes the settings of a task that has not started, and refuses a change that cannot run', async () => {
        const root = repository();
        const claude = scripted([(request) => {
            context.store.send({ kind: 'set', task: 'write-farewell', settings: { profile: 'anthropic-fable-5.2', effort: 'max', subagentProfile: 'anthropic-opus-5.5' } });
            context.store.send({ kind: 'set', task: 'write-greeting', settings: { profile: 'anthropic-fable-5.2' } });
            context.store.send({ kind: 'set', task: 'write-farewell', settings: { effort: 'ultra' } });
            context.store.send({ kind: 'set', task: 'review', settings: { profile: 'anthropic-opus-5.5' } });

            return commit(request, 'hello.txt');
        }, (request) => commit(request, 'bye.txt')]);
        const { state, context, lines } = start(root, { claude, codex: scripted([review]) });

        await drive(state, context);

        assert.equal(state.status, 'held', state.reason ?? '');
        assert.deepEqual([claude.requests[0]?.profile.id, claude.requests[0]?.effort, claude.requests[0]?.subagentModel], ['anthropic-opus-5.5', 'high', null]);
        assert.deepEqual([claude.requests[1]?.profile.id, claude.requests[1]?.effort, claude.requests[1]?.subagentModel], ['anthropic-fable-5.2', 'max', 'claude-opus-5-5']);
        assert.match(claude.requests[1]?.message ?? '', /The user chose what your subagents use: the model of profile `anthropic-opus-5\.5`\./);

        const rejected = lines.filter((line) => line.includes('settings not changed')).join('\n');

        assert.match(rejected, /write-greeting has started, so its session keeps its model/);
        assert.match(rejected, /effort "ultra" is not one that anthropic-fable-5\.2 takes; its efforts are high, xhigh, max/);
        assert.match(rejected, /the closing review, review, would run on anthropic-opus-5\.5, which is from anthropic/);
    });

    it('stops before the next turn when asked, and resumes from there', async () => {
        const root = repository();
        const claude = scripted([(request) => {
            context.store.send({ kind: 'stop' });

            return commit(request, 'hello.txt');
        }, (request) => commit(request, 'bye.txt')]);
        const { state, context } = start(root, { claude, codex: scripted([review]) });

        await drive(state, context);

        assert.equal(state.status, 'stopped');
        assert.match(state.reason ?? '', /stopped at your request before a turn of write-farewell/);
        assert.equal(state.punchLists[0]?.tasks[0]?.status, 'done');
        // The next task has not begun: it keeps no start commit from before the stop, so what changes while the run is stopped is not its work.
        assert.deepEqual([state.punchLists[0]?.tasks[1]?.status, state.punchLists[0]?.tasks[1]?.startCommit], ['pending', null]);

        context.stopRequested = false;
        await drive(state, context);

        assert.equal(state.status, 'held', state.reason ?? '');
    });

    it('handles a request at once when no process drives the run', () => {
        const root = repository();
        const { state, context } = start(root, {});

        state.status = 'stopped';
        context.store.save(state);

        const changed = submit(root, { kind: 'set', task: null, settings: { effort: 'xhigh' } });

        assert.equal(changed.exitCode, 0, changed.lines.join('\n'));
        assert.deepEqual(context.store.load().punchLists[0]?.tasks.map((task) => settingsOf(task).effort), ['xhigh', 'xhigh', 'xhigh']);

        const refused = submit(root, { kind: 'set', task: 'review', settings: { effort: 'low' } });

        assert.equal(refused.exitCode, 1);
        assert.match(refused.lines.join('\n'), /its efforts are high, xhigh, max, ultra/);

        // A new model for every task that has not started leaves the closing review on its own model, so a second vendor still reviews.
        const reviewProfile = settingsOf(context.store.load().punchLists[0]!.tasks[2]!).profile;
        const builders = submit(root, { kind: 'set', task: null, settings: { profile: 'anthropic-fable-5.2' } });

        assert.equal(builders.exitCode, 0, builders.lines.join('\n'));
        assert.deepEqual(context.store.load().punchLists[0]?.tasks.map((task) => settingsOf(task).profile), ['anthropic-fable-5.2', 'anthropic-fable-5.2', reviewProfile]);
        assert.match(builders.lines.join('\n'), /review keeps its settings: it is a review/);

        const message = submit(root, { kind: 'steer', text: 'Keep the old name.', now: false });

        assert.match(message.lines.join('\n'), /lad resume sends the message to the agent/);
        assert.match(context.store.load().punchLists[0]?.tasks[0]?.steers?.[0] ?? '', /Keep the old name\./);
        assert.deepEqual(handleInbox(context.store.load(), context), []);
    });
});

describe('the watch page', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'ladstack-state-'));
    });

    it('reads only complete lines, from where it stopped', () => {
        const path = join(mkdtempSync(join(tmpdir(), 'ladstack-lines-')), 'events.jsonl');

        assert.deepEqual(linesFrom(path, 0), { lines: [], offset: 0 });
        writeFileSync(path, '{"a":1}\n{"b":');
        assert.deepEqual(linesFrom(path, 0), { lines: ['{"a":1}'], offset: 8 });
        writeFileSync(path, '{"a":1}\n{"b":2}\n');
        assert.deepEqual(linesFrom(path, 8), { lines: ['{"b":2}'], offset: 16 });
        assert.deepEqual(linesFrom(path, 16), { lines: [], offset: 16 });
    });

    it('turns a request from the page into an inbox request, or says what is wrong', () => {
        assert.deepEqual(inboxRequest({ kind: 'steer', text: ' Use tabs. ', now: true }), { kind: 'steer', text: 'Use tabs.', now: true });
        assert.equal(inboxRequest({ kind: 'steer', text: ' ' }), 'The message is empty.');
        assert.deepEqual(inboxRequest({ kind: 'set', task: 'review', settings: { effort: 'max', subagentProfile: null, other: 1 } }), { kind: 'set', task: 'review', settings: { effort: 'max', subagentProfile: null } });
        assert.equal(inboxRequest({ kind: 'set', settings: {} }), 'No setting was chosen.');
        assert.equal(inboxRequest({ kind: 'delete' }), 'The request has no known kind.');
    });

    it('shows the run, each task with its settings, and the choices for each setting', () => {
        const root = repository();
        const { state, context } = start(root, {});

        state.punchLists[0]!.tasks[1]!.effort = 'max';
        context.store.save(state);

        const view = runView(root) as { run: { driven: boolean; punchLists: { tasks: Record<string, unknown>[] }[] }; profiles: Record<string, unknown>[] };
        const fable = view.profiles.find((profile) => profile['id'] === 'anthropic-fable-5.2');

        assert.equal(view.run.driven, false);
        assert.deepEqual(view.run.punchLists[0]?.tasks.map((task) => [task['id'], task['title'], task['effort']]), [
            ['write-greeting', 'Write the greeting', 'high'], ['write-farewell', 'Write the farewell', 'max'], ['review', 'Review', 'high'],
        ]);
        assert.equal(fable?.['model'], findProfile('anthropic-fable-5.2')!.model);
        assert.deepEqual(fable?.['efforts'], ['high', 'xhigh', 'max']);
        assert.deepEqual(fable?.['subagentProfiles'], ['anthropic-opus-5.5', 'anthropic-fable-5.1', 'anthropic-fable-5.2']);
        assert.equal(fable?.['subagentEffort'], false);
    });

    it('accepts a change only from its own page, at this machine', async () => {
        const root = repository();
        const { state, context } = start(root, {});

        state.status = 'stopped';
        context.store.save(state);

        const { handle, token } = watchServer(root);
        const server = createServer(handle);

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

        try {
            const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            const post = (headers: Record<string, string>): Promise<Response> => fetch(`${base}/api/request`, {
                method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ kind: 'set', task: null, settings: { effort: 'xhigh' } }),
            });

            assert.equal((await post({})).status, 403);
            assert.equal((await post({ 'x-lad-token': 'wrong' })).status, 403);
            assert.equal(settingsOf(context.store.load().punchLists[0]!.tasks[0]!).effort, 'high');

            const accepted = await post({ 'x-lad-token': token });

            assert.equal(accepted.status, 200, JSON.stringify(await accepted.clone().json()));
            assert.equal(settingsOf(context.store.load().punchLists[0]!.tasks[0]!).effort, 'xhigh');
            // fetch sets the Host header itself, so this request, with the name of another site, uses the http module.
            const otherHost = await new Promise<number>((resolve) => {
                get(`${base}/api/view`, { headers: { host: 'evil.example' } }, (response) => {
                    response.resume();
                    resolve(response.statusCode ?? 0);
                });
            });

            assert.equal(otherHost, 403);
            assert.equal(((await (await fetch(`${base}/api/view`)).json()) as { run: { id: string } }).run.id, state.runId);

            // The page's typefaces come from one folder; a name with a path in it finds nothing.
            const typeface = await fetch(`${base}/fonts/fraunces.woff2`);

            assert.equal(typeface.status, 200);
            assert.equal(typeface.headers.get('content-type'), 'font/woff2');
            assert.equal((await fetch(`${base}/fonts/unknown.woff2`)).status, 404);
            assert.equal((await fetch(`${base}/fonts/..%2Fwatch.html`)).status, 404);

            // Local Three.js ESM bundles for the 3D ridgeline chart are strictly allowlisted.
            const threeModule = await fetch(`${base}/vendor/three.module.js`);

            assert.equal(threeModule.status, 200);
            assert.equal(threeModule.headers.get('content-type'), 'text/javascript; charset=utf-8');
            assert.equal((await fetch(`${base}/vendor/three.core.js`)).status, 200);
            assert.equal((await fetch(`${base}/vendor/three.cjs`)).status, 404);
            assert.equal((await fetch(`${base}/vendor/..%2Fpackage.json`)).status, 404);
        } finally {
            server.closeAllConnections();
            server.close();
        }

        assert.ok(existsSync(join(context.store.directory, 'inbox.jsonl')));
    });
});
