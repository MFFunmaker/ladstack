import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { readBenchFile, runBenchCase, scoreFindings } from '../src/bench.ts';
import type { BenchDefect } from '../src/bench.ts';
import { coverageProblems } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import type { Driver, TurnRequest } from '../src/drivers/driver.ts';
import { Git } from '../src/git.ts';
import { playbookStepCount } from '../src/guidance.ts';
import { findingOrigins, locationRefs, originChain, reviewedRange } from '../src/origins.ts';
import { tailSection } from '../src/prompt.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard, renderScorecard } from '../src/report.ts';
import type { ReviewFinding, TaskResult } from '../src/result.ts';
import { repositoryStateDirectory, RunStore } from '../src/state.ts';
import type { PunchListRun, RunState, TaskRun } from '../src/state.ts';

function git(root: string, ...args: string[]): string {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);

    return result.stdout.trim();
}

function repository(): string {
    const root = mkdtempSync(join(tmpdir(), 'ladstack-audit-'));
    git(root, 'init', '--quiet', '--initial-branch=develop');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'ladstack.json'), JSON.stringify({ gate: ['test -f ladstack.json'], defaultProfile: 'anthropic-opus-5.5' }));
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', ':tada: Start the repository');

    return root;
}

function commitFile(root: string, path: string, lines: string[], subject: string): string {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), `${lines.join('\n')}\n`);
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', subject);

    return git(root, 'rev-parse', 'HEAD');
}

function finding(id: string, location: string, overrides: Partial<ReviewFinding> = {}): ReviewFinding {
    return {
        id, lens: 'EXECUTION_PATH', severity: 'high', conditions: 'A manager saves the edit.', likelihood: 'routine', confidence: 'confirmed',
        title: 'A save gives the wrong total.', affects: 'A reader sees the wrong greeting.', trigger: 'A reader opens the page.', location, fixed: false, proofTest: null, ...overrides,
    };
}

function result(mode: string, overrides: Partial<TaskResult> = {}): TaskResult {
    return {
        status: 'done', summary: 'Done.', questions: [], guidanceUsed: [],
        steps: Array.from({ length: playbookStepCount(mode) }, (_, index) => ({ step: index + 1, status: 'done', evidence: 'Checked.' })),
        findings: [], dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [], noChange: null, notes: [],
        noteReview: [], findingReview: [], coverage: [], brief: [], story: [], requirementReview: [], walk: [{ step: 'The operator does the work.', verdict: 'holds', evidence: 'app/Work.php:1 does it.', finding: null }], handoff: null, ...overrides,
    };
}

function taskRun(id: string, overrides: Partial<TaskRun> = {}): TaskRun {
    return {
        id, profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's', startCommit: null, endCommit: null, rounds: 0, turns: 1, result: null,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false, ...overrides,
    };
}

