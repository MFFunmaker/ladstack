import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { parseJUnitReport, proofChecks } from '../src/checks.ts';
import { loadRepositoryConfig } from '../src/config.ts';
import { Git } from '../src/git.ts';
import { cleanGitEnv } from '../src/ownership.ts';
import type { PunchList } from '../src/punch-list.ts';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env: cleanGitEnv(), encoding: 'utf8' }).trim();
}

describe('Acorn AST surface and runtime node-junit-reporter attribution (AU-12)', () => {
    const runProofTrial = async (
        workDir: string,
        trialName: string,
        reporterArg: string,
        testSource: string,
    ) => {
        const repo = join(workDir, trialName);

        mkdirSync(join(repo, 'src'), { recursive: true });
        mkdirSync(join(repo, 'test'), { recursive: true });
        git(repo, 'init', '--quiet', '--initial-branch=develop');
        git(repo, 'config', 'user.email', 'test@example.com');
        git(repo, 'config', 'user.name', 'Test');
        writeFileSync(join(repo, '.gitignore'), 'junit.xml\n');
        writeFileSync(join(repo, 'src/flag.mjs'), 'export const ok = () => false;\n');
        writeFileSync(join(repo, 'ladstack.json'), JSON.stringify({
            defaultProfile: 'anthropic-opus-5.5',
            gate: ['true'],
            requirementTests: {
                paths: ['test'],
                tag: '\\[{id}\\]',
                run: `env -u NODE_TEST_CONTEXT ${JSON.stringify(process.execPath)} --disable-warning=ExperimentalWarning --test --test-reporter=${reporterArg} --test-reporter-destination=junit.xml test/round.test.mjs`,
                report: 'junit.xml',
            },
        }));
        git(repo, 'add', '--all');
        git(repo, 'commit', '--quiet', '-m', ':tada: Baseline');
        const startOid = git(repo, 'rev-parse', 'HEAD');

        writeFileSync(join(repo, 'test/round.test.mjs'), `${testSource}\n`);
        writeFileSync(join(repo, 'src/flag.mjs'), 'export const ok = () => true;\n');
        git(repo, 'add', '--all');
        git(repo, 'commit', '--quiet', '-m', ':bug: Add tests and fix');

        const list: PunchList = {
            schemaVersion: 1,
            id: `ast-${trialName}`.toLowerCase().slice(0, 44).replace(/-+$/, ''),
            kind: 'bugfix',
            after: 'hold',
            title: 'AU-12 AST & reporter test',
            goal: 'Verify attribution.',
            authority: [{ path: 'ladstack.json', governs: 'config' }],
            requirements: [{ id: 'R-17', summary: 'Tax rounds', status: 'covered' }],
            tasks: [{
                id: 'fix',
                title: 'Fix',
                mode: 'BUG_FIX',
                allowed: 'code',
                goal: 'Fix.',
                steps: ['Fix.'],
                outcomes: ['Fixed.'],
                covers: ['R-17'],
                proveFirst: true,
                checks: ['true'],
            }],
        };

        return await proofChecks({
            root: repo,
            git: new Git(repo),
            config: loadRepositoryConfig(repo),
            punchList: list,
            task: list.tasks[0]!,
            run: {
                id: 'fix',
                profile: 'anthropic-opus-5.5',
                status: 'running',
                sessionId: 's1',
                startCommit: startOid,
                endCommit: null,
                rounds: 0,
                turns: 1,
                attempt: 1,
                result: null,
                questions: [],
                runnerQuestion: false,
                nextMessage: null,
                failures: [],
                approvedPackages: [],
                pendingApproval: [],
                reverify: false,
            },
            result: {
                status: 'done',
                summary: 'Fixed.',
                steps: [],
                guidanceUsed: [],
                findings: [],
                questions: [],
                notes: [],
                dependenciesAdded: [],
                commitMessage: null,
                noChange: null,
            },
            log: () => undefined,
        }, startOid);
    };

    it('attributes parenthesized runner aliases accurately via Acorn AST with stock Node JUnit reporter', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-acorn-paren-'));

        try {
            const makeSrc = (failingSuite: 'Tax' | 'Discount'): string => [
                "import assert from 'node:assert/strict';",
                "import { describe, it } from 'node:test';",
                "import { ok } from '../src/flag.mjs';",
                'const group = (describe);',
                'const check = ((it));',
                '// [R-17]',
                `(group)('Tax', () => { (check)('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); }); });`,
                `(group)('Discount', () => { (check)('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); }); });`,
            ].join('\n');

            const neg = await runProofTrial(workDir, 'paren-neg', 'junit', makeSrc('Discount'));

            assert.ok(neg.failures.length > 0, 'untagged Discount failure must NOT earn R-17 credit');
            assert.equal(neg.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), false);

            const pos = await runProofTrial(workDir, 'paren-pos', 'junit', makeSrc('Tax'));

            assert.deepEqual(pos.failures, [], `tagged Tax failure via parenthesized alias must credit R-17 (got ${JSON.stringify(pos)})`);
            assert.equal(pos.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('attributes dynamic Proxy-wrapped runners accurately via runtime file:line metadata from node-junit-reporter.mjs', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-runtime-reporter-'));
        const reporterPath = resolve(process.cwd(), 'runner/src/node-junit-reporter.mjs');

        try {
            const makeProxySrc = (failingSuite: 'Tax' | 'Discount'): string => [
                "import assert from 'node:assert/strict';",
                "import * as nt from 'node:test';",
                "import { ok } from '../src/flag.mjs';",
                "const keys = new Map([['g', 'describe'], ['c', 'it']]);",
                'const dyn = new Proxy({}, { get: (_, prop) => nt[keys.get(String(prop))] });',
                '// [R-17]',
                `dyn.g('Tax', () => { dyn.c('rounds', () => { assert.equal(${failingSuite === 'Tax' ? 'ok()' : 'true'}, true); }); });`,
                `dyn.g('Discount', () => { dyn.c('rounds', () => { assert.equal(${failingSuite === 'Discount' ? 'ok()' : 'true'}, true); }); });`,
            ].join('\n');

            const neg = await runProofTrial(workDir, 'proxy-neg', JSON.stringify(reporterPath), makeProxySrc('Discount'));

            assert.ok(neg.failures.length > 0, 'Proxy untagged Discount failure must NOT earn R-17 credit');
            assert.equal(neg.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), false);

            const pos = await runProofTrial(workDir, 'proxy-pos', JSON.stringify(reporterPath), makeProxySrc('Tax'));

            assert.deepEqual(pos.failures, [], `Proxy tagged Tax failure must credit R-17 via runtime line metadata (got ${JSON.stringify(pos)})`);
            assert.equal(pos.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('credits imported-helper tagged failures and blocks same-named untagged sibling failures under node-junit-reporter.mjs (AU-12)', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-helper-sibling-'));
        const reporterPath = resolve(process.cwd(), 'runner/src/node-junit-reporter.mjs');

        try {
            // 1. Imported helper: `test(...)` lives inside `test/helper.mjs`, while `// [R-17]` lives at the call site in `test/round.test.mjs`.
            const helperRepo = join(workDir, 'helper-pos');

            mkdirSync(join(helperRepo, 'src'), { recursive: true });
            mkdirSync(join(helperRepo, 'test'), { recursive: true });
            git(helperRepo, 'init', '--quiet', '--initial-branch=develop');
            git(helperRepo, 'config', 'user.email', 'test@example.com');
            git(helperRepo, 'config', 'user.name', 'Test');
            writeFileSync(join(helperRepo, '.gitignore'), 'junit.xml\n');
            writeFileSync(join(helperRepo, 'src/flag.mjs'), 'export const ok = () => false;\n');
            writeFileSync(join(helperRepo, 'ladstack.json'), JSON.stringify({
                defaultProfile: 'anthropic-opus-5.5',
                gate: ['true'],
                requirementTests: {
                    paths: ['test'],
                    tag: '\\[{id}\\]',
                    run: `env -u NODE_TEST_CONTEXT ${JSON.stringify(process.execPath)} --disable-warning=ExperimentalWarning --test --test-reporter=${JSON.stringify(reporterPath)} --test-reporter-destination=junit.xml test/round.test.mjs`,
                    report: 'junit.xml',
                },
            }));
            git(helperRepo, 'add', '--all');
            git(helperRepo, 'commit', '--quiet', '-m', ':tada: Baseline');
            const startOid = git(helperRepo, 'rev-parse', 'HEAD');

            writeFileSync(join(helperRepo, 'test/helper.mjs'), [
                "import { it } from 'node:test';",
                'export function registerCase(name, fn) { it(name, fn); }',
            ].join('\n'));
            writeFileSync(join(helperRepo, 'test/round.test.mjs'), [
                "import assert from 'node:assert/strict';",
                "import { ok } from '../src/flag.mjs';",
                "import { registerCase } from './helper.mjs';",
                '// [R-17]',
                "registerCase('imported tagged case', () => { assert.equal(ok(), true); });",
                "registerCase('imported untagged sibling', () => { assert.equal(true, true); });",
            ].join('\n'));
            writeFileSync(join(helperRepo, 'src/flag.mjs'), 'export const ok = () => true;\n');
            git(helperRepo, 'add', '--all');
            git(helperRepo, 'commit', '--quiet', '-m', ':bug: Add helper test and fix');

            const list: PunchList = {
                schemaVersion: 1,
                id: 'ast-helper-pos',
                kind: 'bugfix',
                after: 'hold',
                title: 'Imported helper witness',
                goal: 'Verify imported helper with node-junit-reporter.mjs.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                requirements: [{ id: 'R-17', summary: 'Tax rounds', status: 'covered' }],
                tasks: [{
                    id: 'fix',
                    title: 'Fix',
                    mode: 'BUG_FIX',
                    allowed: 'code',
                    goal: 'Fix.',
                    steps: ['Fix.'],
                    outcomes: ['Fixed.'],
                    covers: ['R-17'],
                    proveFirst: true,
                    checks: ['true'],
                }],
            };

            const helperRes = await proofChecks({
                root: helperRepo,
                git: new Git(helperRepo),
                config: loadRepositoryConfig(helperRepo),
                punchList: list,
                task: list.tasks[0]!,
                run: {
                    id: 'fix',
                    profile: 'anthropic-opus-5.5',
                    status: 'running',
                    sessionId: 's1',
                    startCommit: startOid,
                    endCommit: null,
                    rounds: 0,
                    turns: 1,
                    attempt: 1,
                    result: null,
                    questions: [],
                    runnerQuestion: false,
                    nextMessage: null,
                    failures: [],
                    approvedPackages: [],
                    pendingApproval: [],
                    reverify: false,
                },
                result: {
                    status: 'done',
                    summary: 'Fixed.',
                    steps: [],
                    guidanceUsed: [],
                    findings: [],
                    questions: [],
                    notes: [],
                    dependenciesAdded: [],
                    commitMessage: null,
                    noChange: null,
                },
                log: () => undefined,
            }, startOid);

            assert.deepEqual(helperRes.failures, [], `imported helper tagged failure must credit R-17 under node-junit-reporter.mjs (got ${JSON.stringify(helperRes)})`);
            assert.equal(helperRes.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true);

            // 2. Same-named siblings on different lines: tagged sibling PASSES on baseline while untagged
            //    sibling with the EXACT SAME NAME FAILS on baseline -> MUST NOT credit R-17!
            const sameNameSrc = [
                "import assert from 'node:assert/strict';",
                "import { describe, it } from 'node:test';",
                "import { ok } from '../src/flag.mjs';",
                "describe('Tax', () => {",
                '    // [R-17]',
                "    it('validates input', () => { assert.equal(true, true); });",
                "    it('validates input', () => { assert.equal(ok(), true); });",
                '});',
            ].join('\n');
            const sameNameNeg = await runProofTrial(workDir, 'same-name-neg', JSON.stringify(reporterPath), sameNameSrc);

            assert.ok(sameNameNeg.failures.length > 0, 'untagged same-named sibling failure must NOT earn credit for tagged passing sibling');
            assert.equal(sameNameNeg.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), false);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });

    it('emits parent assertion failures after passing subtests in node-junit-reporter.mjs and attributes Vitest test.each positives (AU-12)', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'lad-parent-vitest-'));
        const reporterPath = resolve(process.cwd(), 'runner/src/node-junit-reporter.mjs');

        try {
            // 1. Parent test fails AFTER two passing subtests -> reporter MUST emit 1 failure (not 0)!
            const parentTestFile = join(workDir, 'parent.test.mjs');
            const parentXmlFile = join(workDir, 'parent.xml');

            writeFileSync(parentTestFile, [
                "import assert from 'node:assert/strict';",
                "import { test } from 'node:test';",
                "test('parent check', async (t) => {",
                "    await t.test('child 1', () => { assert.equal(1, 1); });",
                "    await t.test('child 2', () => { assert.equal(2, 2); });",
                "    assert.equal(1, 2, 'parent assertion failed after passing subtests');",
                '});',
            ].join('\n'));

            const cleanEnv = { ...process.env };

            delete cleanEnv['NODE_TEST_CONTEXT'];
            const runRes = spawnSync(
                process.execPath,
                ['--test', `--test-reporter=${reporterPath}`, `--test-reporter-destination=${parentXmlFile}`, parentTestFile],
                { env: cleanEnv, encoding: 'utf8' },
            );

            assert.notEqual(runRes.status, 0, 'parent failing test must exit non-zero');
            const parsedParent = parseJUnitReport(readFileSync(parentXmlFile, 'utf8'));

            assert.equal(parsedParent.valid, true, `parent XML must be valid (got ${parsedParent.reason ?? ''})`);
            assert.equal(parsedParent.passed, 2, 'two passing subtests must be recorded');
            assert.equal(parsedParent.failed, 1, 'parent assertion failure after passing subtests must be emitted');

            // 2. Vitest `describe` + `test.each` positive (simulated Vitest JUnit format with `Suite > leaf`).
            const vitestRepo = join(workDir, 'vitest-each');

            mkdirSync(join(vitestRepo, 'src'), { recursive: true });
            mkdirSync(join(vitestRepo, 'test'), { recursive: true });
            git(vitestRepo, 'init', '--quiet', '--initial-branch=develop');
            git(vitestRepo, 'config', 'user.email', 'test@example.com');
            git(vitestRepo, 'config', 'user.name', 'Test');
            writeFileSync(join(vitestRepo, '.gitignore'), 'junit.xml\n');
            writeFileSync(join(vitestRepo, 'src/flag.mjs'), 'export const ok = () => false;\n');
            writeFileSync(join(vitestRepo, 'test/emit-vitest-junit.mjs'), [
                "import { writeFileSync } from 'node:fs';",
                "import { ok } from '../src/flag.mjs';",
                'const pass = ok();',
                'const tc1 = pass',
                '    ? `<testcase classname="test/discount.test.ts" name="Discount &gt; applies 10% discount"/>`',
                '    : `<testcase classname="test/discount.test.ts" name="Discount &gt; applies 10% discount"><failure type="AssertionError" message="expected 10">expected 10</failure></testcase>`;',
                'const tc2 = `<testcase classname="test/discount.test.ts" name="Discount &gt; ignores zero"/>`;',
                'const xml = `<?xml version="1.0" encoding="utf-8"?><testsuites tests="2" failures="${pass ? 0 : 1}"><testsuite name="test/discount.test.ts" tests="2" failures="${pass ? 0 : 1}">${tc1}${tc2}</testsuite></testsuites>`;',
                "writeFileSync('junit.xml', xml);",
                'process.exit(pass ? 0 : 1);',
            ].join('\n'));
            writeFileSync(join(vitestRepo, 'ladstack.json'), JSON.stringify({
                defaultProfile: 'anthropic-opus-5.5',
                gate: ['true'],
                requirementTests: {
                    paths: ['test'],
                    tag: '\\[{id}\\]',
                    run: `${JSON.stringify(process.execPath)} test/emit-vitest-junit.mjs`,
                    report: 'junit.xml',
                },
            }));
            git(vitestRepo, 'add', '--all');
            git(vitestRepo, 'commit', '--quiet', '-m', ':tada: Baseline');
            const vStartOid = git(vitestRepo, 'rev-parse', 'HEAD');

            writeFileSync(join(vitestRepo, 'test/discount.test.ts'), [
                "import { describe, expect, test } from 'vitest';",
                "import { ok } from '../src/flag.mjs';",
                "describe('Discount', () => {",
                '    // [R-17]',
                "    test.each([10])('applies %i% discount', (rate: number) => {",
                '        expect(ok() ? rate : 0).toBe(rate);',
                '    });',
                "    test('ignores zero', () => { expect(0).toBe(0); });",
                '});',
            ].join('\n'));
            writeFileSync(join(vitestRepo, 'src/flag.mjs'), 'export const ok = () => true;\n');
            git(vitestRepo, 'add', '--all');
            git(vitestRepo, 'commit', '--quiet', '-m', ':bug: Add Vitest test.each and fix');

            const vList: PunchList = {
                schemaVersion: 1,
                id: 'ast-vitest-each',
                kind: 'bugfix',
                after: 'hold',
                title: 'Vitest test.each witness',
                goal: 'Verify Vitest test.each attribution.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                requirements: [{ id: 'R-17', summary: 'Discount applies', status: 'covered' }],
                tasks: [{
                    id: 'fix',
                    title: 'Fix',
                    mode: 'BUG_FIX',
                    allowed: 'code',
                    goal: 'Fix.',
                    steps: ['Fix.'],
                    outcomes: ['Fixed.'],
                    covers: ['R-17'],
                    proveFirst: true,
                    checks: ['true'],
                }],
            };
            const vRes = await proofChecks({
                root: vitestRepo,
                git: new Git(vitestRepo),
                config: loadRepositoryConfig(vitestRepo),
                punchList: vList,
                task: vList.tasks[0]!,
                run: {
                    id: 'fix',
                    profile: 'anthropic-opus-5.5',
                    status: 'running',
                    sessionId: 's1',
                    startCommit: vStartOid,
                    endCommit: null,
                    rounds: 0,
                    turns: 1,
                    attempt: 1,
                    result: null,
                    questions: [],
                    runnerQuestion: false,
                    nextMessage: null,
                    failures: [],
                    approvedPackages: [],
                    pendingApproval: [],
                    reverify: false,
                },
                result: {
                    status: 'done',
                    summary: 'Fixed.',
                    steps: [],
                    guidanceUsed: [],
                    findings: [],
                    questions: [],
                    notes: [],
                    dependenciesAdded: [],
                    commitMessage: null,
                    noChange: null,
                },
                log: () => undefined,
            }, vStartOid);

            assert.deepEqual(vRes.failures, [], `Vitest test.each tagged failure must credit R-17 (got ${JSON.stringify(vRes)})`);
            assert.equal(vRes.proofs.some((p) => p.id === 'R-17' && p.onStartCommit === 'failed'), true);
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    });
});
