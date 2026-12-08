import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Caps } from '../src/config.ts';
import { claudeDriver, claudeProjectKey, migrateReadOnlyClaudeSession, prepareReadOnlyClaudeConfigDir } from '../src/drivers/claude.ts';
import type { Driver } from '../src/drivers/driver.ts';
import { bwrapReadOnlyWorks } from '../src/exec.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { findProfile } from '../src/profiles.ts';
import { answerMessage } from '../src/prompt.ts';
import type { PunchList } from '../src/punch-list.ts';
import type { TaskResult } from '../src/result.ts';
import { drive, isMissingSessionError } from '../src/run.ts';
import type { RunContext } from '../src/run.ts';
import { RunStore } from '../src/state.ts';
import type { PunchListRun, RunState, TaskRun } from '../src/state.ts';

const caps: Caps = { memoryMax: '2G', cpuQuota: '200%' };

function git(root: string, ...args: string[]): string {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });

    assert.equal(res.status, 0, res.stderr);

    return res.stdout.trim();
}

function createRepo(): string {
    const root = mkdtempSync(join(tmpdir(), 'lad-claude-ro-repo-'));

    git(root, 'init', '--quiet', '--initial-branch=main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['test -f ladstack.json'], defaultProfile: 'anthropic-opus-5.5' }));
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

function baseReadOnlyResult(overrides: Partial<TaskResult> = {}): TaskResult {
    return {
        status: 'done',
        summary: 'Read-only check finished.',
        questions: [],
        guidanceUsed: [],
        steps: Array.from({ length: playbookStepCount('FEATURE_HARDENING') }, (_, i) => ({ step: i + 1, status: 'done' as const, evidence: 'Checked.' })),
        findings: [],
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
        walk: [{ step: 'Verified state.', verdict: 'holds', evidence: 'ladstack.json:1', finding: null }],
        handoff: null,
        ...overrides,
    };
}

describe('Read-only Claude Code session persistence, deterministic cwd, and stale-session recovery', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'lad-claude-ro-state-'));
    });

    it('runs read-only Claude turns inside bwrap with isolated persistent CLAUDE_CONFIG_DIR, stripped host tmpdir, and cross-cwd session migration', async (t) => {
        if (!bwrapReadOnlyWorks()) {
            t.skip('bwrap read-only mount namespace is unavailable in this environment');

            return;
        }

        const root = mkdtempSync(join(tmpdir(), 'ladstack-claude-ro-'));
        const sourceDir1 = join(root, 'source-1');
        const sourceDir2 = join(root, 'source-2');
        const scratch1 = join(root, 'scratch-1');
        const scratch2 = join(root, 'scratch-2');
        const scratch3 = join(root, 'scratch-3');
        const runtimeStateDir = join(root, 'readonly-state');
        const hostClaudeDir = join(root, 'host-claude');
        const hostHomeDir = join(root, 'host-home');
        const fakeClaude = join(root, 'fake-claude.mjs');

        for (const dir of [sourceDir1, sourceDir2, scratch1, scratch2, scratch3, runtimeStateDir, hostClaudeDir, hostHomeDir]) {
            mkdirSync(dir, { recursive: true });
        }

        writeFileSync(join(hostClaudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'seeded-token-v1' } }));
        writeFileSync(join(hostClaudeDir, 'settings.json'), JSON.stringify({
            env: { CLAUDE_CODE_TMPDIR: '/nonexistent/ro/tmp', KEEP_ME: '1' },
            hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/bin/true' }] }] },
        }));
        writeFileSync(join(hostHomeDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));

        // Pre-verify helper behavior directly with custom host home.
        const seededDir = prepareReadOnlyClaudeConfigDir(join(runtimeStateDir, 'claude-config'), hostClaudeDir, hostHomeDir);
        const seededSettings = JSON.parse(readFileSync(join(seededDir, 'settings.json'), 'utf8')) as { env?: Record<string, unknown>; hooks?: unknown };

        assert.equal(seededSettings.env?.['CLAUDE_CODE_TMPDIR'], undefined, 'host CLAUDE_CODE_TMPDIR must be stripped from isolated settings.json');
        assert.equal(seededSettings.env?.['KEEP_ME'], '1', 'unrelated settings.json env keys must be preserved');
        assert.ok(seededSettings.hooks !== undefined, 'hooks must be preserved');
        assert.equal(existsSync(join(seededDir, '.claude.json')), true, '.claude.json must be seeded from host home');

        // Fake Claude CLI that enforces Claude Code's exact cwd-keyed `--resume` lookup inside `$CLAUDE_CONFIG_DIR/projects/<encoded-cwd>/<sessionId>.jsonl`.
        writeFileSync(fakeClaude, `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const resumeIdx = args.indexOf('--resume');
const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const addDirs = args.flatMap((v, i) => (v === '--add-dir' ? [args[i + 1]] : []));
const cfgDir = process.env.CLAUDE_CONFIG_DIR ?? '';
const tmpDir = process.env.CLAUDE_CODE_TMPDIR ?? '';
const projectKey = process.cwd().replace(/[^A-Za-z0-9-]/g, '-');
const projectDir = join(cfgDir, 'projects', projectKey);
const sessionId = resumeId ?? 'sess-ro-claude-1';
const sessionFile = join(projectDir, sessionId + '.jsonl');

if (resumeId !== null && !existsSync(sessionFile)) {
    process.stderr.write('No conversation found with session ID: ' + resumeId + '\\n');
    process.exit(1);
}

mkdirSync(projectDir, { recursive: true });
mkdirSync(join(cfgDir, 'session-env', sessionId), { recursive: true });
const hadPriorSession = existsSync(sessionFile);
writeFileSync(sessionFile, '{"turn":' + (hadPriorSession ? 2 : 1) + '}\\n');
mkdirSync(join(projectDir, sessionId), { recursive: true });
writeFileSync(join(projectDir, sessionId, 'subagent.jsonl'), '{"ok":true}\\n');

let hostWrite = 'ok';
try { writeFileSync(${JSON.stringify(join(hostClaudeDir, 'tampered.txt'))}, 'x'); } catch (e) { hostWrite = e.code; }
let tmpWrite = 'ok';
try { writeFileSync(join(tmpDir, 'probe.tmp'), 'ok'); } catch (e) { tmpWrite = e.code; }

const authSeeded = existsSync(join(cfgDir, '.credentials.json')) && readFileSync(join(cfgDir, '.credentials.json'), 'utf8').includes('seeded-token');
const payload = {
    authSeeded,
    hadPriorSession,
    hostWrite,
    tmpWrite,
    configExposedAsAddDir: addDirs.includes(cfgDir),
};
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, structured_output: payload, num_turns: 1, duration_ms: 10, usage: { input_tokens: 5, output_tokens: 5 } }));
`);
        chmodSync(fakeClaude, 0o755);

        const prevClaudeCfg = process.env['CLAUDE_CONFIG_DIR'];

        process.env['CLAUDE_CONFIG_DIR'] = hostClaudeDir;

        try {
            const turn1 = await claudeDriver.turn({
                program: fakeClaude,
                cwd: sourceDir1,
                message: 'turn 1',
                sessionId: null,
                profile: findProfile('anthropic-opus-5.5')!,
                effort: 'high',
                subagentModel: null,
                subagentEffort: null,
                schema: { type: 'object', properties: {}, additionalProperties: true },
                allowed: 'read-only',
                readOnly: true,
                readDirectories: [root],
                writableDirectories: [scratch1],
                scratchDirectory: scratch1,
                runtimeStateDirectory: runtimeStateDir,
                caps,
                feed: () => {},
                transcript: () => {},
            });

            assert.equal(turn1.error, null, turn1.error ?? '');
            assert.equal(turn1.sessionId, 'sess-ro-claude-1');
            assert.deepEqual(turn1.output, {
                authSeeded: true,
                hadPriorSession: false,
                hostWrite: 'EROFS',
                tmpWrite: 'ok',
                configExposedAsAddDir: false,
            });

            // Turn 2: brand-new scratch dir, same cwd -> finds persisted session natively inside runtimeStateDirectory/claude-config.
            const turn2 = await claudeDriver.turn({
                program: fakeClaude,
                cwd: sourceDir1,
                message: 'turn 2',
                sessionId: turn1.sessionId,
                profile: findProfile('anthropic-opus-5.5')!,
                effort: 'high',
                subagentModel: null,
                subagentEffort: null,
                schema: { type: 'object', properties: {}, additionalProperties: true },
                allowed: 'read-only',
                readOnly: true,
                readDirectories: [root],
                writableDirectories: [scratch2],
                scratchDirectory: scratch2,
                runtimeStateDirectory: runtimeStateDir,
                caps,
                feed: () => {},
                transcript: () => {},
            });

            assert.equal(turn2.error, null, turn2.error ?? '');
            assert.deepEqual(turn2.output, {
                authSeeded: true,
                hadPriorSession: true,
                hostWrite: 'EROFS',
                tmpWrite: 'ok',
                configExposedAsAddDir: false,
            });

            // Turn 3: different cwd -> migrateReadOnlyClaudeSession copies the task's session file + subdir to the new project key.
            const turn3 = await claudeDriver.turn({
                program: fakeClaude,
                cwd: sourceDir2,
                message: 'turn 3',
                sessionId: turn2.sessionId,
                profile: findProfile('anthropic-opus-5.5')!,
                effort: 'high',
                subagentModel: null,
                subagentEffort: null,
                schema: { type: 'object', properties: {}, additionalProperties: true },
                allowed: 'read-only',
                readOnly: true,
                readDirectories: [root],
                writableDirectories: [scratch3],
                scratchDirectory: scratch3,
                runtimeStateDirectory: runtimeStateDir,
                caps,
                feed: () => {},
                transcript: () => {},
            });

            assert.equal(turn3.error, null, turn3.error ?? '');
            assert.deepEqual(turn3.output, {
                authSeeded: true,
                hadPriorSession: true,
                hostWrite: 'EROFS',
                tmpWrite: 'ok',
                configExposedAsAddDir: false,
            });
            assert.equal(existsSync(join(seededDir, 'projects', claudeProjectKey(sourceDir2), 'sess-ro-claude-1', 'subagent.jsonl')), true);
            assert.equal(existsSync(join(hostClaudeDir, 'tampered.txt')), false);
            assert.equal(migrateReadOnlyClaudeSession(seededDir, sourceDir2, 'nonexistent-id'), false);
        } finally {
            if (prevClaudeCfg === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
            else process.env['CLAUDE_CONFIG_DIR'] = prevClaudeCfg;
        }
    });

    it('keeps read-only snapshot cwd deterministic across needs_input -> answer turns and automatically recovers from an unavailable session ID', async () => {
        assert.equal(isMissingSessionError('Claude Code exited 1 without a result: No conversation found with session ID: abc-123'), true);
        assert.equal(isMissingSessionError('Codex exited 1: thread abc not found'), true);
        assert.equal(isMissingSessionError('Claude Code exited 1 without a result: rate limit exceeded'), false);

        const root = createRepo();
        const listFile = join(mkdtempSync(join(tmpdir(), 'lad-ro-answer-list-')), 'readiness.json');
        const punchList: PunchList = {
            schemaVersion: 1,
            id: 'ro-readiness',
            kind: 'chore',
            after: 'hold',
            title: 'Read-only readiness check',
            goal: 'Verify readiness.',
            authority: [{ path: 'ladstack.json', governs: 'all' }],
            tasks: [{
                id: 'readiness',
                title: 'Readiness check',
                mode: 'FEATURE_HARDENING',
                goal: 'Verify prerequisites.',
                allowed: 'read-only',
                steps: ['Check prerequisites.'],
                outcomes: ['Readiness determined.'],
            }],
        } as PunchList;
        const listText = JSON.stringify(punchList);

        writeFileSync(listFile, listText);

        const run: PunchListRun = {
            file: listFile,
            digest: createHash('sha256').update(listText).digest('hex'),
            id: 'ro-readiness',
            occurrence: 0,
            branch: 'develop',
            base: 'develop',
            after: 'hold',
            status: 'pending',
            tasks: [makeTask('readiness')],
        };
        const store = RunStore.reserve(root);
        const state: RunState = {
            runId: store.runId,
            repository: root,
            createdAt: new Date().toISOString(),
            status: 'running',
            reason: null,
            punchLists: [run],
        };

        const seenTurns: { cwd: string; sessionId: string | null; message: string }[] = [];
        let callCount = 0;

        const mockClaude: Driver = {
            canEnforceReadOnly: true,
            async turn(request) {
                callCount += 1;
                seenTurns.push({ cwd: request.cwd, sessionId: request.sessionId, message: request.message });

                if (callCount === 1) {
                    return {
                        sessionId: 'lost-session-001',
                        output: baseReadOnlyResult({
                            status: 'needs_input',
                            summary: 'Prerequisite Q22 is missing.',
                            questions: [{ question: 'How should we proceed?', options: ['Wait', 'Probe'], recommendation: 'Wait', recommended: 0, kind: 'blocking' }],
                        }),
                        error: null,
                    };
                }

                if (callCount === 2) {
                    // Simulate a dead/unresumable session ID from a pre-fix turn or pruned local history.
                    return {
                        sessionId: request.sessionId,
                        output: null,
                        error: `Claude Code exited 1 without a result: No conversation found with session ID: ${request.sessionId}`,
                    };
                }

                // Turn 3: fresh session automatically restarted by runner with full original prompt + Turn 1 summary + operator answer!
                return {
                    sessionId: 'fresh-session-002',
                    output: baseReadOnlyResult({ summary: 'Continued cleanly in fresh session.' }),
                    error: null,
                };
            },
        };

        const context: RunContext = {
            root,
            config: loadRepositoryConfig(root),
            store,
            git: new Git(root),
            print: () => undefined,
            interrupted: false,
            drivers: { claude: mockClaude },
        };

        // Turn 1 halts on needs_input.
        await drive(state, context);
        assert.equal(state.status, 'needs_input');
        assert.equal(run.tasks[0]!.sessionId, 'lost-session-001');

        // Simulate `lad answer` with a custom operator response.
        const customAnswer = 'Use the staging fixture and confirm the contract.';

        run.tasks[0]!.answers = [{ questions: ['How should we proceed?'], answer: customAnswer }];
        run.tasks[0]!.questions = [];
        run.tasks[0]!.status = 'running';
        run.tasks[0]!.nextMessage = answerMessage(['How should we proceed?'], customAnswer, false);
        state.status = 'running';
        state.reason = null;
        store.save(state);

        // Resume: Turn 2 hits missing session -> automatically retries once in fresh session (Turn 3) -> completes!
        await drive(state, context);
        assert.equal(state.status, 'done');
        assert.equal(run.tasks[0]!.status, 'done');
        assert.equal(run.tasks[0]!.sessionId, 'fresh-session-002');
        assert.equal(seenTurns.length, 3);

        // Deterministic per-task read-only cwd across every single turn!
        assert.equal(seenTurns[0]!.cwd, seenTurns[1]!.cwd, 'Turn 1 and Turn 2 must share the exact same read-only snapshot cwd');
        assert.equal(seenTurns[1]!.cwd, seenTurns[2]!.cwd, 'Turn 2 and recovered Turn 3 must share the exact same read-only snapshot cwd');
        assert.equal(existsSync(seenTurns[0]!.cwd), false, 'read-only snapshot must be cleaned up after completion');

        // Turn 2 attempted to resume Turn 1's session; Turn 3 reset sessionId and carried prior summary + operator answer.
        assert.equal(seenTurns[1]!.sessionId, 'lost-session-001');
        assert.equal(seenTurns[2]!.sessionId, null);
        assert.match(seenTurns[2]!.message, /Continuation in a fresh session/);
        assert.match(seenTurns[2]!.message, /Prerequisite Q22 is missing\./);
        assert.match(seenTurns[2]!.message, /Use the staging fixture and confirm the contract\./);
        assert.ok(store.events().some((event) => event['type'] === 'session.restarted' && event['previousSessionId'] === 'lost-session-001'));
    });
});