/** A punch list that builds, has a closing review, then one audit pair. */
function tailList(): PunchList {
    return {
        schemaVersion: 1, id: 'rules', kind: 'feature', title: 'Rules', goal: 'The rules count hours.', authority: [],
        tasks: [
            { id: 'build', title: 'Build', mode: 'FEATURE_IMPLEMENTATION', allowed: 'code', goal: 'Build.', steps: ['Build.'], outcomes: ['Built.'] },
            { id: 'review', title: 'Review', mode: 'REVIEW_AND_FIX', allowed: 'code', goal: 'Review.', steps: ['Review.'], outcomes: ['Reviewed.'] },
            { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', allowed: 'read-only', goal: 'Audit.', steps: ['Audit.'], outcomes: ['Audited.'] },
            { id: 'remediation', title: 'Fix', mode: 'REMEDIATION', allowed: 'code', goal: 'Fix.', steps: ['Fix.'], outcomes: ['Fixed.'] },
        ],
    } as PunchList;
}

describe('coverage of a review', () => {
    it('needs an entry for each file the reviewed commits change, and a unit for each file with behavior', () => {
        const entry = (path: string, result: 'clean' | 'findings' | 'no-behavior', units: string[] = ['total()']) => ({ path, units, checks: 'EXECUTION_PATH; CASE_TABLE rows 1-9', result });

        assert.deepEqual(coverageProblems(['app/Rules.php', 'README.md'], [entry('app/Rules.php', 'findings'), entry('README.md', 'no-behavior', [])]), []);
        assert.deepEqual(coverageProblems(['app/Rules.php', 'app/Hours.php', 'README.md'], [entry('app/Rules.php', 'clean', [])]), [
            'coverage leaves out 2 files that the reviewed commits change: app/Hours.php, README.md. Check each one, and add an entry with what you checked and the result, or no-behavior with the reason in checks',
            'coverage names no function or rule for app/Rules.php; list in units what you checked in each, or mark a file that changes no behavior as no-behavior',
        ]);
    });
});

describe('where a finding came from', () => {
    it('reads file and line references from a location, also a name outside ASCII', () => {
        assert.deepEqual(locationRefs('app/Rules.php:176 excludes it. VoidInvoice.php:75 passes it, and see `resources/views/⚡invoices.blade.php:12`; app/Rules.php:176 again.'), [
            { path: 'app/Rules.php', line: 176 },
            { path: 'VoidInvoice.php', line: 75 },
            { path: 'resources/views/⚡invoices.blade.php', line: 12 },
        ]);
        assert.deepEqual(locationRefs('the hour-limit rule'), []);
    });

    it('traces a finding to the fix whose lines it names, and one in older code to the review that checked it', () => {
        const root = repository();
        const base = git(root, 'rev-parse', 'HEAD');
        const lines = Array.from({ length: 30 }, (_, index) => `rule ${index + 1}`);
        const built = commitFile(root, 'src/rules.txt', lines, ':sparkles: Add the rules');
        const fixed = commitFile(root, 'src/rules.txt', lines.map((line, index) => (index === 24 ? 'rule 25, fixed' : line)), ':bug: Count the later block (R-1)');
        const punchList = tailList();
        const run = {
            tasks: [
                taskRun('build', { startCommit: base, endCommit: built }),
                taskRun('review', { startCommit: built, endCommit: fixed, result: result('REVIEW_AND_FIX', { findings: [finding('R-1', 'src/rules.txt:25', { fixed: true, proofTest: 'it counts the later block' })] }) }),
                taskRun('audit', { startCommit: fixed, endCommit: fixed }),
                taskRun('remediation', { status: 'pending' }),
            ],
        } as unknown as PunchListRun;

        assert.deepEqual(reviewedRange(punchList, run, 'review'), { from: base, to: built });
        assert.deepEqual(reviewedRange(punchList, run, 'audit'), { from: built, to: fixed });
        assert.equal(reviewedRange(punchList, run, 'remediation'), null);

        const origins = findingOrigins(new Git(root), punchList, run, 'audit', [
            finding('A-1', 'rules.txt:25, where the fix counts the block twice'),
            finding('A-2', 'src/rules.txt:2'),
            finding('A-3', 'src/other.txt:4'),
            // The fix of R-1 changed line 25 only, but the finding says that it left line 5 as it was.
            finding('A-4', 'src/rules.txt:5', { title: 'Fix R-1 leaves the weekly total counting the block twice.' }),
        ], fixed);

        assert.deepEqual(origins, [
            { finding: 'A-1', location: 'src/rules.txt:25', commit: fixed, introducedBy: 'review', inFixOf: ['R-1'], missedBy: [] },
            { finding: 'A-2', location: 'src/rules.txt:2', commit: built, introducedBy: 'build', inFixOf: [], missedBy: ['review'] },
            { finding: 'A-4', location: 'src/rules.txt:5', commit: null, introducedBy: 'review', inFixOf: ['R-1'], missedBy: [] },
        ]);
    });

    it('follows the chain of fixes that each caused the next defect', () => {
        const origin = (finding: string, inFixOf: string[]) => ({ finding, location: 'app/Rules.php:1', commit: 'c', introducedBy: 'x', inFixOf, missedBy: [] });
        const run = { tasks: [taskRun('audit-1', { origins: [origin('A-1', ['PR-1'])] }), taskRun('audit-2', { origins: [origin('B-1', ['A-1'])] }), taskRun('audit-3', { origins: [origin('C-1', ['B-1'])] })] } as unknown as PunchListRun;

        assert.deepEqual(originChain(run, 'C-1'), ['PR-1', 'A-1', 'B-1', 'C-1']);
        assert.deepEqual(originChain(run, 'Z-9'), ['Z-9']);
    });

    it("tells the remediation which fix a finding is in, and to rewrite the rule when the fixes broke it again", () => {
        const punchList = tailList();
        const origin = (finding: string, inFixOf: string[]) => ({ finding, location: 'app/Rules.php:1', commit: 'abcdef1234', introducedBy: 'review', inFixOf, missedBy: [] });
        const run = {
            branch: 'feature/rules', base: 'develop',
            tasks: [
                taskRun('build', { startCommit: 'a', endCommit: 'b', origins: [origin('R-1', ['P-1'])] }),
                taskRun('review', { startCommit: 'b', endCommit: 'c' }),
                taskRun('audit', { startCommit: 'c', endCommit: 'c', result: result('CLOSING_AUDIT', { findings: [finding('A-1', 'app/Rules.php:1')] }), origins: [origin('A-1', ['R-1'])] }),
                taskRun('remediation', { status: 'pending' }),
            ],
        } as unknown as PunchListRun;
        const text = tailSection(punchList, run, { id: 'remediation' }).join('\n');

        assert.match(text, /The lines it names were changed by the fix for R-1 \(commit abcdef12, task review\)/);
        assert.match(text, /Each fix in this chain caused the next defect: P-1, then R-1, then A-1\. Don't patch this code again\. Write the full case table/);
    });

    it('lists defects in fixes and defects found late in the scorecard, and does not count an audit as a task that changed nothing', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'ladstack-origins-')), 'list.json');
        writeFileSync(file, JSON.stringify(tailList()));
        const origin = { finding: 'A-1', location: 'app/Rules.php:25', commit: 'abcdef1234', introducedBy: 'review', inFixOf: ['R-1'], missedBy: [] };
        const late = { finding: 'A-2', location: 'app/Rules.php:2', commit: '1234abcdef', introducedBy: 'build', inFixOf: [], missedBy: ['review'] };
        const state: RunState = {
            runId: 'r1', repository: '/repo', createdAt: '2026-11-21T00:00:00.000Z', status: 'held', reason: null,
            punchLists: [{
                file, digest: 'x', id: 'rules', branch: 'feature/rules', base: 'develop', after: 'hold', status: 'held',
                tasks: [
                    taskRun('build', { result: result('FEATURE_IMPLEMENTATION') }),
                    taskRun('review', { result: result('REVIEW_AND_FIX') }),
                    taskRun('audit', { result: result('CLOSING_AUDIT', { noChange: 'An audit changes no code.' }), origins: [origin, late] }),
                    taskRun('remediation', { status: 'done', skipped: 'the audit listed no finding' }),
                ],
            }],
        };
        const card = buildScorecard(state, [], [], false);
        const text = renderScorecard(card);

        assert.equal(card.totals.noChange, 1, 'only the skipped remediation counts; the audit is read-only');
        assert.match(text, /## Defects in fixes, and defects found late\n\n1 finding is a defect of an earlier fix of the run, and 1 is in lines that an earlier review checked\./);
        assert.match(text, /- A-1 \(audit\) is a defect of the fix for R-1 \(review, `abcdef1`\)\./);
        assert.match(text, /- A-2 \(audit\) is in lines from build \(`1234abc`\), which review checked\. Either that review missed it, or a later change elsewhere made those lines wrong\./);
    });
});

describe('the audit bench', () => {
    beforeEach(() => {
        process.env['XDG_STATE_HOME'] = mkdtempSync(join(tmpdir(), 'ladstack-state-'));
    });

    const defect = (id: string, path: string, lines?: [number, number]): BenchDefect => ({ id, places: [{ path, ...(lines === undefined ? {} : { lines }) }], severity: 'high', title: `Defect ${id}.` });

    it('refuses a bench file that breaks the schema or repeats a case id', () => {
        const dir = mkdtempSync(join(tmpdir(), 'ladstack-bench-'));
        const valid = { id: 'hours', title: 'Hours', goal: 'Count hours.', from: 'abc1234', to: 'def5678', domains: ['TIME'], expected: [defect('D-1', 'app/Rules.php', [3, 4])] };

        writeFileSync(join(dir, 'good.json'), JSON.stringify({ cases: [valid] }));
        writeFileSync(join(dir, 'twice.json'), JSON.stringify({ cases: [valid, valid] }));
        writeFileSync(join(dir, 'bad.json'), JSON.stringify({ cases: [{ ...valid, domains: ['WEATHER'], expected: [] }] }));

        assert.deepEqual(readBenchFile(join(dir, 'good.json')).problems, []);
        assert.deepEqual(readBenchFile(join(dir, 'twice.json')).problems, ['bench.cases: hours is the id of more than one case']);
        assert.ok(readBenchFile(join(dir, 'bad.json')).problems.length >= 2);
    });

    it('matches a finding to a known defect by its file and a line near the range, each finding once', () => {
        const score = scoreFindings([defect('D-1', 'app/Rules.php', [10, 12]), defect('D-2', 'app/Rules.php', [10, 12]), defect('D-3', 'README.md')], [
            finding('A-1', 'Rules.php:15'),
            finding('A-2', 'app/Rules.php:40'),
            finding('A-3', 'the README.md text'),
        ]);

        assert.deepEqual(score.found, [{ defect: 'D-1', finding: 'A-1', severity: 'high' }, { defect: 'D-3', finding: 'A-3', severity: 'high' }]);
        assert.deepEqual(score.missed.map((entry) => entry.id), ['D-2']);
        assert.deepEqual(score.other.map((entry) => entry.id), ['A-2']);

        const twoPlaces: BenchDefect = { id: 'D-4', places: [{ path: 'app/Rules.php', lines: [10, 12] }, { path: 'app/Edit.php', lines: [75, 75] }], severity: 'critical', title: 'Defect D-4.' };

        assert.deepEqual(scoreFindings([twoPlaces], [finding('A-9', 'Edit.php:76 passes every choice to each block.')]).found, [{ defect: 'D-4', finding: 'A-9', severity: 'high' }]);
        assert.deepEqual(scoreFindings([defect('D-5', 'app/Services/RulesWrites.php')], [finding('A-8', 'RulesWrites::check and its callers')]).found, [{ defect: 'D-5', finding: 'A-8', severity: 'high' }]);
        assert.deepEqual(scoreFindings([defect('D-6', 'app/Services/Rules.php')], [finding('A-7', 'RulesWrites::check')]).found, [], 'a longer name that contains the class is another class');
    });

    it('audits the range at its last commit, sends back missing coverage, scores the findings, and returns to the branch', async () => {
        const root = repository();
        const from = git(root, 'rev-parse', 'HEAD');
        const to = commitFile(root, 'src/rules.txt', Array.from({ length: 10 }, (_, index) => `rule ${index + 1}`), ':sparkles: Add the rules');

        commitFile(root, 'later.txt', ['later'], ':memo: Add a later file');

        const head = git(root, 'rev-parse', 'HEAD');
        const requests: TurnRequest[] = [];
        const audit = result('CLOSING_AUDIT', { findings: [finding('A-1', 'src/rules.txt:5'), finding('A-2', 'src/rules.txt:10', { severity: 'medium', likelihood: 'uncommon' })] });
        const turns = [
            () => audit,
            () => ({ ...audit, coverage: [{ path: 'src/rules.txt', units: ['rule 1 to rule 10'], checks: 'EXECUTION_PATH', result: 'findings' }] }),
        ];
        const codex: Driver = {
            canEnforceReadOnly: true,
            async turn(request) {
                requests.push(request);
                assert.equal(git(root, 'rev-parse', 'HEAD'), to, 'the audit runs at the case\'s last commit');

                return { sessionId: 'session-1', output: turns.shift()!(), error: null };
            },
        };
        const lines: string[] = [];
        const score = await runBenchCase(
            { id: 'rules', title: 'Rules', goal: 'The rules are counted.', from, to, expected: [defect('D-1', 'src/rules.txt', [3, 4]), defect('D-2', 'src/rules.txt', [8, 8])] },
            { profile: 'openai-gpt-6.2-astra', effort: 'xhigh', subagentProfile: null, subagentEffort: null },
            { root, config: loadRepositoryConfig(root), print: (line) => lines.push(line), interrupted: false, drivers: { codex } },
        );

        assert.match(requests[0]!.message, new RegExp(`The punch list's work is the commits \`${from}\\.\\.HEAD\``));
        assert.match(requests[1]!.message, /coverage leaves out a file that the reviewed commits change: src\/rules\.txt/);
        assert.equal(score.outcome, 'done');
        assert.deepEqual(score.found, [{ defect: 'D-1', finding: 'A-1', severity: 'high' }, { defect: 'D-2', finding: 'A-2', severity: 'medium' }]);
        assert.deepEqual(score.missed, []);
        assert.equal(git(root, 'branch', '--show-current'), 'develop');
        assert.equal(git(root, 'rev-parse', 'HEAD'), head);
        assert.ok(score.directory.startsWith(join(repositoryStateDirectory(root), 'bench')));
        assert.ok(existsSync(join(score.directory, 'bench.json')));
        assert.equal(RunStore.latest(root), null, 'a bench run is never the repository\'s latest run');
    });
});
