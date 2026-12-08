import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateProofWitness, parseJUnitReport, proofChecks, ProofRestoreError, validateProofSelector } from '../src/checks.ts';
import type { WitnessRunObservation, WitnessSpec } from '../src/checks.ts';
import { classifyComposerAudit, criticalComposerAdvisories } from '../src/dependencies.ts';
import { claudeCommand } from '../src/drivers/claude.ts';
import { codexDiagnosticLine, codexDriver, codexStrictSchema, normalizeCodexOutput } from '../src/drivers/codex.ts';
import { restrictedReadOnlyEnv, streamRuntime } from '../src/drivers/driver.ts';
import { bwrapReadOnlyWorks, DEFAULT_SHELL_TIMEOUT_MS, runShell, systemdScopesWork, systemdUnitState } from '../src/exec.ts';
import { Git } from '../src/git.ts';
import { findProfile } from '../src/profiles.ts';
import { validatePunchListText } from '../src/punch-list.ts';
import { phaseContractForTask, phaseWire } from '../src/result.ts';
import { defaultRiskBar } from '../src/risk.ts';
import { resultShape, runtimeResultSchema } from '../src/schemas.ts';
import type { PunchList, Task } from '../src/punch-list.ts';
import type { TaskResult } from '../src/result.ts';
import type { TaskRun } from '../src/state.ts';

const caps = { memoryMax: '4G', cpuQuota: '400%' };

function git(root: string, ...args: string[]): string {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });

    assert.equal(res.status, 0, res.stderr);

    return res.stdout.trim();
}

describe('strict proof admission and bounded execution', () => {
    it('credits only matching adverse and positive assertions', async () => {
        const spec: WitnessSpec = {
            specDigest: 'spec-sha-1',
            subject: 'finding',
            id: 'F-1',
            caseId: 'rejects negative total',
            assertionId: 'ASSERT-NON-NEG',
            adverseSignature: /expected non-negative total/i,
            neighborCase: 'accepts positive total',
        };
        const greenXml = [
            '<testsuite tests="2" failures="0" errors="0" skipped="0">',
            '  <testcase name="rejects negative total" classname="TotalsTest"/>',
            '  <testcase name="accepts positive total" classname="TotalsTest"/>',
            '</testsuite>',
        ].join('\n');
        const redXml = [
            '<testsuite tests="2" failures="1" errors="0" skipped="0">',
            '  <testcase name="rejects negative total" classname="TotalsTest">',
            '    <failure type="AssertionError" message="ASSERT-NON-NEG: expected non-negative total">Expected &gt;= 0</failure>',
            '  </testcase>',
            '  <testcase name="accepts positive total" classname="TotalsTest"/>',
            '</testsuite>',
        ].join('\n');
        const now = Date.now();
        const goodCandidate: WitnessRunObservation = { exitCode: 0, reportXml: greenXml, startedAtMs: now, reportMtimeMs: now + 5 };
        const goodBaseline: WitnessRunObservation = { exitCode: 1, reportXml: redXml, startedAtMs: now, reportMtimeMs: now + 5 };

        // 1. Positive control: exact adverse assertion on baseline + green candidate + valid neighbor earns credit.
        const valid = evaluateProofWitness(spec, goodBaseline, goodCandidate, { adapterConfigured: true, selector: 'TotalsTest' });

        assert.equal(valid.credited, true, valid.reason ?? '');
        assert.equal(valid.outcome, 'failed');

        // 2. Intended exception tested by a stable external assertion (<failure> observing exception) earns credit.
        const intendedExceptionSpec: WitnessSpec = {
            specDigest: 'spec-sha-2',
            subject: 'finding',
            id: 'F-2',
            caseId: 'throws InvalidArgumentException on negative amount',
            adverseSignature: /did not throw InvalidArgumentException/i,
            neighborCase: 'accepts positive total',
        };
        const intendedRedXml = [
            '<testsuite tests="2" failures="1">',
            '  <testcase name="throws InvalidArgumentException on negative amount"><failure type="AssertionError" message="Failed asserting that callback throws: did not throw InvalidArgumentException"/></testcase>',
            '  <testcase name="accepts positive total"/>',
            '</testsuite>',
        ].join('\n');
        const intendedGreenXml = [
            '<testsuite tests="2" failures="0">',
            '  <testcase name="throws InvalidArgumentException on negative amount"/>',
            '  <testcase name="accepts positive total"/>',
            '</testsuite>',
        ].join('\n');

        assert.equal(
            evaluateProofWitness(
                intendedExceptionSpec,
                { exitCode: 1, reportXml: intendedRedXml, startedAtMs: now, reportMtimeMs: now + 5 },
                { exitCode: 0, reportXml: intendedGreenXml, startedAtMs: now, reportMtimeMs: now + 5 },
                { adapterConfigured: true, selector: 'TotalsTest' },
            ).credited,
            true,
        );

        // 3. Missing adapter -> zero credit.
        assert.equal(evaluateProofWitness(spec, goodBaseline, goodCandidate, { adapterConfigured: false, selector: 'TotalsTest' }).credited, false);

        // 4. Null or blank test selector -> zero credit.
        assert.equal(evaluateProofWitness(spec, goodBaseline, goodCandidate, { adapterConfigured: true, selector: null }).credited, false);
        assert.equal(evaluateProofWitness(spec, goodBaseline, goodCandidate, { adapterConfigured: true, selector: '   ' }).credited, false);

        // 5. Zero selection -> zero credit (on candidate or baseline).
        const emptyXml = '<testsuite tests="0" failures="0" errors="0"></testsuite>';

        assert.equal(evaluateProofWitness(spec, goodBaseline, { exitCode: 0, reportXml: emptyXml, startedAtMs: now, reportMtimeMs: now + 5 }).credited, false);
        assert.equal(evaluateProofWitness(spec, { exitCode: 1, reportXml: emptyXml, startedAtMs: now, reportMtimeMs: now + 5 }, goodCandidate).credited, false);

        // 6. Skipped dataset -> zero credit.
        const skippedXml = '<testsuite tests="1" skipped="1"><testcase name="rejects negative total"><skipped message="no fixture"/></testcase></testsuite>';

        assert.equal(evaluateProofWitness(spec, { exitCode: 0, reportXml: skippedXml, startedAtMs: now, reportMtimeMs: now + 5 }, goodCandidate).credited, false);
        assert.equal(evaluateProofWitness(spec, goodBaseline, { exitCode: 0, reportXml: skippedXml, startedAtMs: now, reportMtimeMs: now + 5 }).credited, false);

        // 7. Wrong case or wrong assertion / unrelated failure -> zero credit.
        const wrongCaseXml = '<testsuite tests="1" failures="1"><testcase name="unrelated case"><failure message="ASSERT-NON-NEG: expected non-negative total"/></testcase></testsuite>';
        const wrongAssertionXml = '<testsuite tests="1" failures="1"><testcase name="rejects negative total"><failure message="OTHER-ASSERT: unrelated warning"/></testcase></testsuite>';

        assert.equal(evaluateProofWitness(spec, { exitCode: 1, reportXml: wrongCaseXml, startedAtMs: now, reportMtimeMs: now + 5 }, goodCandidate).credited, false);
        assert.equal(evaluateProofWitness(spec, { exitCode: 1, reportXml: wrongAssertionXml, startedAtMs: now, reportMtimeMs: now + 5 }, goodCandidate).credited, false);

        // 8. Missing helper (`missing-code` error) -> zero credit.
        const missingHelperXml = '<testsuite errors="1"><testcase name="rejects negative total"><error type="Error">Call to undefined function calcTotal()</error></testcase></testsuite>';
        const missingHelper = evaluateProofWitness(spec, { exitCode: 2, reportXml: missingHelperXml, startedAtMs: now, reportMtimeMs: now + 5 }, goodCandidate);

        assert.equal(missingHelper.credited, false);
        assert.equal(missingHelper.outcome, 'error');
        assert.equal(missingHelper.error?.kind, 'missing-code');

        // 9. Setup error / generic raised exception -> zero credit.
        const setupErrorXml = '<testsuite errors="1"><testcase name="rejects negative total"><error type="RuntimeException">Database connection refused</error></testcase></testsuite>';
        const setupError = evaluateProofWitness(spec, { exitCode: 2, reportXml: setupErrorXml, startedAtMs: now, reportMtimeMs: now + 5 }, goodCandidate);

        assert.equal(setupError.credited, false);
        assert.equal(setupError.outcome, 'error');
        assert.equal(setupError.error?.kind, 'raised');

        // 10. Stale, malformed, misnested, CDATA-spoofed, or count-mismatched JUnit report -> zero credit (AU-13).
        assert.equal(parseJUnitReport('<testsuite><testcase name="truncated"').valid, false);
        assert.equal(parseJUnitReport('plain text output').valid, false);
        assert.equal(parseJUnitReport('<testsuite><testcase name="a"></testsuite></testcase>').valid, false, 'misnested tags with equal counts must be rejected');
        assert.equal(parseJUnitReport('<testsuite tests="2"><testcase name="only-one"/></testsuite>').valid, false, 'mismatched suite count must be rejected');
        assert.equal(parseJUnitReport('<testsuite tests="1" failures="1"><testcase name="passed"/></testsuite>').valid, false, 'mismatched failure count must be rejected');

        // AU-13: Undefined XML entities, bare &, and illegal/out-of-range character references must return invalid without throwing RangeError!
        const badXmlSamples: [string, string][] = [
            ['undefined entity in element text', '<testsuite tests="1"><testcase name="ok">&bogus;</testcase></testsuite>'],
            ['undefined entity in attribute', '<testsuite tests="1"><testcase name="a&bogus;b"/></testsuite>'],
            ['bare ampersand in text', '<testsuite tests="1"><testcase name="ok">a & b</testcase></testsuite>'],
            ['bare ampersand in attribute', '<testsuite tests="1"><testcase name="a & b"/></testsuite>'],
            ['out-of-range decimal char ref (no RangeError)', '<testsuite tests="1"><testcase name="ok">&#99999999;</testcase></testsuite>'],
            ['out-of-range hex char ref (no RangeError)', '<testsuite tests="1"><testcase name="ok">&#x110000;</testcase></testsuite>'],
            ['surrogate code point char ref', '<testsuite tests="1"><testcase name="ok">&#xD800;</testcase></testsuite>'],
            ['null char ref', '<testsuite tests="1"><testcase name="ok">&#0;</testcase></testsuite>'],
            ['non-character FFFE ref', '<testsuite tests="1"><testcase name="ok">&#xFFFE;</testcase></testsuite>'],
        ];

        for (const [label, sample] of badXmlSamples) {
            const parsed = parseJUnitReport(sample);

            assert.equal(parsed.valid, false, `${label} must be rejected as invalid XML`);
            assert.equal(evaluateProofWitness(spec, { exitCode: 1, reportXml: sample, startedAtMs: now, reportMtimeMs: now + 5 }, goodCandidate).credited, false, `${label} must earn zero credit`);
            assert.equal(evaluateProofWitness(spec, goodBaseline, { exitCode: 0, reportXml: sample, startedAtMs: now, reportMtimeMs: now + 5 }).credited, false, `${label} on candidate must earn zero credit`);
        }

        // Valid predefined entities and legal numeric char refs still decode cleanly.
        const validEntities = parseJUnitReport('<testsuite tests="1"><testcase name="a &amp; b &lt;c&gt; &#39;d&#x27;"/></testsuite>');

        assert.equal(validEntities.valid, true);
        assert.equal(validEntities.cases[0]?.name, "a & b <c> 'd'");

        const cdataSpoof = parseJUnitReport('<testsuite tests="0"><system-out><![CDATA[<testcase name="rejects negative total"><failure>boom</failure></testcase>]]></system-out></testsuite>');
        assert.equal(cdataSpoof.valid, true);
        assert.equal(cdataSpoof.executed, 0, 'logged XML inside CDATA must never count as a testcase');
        const loggedSysOut = parseJUnitReport('<testsuite tests="0"><system-out><testcase name="rejects negative total"><failure>boom</failure></testcase></system-out></testsuite>');
        assert.equal(loggedSysOut.executed, 0, 'logged XML inside system-out must never count as a testcase');
        assert.equal(evaluateProofWitness(spec, { exitCode: 1, reportXml: '<testsuite><testcase name="broken"', startedAtMs: now, reportMtimeMs: now + 5 }, goodCandidate).credited, false);
        assert.equal(evaluateProofWitness(spec, { exitCode: 1, reportXml: redXml, startedAtMs: now, reportMtimeMs: now - 5000 }, goodCandidate).credited, false, 'stale XML must earn zero credit');

        // 10b. Contradictory exit 0 with <failure>, unrelated failing baseline case, and import/setup error inside <failure> -> zero credit (AU-12).
        assert.equal(evaluateProofWitness(spec, { exitCode: 0, reportXml: redXml, startedAtMs: now, reportMtimeMs: now + 5 }, goodCandidate).credited, false, 'exit 0 + <failure> is contradictory');
        assert.equal(
            evaluateProofWitness(
                { specDigest: 's', subject: 'finding', id: 'F-1' },
                { exitCode: 1, reportXml: '<testsuite tests="1" failures="1"><testcase name="unrelated case" classname="Other"><failure type="AssertionError">boom</failure></testcase></testsuite>', startedAtMs: now, reportMtimeMs: now + 5 },
                goodCandidate,
            ).credited,
            false,
            'unrelated failing baseline case must not earn credit against different passing candidate case',
        );
        assert.equal(
            evaluateProofWitness(
                spec,
                { exitCode: 1, reportXml: '<testsuite tests="1" failures="1"><testcase name="rejects negative total" classname="TotalsTest"><failure type="Error">Cannot find module ./totals.ts</failure></testcase></testsuite>', startedAtMs: now, reportMtimeMs: now + 5 },
                goodCandidate,
            ).credited,
            false,
            'import/missing-code failure disguised as <failure> must earn zero credit',
        );

        // Selector regex validation (AU-31).
        assert.match(validateProofSelector('[unclosed', 'node --test --test-name-pattern={test}') ?? '', /not a valid regular expression/);
        assert.equal(validateProofSelector('rejects negative', 'node --test --test-name-pattern={test}'), null);

        // 11. Neighbor control missing, skipped, or FAILING on either candidate or baseline -> zero credit (AU-12).
        const missingNeighborXml = '<testsuite tests="1"><testcase name="rejects negative total"/></testsuite>';
        const brokenBaselineNeighborXml = [
            '<testsuite tests="2" failures="2" errors="0" skipped="0">',
            '  <testcase name="rejects negative total" classname="TotalsTest">',
            '    <failure type="AssertionError" message="ASSERT-NON-NEG: expected non-negative total">Expected &gt;= 0</failure>',
            '  </testcase>',
            '  <testcase name="accepts positive total" classname="TotalsTest">',
            '    <failure type="AssertionError" message="neighbor broke too">broken</failure>',
            '  </testcase>',
            '</testsuite>',
        ].join('\n');

        assert.equal(evaluateProofWitness(spec, goodBaseline, { exitCode: 0, reportXml: missingNeighborXml, startedAtMs: now, reportMtimeMs: now + 5 }).credited, false);
        assert.equal(
            evaluateProofWitness(spec, { exitCode: 1, reportXml: brokenBaselineNeighborXml, startedAtMs: now, reportMtimeMs: now + 5 }, goodCandidate).credited,
            false,
            'a failing baseline neighbor control must earn zero credit (AU-12)',
        );
        assert.equal(
            evaluateProofWitness(
                { ...spec, oracleDigest: 'digest-A' },
                { ...goodBaseline, oracleDigest: 'digest-B' },
                { ...goodCandidate, oracleDigest: 'digest-A' },
            ).credited,
            false,
            'diverged baseline oracle digest must earn zero credit (AU-12)',
        );

        // 12. Replay exception in witness AND inside proofChecks (git.atCommitWithPaths throws) -> explicit failure, NEVER empty failures!
        assert.equal(evaluateProofWitness(spec, { exitCode: 1, reportXml: null, replayError: 'checkout failed' }, goodCandidate).credited, false);

        const root = mkdtempSync(join(tmpdir(), 'ladstack-r5-proof-'));

        git(root, 'init', '--quiet', '--initial-branch=develop');
        git(root, 'config', 'user.email', 'test@example.com');
        git(root, 'config', 'user.name', 'Test');
        writeFileSync(join(root, 'app.txt'), 'v1\n');
        writeFileSync(join(root, '.gitignore'), 'report.xml\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':tada: Base');

        const startCommit = git(root, 'rev-parse', 'HEAD');

        mkdirSync(join(root, 'test'));
        writeFileSync(join(root, 'test', 'R-1.mjs'), '// [R-1]\n');
        writeFileSync(join(root, 'app.txt'), 'v2\n');
        git(root, 'add', '--all');
        git(root, 'commit', '--quiet', '-m', ':bug: Fix R-1');

        const realGit = new Git(root);
        const throwingGit = Object.assign(Object.create(Git.prototype) as Git, realGit, {
            async atCommitWithPaths(): Promise<never> {
                throw new Error('simulated checkout failure');
            },
        });
        const dummyTask: Task = {
            id: 'fix', title: 'Fix', mode: 'BUG_FIX', goal: 'Fixed.', allowed: 'code',
            covers: ['R-1'], steps: ['Fix.'], outcomes: ['Fixed.'], checks: ['true'],
        };
        const dummyList: PunchList = {
            schemaVersion: 1, id: 'p', kind: 'bugfix', title: 'P', goal: 'G', authority: [], tasks: [dummyTask],
        };
        const dummyRun = { id: 'fix', startCommit, approvedPackages: [] } as unknown as TaskRun;
        const dummyResult = { status: 'done', findings: [], steps: [], questions: [], guidanceUsed: [], notes: [], dependenciesAdded: [], commitMessage: null, noChange: null } as unknown as TaskResult;
        const baseConfig = {
            base: 'develop', wrapper: null, ownerAnswers: 'docs/owner-answers.md', gate: ['true'], defaultProfile: 'anthropic-opus-5.5', frozen: ['ladstack.json'],
            requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'run-r1', runOne: 'run-one {test}', report: 'report.xml' },
            audits: { composer: null, npm: null }, writableRoots: [], caps, punchListDirectory: 'docs/punchlists', specDirectory: 'docs/specs', auditDirectory: 'docs/audits',
            settings: {}, risk: defaultRiskBar,
        };

        const replayFail = await proofChecks({
            git: throwingGit, root, config: baseConfig, punchList: dummyList, task: dummyTask, run: dummyRun, result: dummyResult,
            log: () => {},
            runCommand: async () => {
                writeFileSync(join(root, 'report.xml'), '<testsuite tests="1"><testcase name="r1"/></testsuite>');

                return { exitCode: 0, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'id-1' };
            },
        }, startCommit);

        assert.ok(replayFail.failures.length > 0, 'caught start-commit checkout exception must fail instead of returning empty failures');
        assert.match(replayFail.failures[0]!, /start-commit proof replay failed/);

        // AU-12: Production proofChecks must bind file identity and reject generic/service errors inside <failure>.
        // (a) Same title in a DIFFERENT test file (`other.test.mjs` vs `intended.test.mjs`) -> zero credit!
        let callIdx = 0;
        const diffFileResult = await proofChecks({
            git: realGit, root, config: baseConfig, punchList: dummyList, task: dummyTask, run: dummyRun, result: dummyResult,
            log: () => {},
            runCommand: async (_cmd, cwd) => {
                callIdx += 1;

                if (callIdx === 1) {
                    writeFileSync(join(cwd, 'report.xml'), '<testsuite tests="1"><testcase file="test/intended.test.mjs" name="enforces rule"/></testsuite>');

                    return { exitCode: 0, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'df-1' };
                }

                writeFileSync(join(cwd, 'report.xml'), '<testsuite tests="1" failures="1"><testcase file="test/other.test.mjs" name="enforces rule"><failure type="AssertionError">expected true got false</failure></testcase></testsuite>');

                return { exitCode: 1, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'df-2' };
            },
        }, startCommit);

        assert.ok(diffFileResult.failures.length > 0, 'baseline failure in different test file with same title must earn zero credit (AU-12)');
        assert.equal(diffFileResult.proofs[0]?.onStartCommit, 'unclear');

        // (b) Generic service / connection error inside <failure> in the same file -> zero credit (outcome: error)!
        callIdx = 0;
        const serviceErrResult = await proofChecks({
            git: realGit, root, config: baseConfig, punchList: dummyList, task: dummyTask, run: dummyRun, result: dummyResult,
            log: () => {},
            runCommand: async (_cmd, cwd) => {
                callIdx += 1;

                if (callIdx === 1) {
                    writeFileSync(join(cwd, 'report.xml'), '<testsuite tests="1"><testcase file="test/intended.test.mjs" name="enforces rule"/></testsuite>');

                    return { exitCode: 0, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'se-1' };
                }

                writeFileSync(join(cwd, 'report.xml'), '<testsuite tests="1" failures="1"><testcase file="test/intended.test.mjs" name="enforces rule"><failure type="Error">ECONNREFUSED 127.0.0.1:5432 service unavailable</failure></testcase></testsuite>');

                return { exitCode: 1, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'se-2' };
            },
        }, startCommit);

        assert.ok(serviceErrResult.failures.length > 0, 'generic service error inside <failure> must earn zero credit (AU-12)');
        assert.equal(serviceErrResult.proofs[0]?.onStartCommit, 'error');

        // (c) Generic Error without assertion phrasing inside <failure> -> zero credit!
        callIdx = 0;
        const genericErrResult = await proofChecks({
            git: realGit, root, config: baseConfig, punchList: dummyList, task: dummyTask, run: dummyRun, result: dummyResult,
            log: () => {},
            runCommand: async (_cmd, cwd) => {
                callIdx += 1;

                if (callIdx === 1) {
                    writeFileSync(join(cwd, 'report.xml'), '<testsuite tests="1"><testcase file="test/intended.test.mjs" name="enforces rule"/></testsuite>');

                    return { exitCode: 0, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'ge-1' };
                }

                writeFileSync(join(cwd, 'report.xml'), '<testsuite tests="1" failures="1"><testcase file="test/intended.test.mjs" name="enforces rule"><failure type="Error">downstream service outage</failure></testcase></testsuite>');

                return { exitCode: 1, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'ge-2' };
            },
        }, startCommit);

        assert.ok(genericErrResult.failures.length > 0, 'generic Error without assertion evidence inside <failure> must earn zero credit (AU-12)');
        assert.equal(genericErrResult.proofs[0]?.onStartCommit, 'error');

        // (d) Matching file + real assertion failure on start commit -> credited!
        callIdx = 0;
        const legitResult = await proofChecks({
            git: realGit, root, config: baseConfig, punchList: dummyList, task: dummyTask, run: dummyRun, result: dummyResult,
            log: () => {},
            runCommand: async (_cmd, cwd) => {
                callIdx += 1;

                if (callIdx === 1) {
                    writeFileSync(join(cwd, 'report.xml'), '<testsuite tests="1"><testcase file="test/intended.test.mjs" name="enforces rule"/></testsuite>');

                    return { exitCode: 0, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'ok-1' };
                }

                writeFileSync(join(cwd, 'report.xml'), '<testsuite tests="1" failures="1"><testcase file="test/intended.test.mjs" name="enforces rule"><failure type="AssertionError">expected 200 received 500</failure></testcase></testsuite>');

                return { exitCode: 1, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'ok-2' };
            },
        }, startCommit);

        assert.deepEqual(legitResult.failures, [], 'matching file and real assertion failure must earn credit');
        assert.equal(legitResult.proofs[0]?.onStartCommit, 'failed');

        // AU-14: Punch-list validation also rejects a read-only task requiring proveFirst + covers.
        const roProveReport = validatePunchListText(JSON.stringify({
            schemaVersion: 1,
            id: 'ro-prove',
            kind: 'bugfix',
            title: 'Read-only proveFirst check',
            goal: 'Reject read-only proveFirst.',
            authority: [{ path: 'docs/spec.md', governs: 'rules' }],
            requirements: [{ id: 'R-1', status: 'covered' }],
            tasks: [{
                id: 't1',
                title: 'Read-only check',
                mode: 'AUDIT',
                allowed: 'read-only',
                proveFirst: true,
                covers: ['R-1'],
                goal: 'Audit R-1.',
                steps: ['Inspect code.'],
                outcomes: ['Reported.'],
            }],
            done: ['Checked.'],
        }));

        assert.ok(
            roProveReport.findings.some((f) => f.severity === 'error' && /read-only task cannot require a start-commit red\/green proof/.test(f.message)),
            `expected read-only proveFirst error, got: ${JSON.stringify(roProveReport.findings)}`,
        );

        // Restore failure leaving detached HEAD throws ProofRestoreError so the run enters explicit recovery.
        const detachGit = Object.assign(Object.create(Git.prototype) as Git, realGit, {
            async atCommitWithPaths(): Promise<never> {
                realGit.detachAt(startCommit);
                throw new Error('restore switch failed');
            },
        });

        await assert.rejects(
            () => proofChecks({
                git: detachGit, root, config: baseConfig, punchList: dummyList, task: dummyTask, run: dummyRun, result: dummyResult,
                log: () => {},
                runCommand: async () => {
                    writeFileSync(join(root, 'report.xml'), '<testsuite tests="1"><testcase name="r1"/></testsuite>');

                    return { exitCode: 0, output: '', stdout: '', stderr: '', truncated: false, signal: null, timedOut: false, invocationId: 'id-2' };
                },
            }, startCommit),
            ProofRestoreError,
        );
    });

    it('enforces wall-clock deadlines, preserves separate streams, and cleans up owned descendants', async () => {
        assert.ok(Number.isFinite(DEFAULT_SHELL_TIMEOUT_MS) && DEFAULT_SHELL_TIMEOUT_MS > 0, 'production shell execution has a finite default deadline (AU-29)');
        const root = mkdtempSync(join(tmpdir(), 'ladstack-r5-exec-'));

        // Separate stdout/stderr + truncation metadata + cleanupConfirmed.
        const streams = await runShell('printf "OUT-DATA"; printf "ERR-DATA" >&2', root, caps, { direct: true });

        assert.equal(streams.exitCode, 0);
        assert.equal(streams.stdout, 'OUT-DATA');
        assert.equal(streams.stderr, 'ERR-DATA');
        assert.equal(streams.truncated, false);
        assert.equal(streams.timedOut, false);
        assert.equal(streams.signal, null);
        assert.equal(streams.cleanupConfirmed, true);
        assert.ok(streams.invocationId.length > 0);

        const truncated = await runShell('printf "0123456789ABCDEF"', root, caps, { direct: true, maxOutputChars: 8 });

        assert.equal(truncated.truncated, true);
        assert.equal(truncated.stdout.length, 8);

        // Wall-clock deadline kills a hanging command AND its owned background descendant before resolving!
        const timed = await runShell('sleep 30 & echo $!; sleep 30', root, caps, { direct: true, timeoutMs: 250, killGraceMs: 200 });

        assert.equal(timed.timedOut, true);
        assert.equal(timed.exitCode, 124);

        const childPid = Number(timed.stdout.trim().split('\n')[0]);

        assert.ok(Number.isInteger(childPid) && childPid > 0, `expected spawned descendant pid in stdout, got "${timed.stdout}"`);

        // Descendant must already be dead (absent or reaped/zombie) when runShell returns.
        let stillLive = true;

        try {
            process.kill(childPid, 0);

            if (existsSync(`/proc/${childPid}/stat`)) {
                const raw = readFileSync(`/proc/${childPid}/stat`, 'utf8');
                const state = raw.slice(raw.lastIndexOf(')') + 2).trimStart()[0];

                if (state === 'Z' || state === 'X' || state === 'x') stillLive = false;
            }
        } catch {
            stillLive = false;
        }

        assert.equal(stillLive, false, `owned descendant pid ${childPid} must be terminated before runShell returns`);
        assert.equal(timed.cleanupConfirmed, true);

        // AU-29: When the systemd user bus is unavailable, systemdUnitState MUST report 'unknown' (NEVER 'inactive')
        // and non-direct runShell MUST return cleanupConfirmed === false so verification holds instead of trusting cleanup!
        const brokenBusEnv: NodeJS.ProcessEnv = {
            ...process.env,
            DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/lad-bus-sock',
            XDG_RUNTIME_DIR: '/nonexistent/lad-runtime',
        };

        assert.equal(
            systemdUnitState('lad-cmd-probe.scope', brokenBusEnv),
            'unknown',
            'unreachable systemd user bus must yield unknown state rather than inactive (AU-29)',
        );

        const unobservable = await runShell('true', root, caps, { env: brokenBusEnv });

        assert.equal(
            unobservable.cleanupConfirmed,
            false,
            'non-direct runShell must return cleanupConfirmed: false when systemd bus observation fails (AU-29)',
        );
        assert.match(unobservable.stderr, /unconfirmed descendant process cleanup/);

        // Positive control on a working systemd user bus: confirmed inactive scope returns cleanupConfirmed: true!
        if (systemdScopesWork()) {
            const scoped = await runShell('true', root, caps);

            assert.equal(scoped.exitCode, 0, scoped.stderr);
            assert.equal(scoped.cleanupConfirmed, true, 'confirmed inactive systemd scope on working bus must return cleanupConfirmed: true');
        }
    });

    it('classifies Composer audit output fail-closed across the full severity and outage matrix', () => {
        assert.equal(classifyComposerAudit({ stdout: '{"advisories":{},"abandoned":{}}', stderr: 'Lando says hi!\n', exitCode: 0 }).status, 'clean');
        assert.equal(classifyComposerAudit({ stdout: '{"advisories":[]}', exitCode: 0 }).status, 'clean');

        const low = classifyComposerAudit({ stdout: '{"advisories":{"acme/lib":[{"severity":"low","title":"Minor info leak"}]}}', exitCode: 1 });
        assert.equal(low.status, 'advisory');
        assert.deepEqual(low.advisories, [{ package: 'acme/lib', severity: 'low', title: 'Minor info leak' }]);

        const crit = classifyComposerAudit({ stdout: '{"advisories":{"acme/lib":[{"severity":"critical","title":"RCE"},{"severity":"medium","title":"Med"}]}}', exitCode: 1 });
        assert.equal(crit.status, 'blocked');
        assert.deepEqual(crit.critical, ['acme/lib: RCE']);

        const abandoned = classifyComposerAudit({ stdout: '{"advisories":{},"abandoned":{"old/pkg":"new/pkg"}}', exitCode: 2 });
        assert.equal(abandoned.status, 'advisory');
        assert.deepEqual(abandoned.abandoned, ['old/pkg (replaced by new/pkg)']);

        assert.equal(classifyComposerAudit({ stdout: '{"advisories":{"acme/lib":[{"severity":"urgent","title":"Unknown"}]}}', exitCode: 1 }).status, 'unavailable');
        assert.equal(classifyComposerAudit({ stdout: '{"advisories":{}}', exitCode: 0, truncated: true }).status, 'unavailable');
        assert.equal(classifyComposerAudit({ stdout: '{"advisories":', exitCode: 0 }).status, 'unavailable');
        assert.equal(classifyComposerAudit({ stdout: '{"error":"network timeout"}', exitCode: 0 }).status, 'unavailable');
        assert.equal(classifyComposerAudit({ stdout: '{"advisories":{"a/b":[{"severity":"low","title":"x"}]}}', exitCode: 0 }).status, 'unavailable');
        assert.equal(classifyComposerAudit({ stdout: '{"advisories":{}}', exitCode: 1 }).status, 'unavailable');
        assert.equal(classifyComposerAudit({ stdout: '{"advisories":{}}', exitCode: 255 }).status, 'unavailable');

        // AU-30: Legacy criticalComposerAdvisories routes through the exact same strict report parser.
        assert.equal(classifyComposerAudit({ stdout: '{"advisories":[],"abandoned":42}', exitCode: 0 }).status, 'unavailable');
        assert.throws(() => criticalComposerAdvisories('{"advisories":[],"abandoned":42}'), /"abandoned" field has an unrecognized shape/);
        assert.throws(() => criticalComposerAdvisories('{"advisories":{"acme/lib":[{"severity":"critical"}]}}'), /missing a title/);
        assert.deepEqual(criticalComposerAdvisories('Lando\n{"advisories":[],"abandoned":{}}'), []);
    });

    it('enforces read-only Claude command flags, strict child env allowlist, and kernel bwrap confinement in streamRuntime (AU-1)', async () => {
        const roClaude = claudeCommand({
            cwd: '/tmp/ro-snap', message: '', sessionId: null, profile: findProfile('anthropic-opus-5.5')!, effort: 'xhigh',
            subagentModel: null, subagentEffort: null, schema: {}, allowed: 'read-only', readOnly: true,
            readDirectories: ['/docs'], writableDirectories: ['/tmp/note-box', '/tmp/ro-snap'], caps,
            feed: () => {}, transcript: () => {},
        });

        assert.equal(roClaude[roClaude.indexOf('--permission-mode') + 1], 'dontAsk');
        assert.equal(roClaude[roClaude.indexOf('--disallowedTools') + 1], 'Edit,MultiEdit,Write,NotebookEdit,Bash');
        assert.equal(roClaude.includes('/tmp/note-box'), true);
        assert.equal(roClaude.includes('/tmp/ro-snap'), false, 'read-only snapshot cwd must not be passed to --add-dir');

        // Strict allowlist strips arbitrary host/verifier secrets (VERIFIER_SECRET, DEPLOY_TOKEN, GH_TOKEN, etc.).
        const env = restrictedReadOnlyEnv({
            PATH: '/usr/bin',
            LANG: 'C.UTF-8',
            GIT_DIR: '/repo/.git',
            DOCKER_HOST: 'unix:///var/run/docker.sock',
            XDG_STATE_HOME: '/home/me/.local/state',
            GH_TOKEN: 'secret',
            NPM_TOKEN: 'secret2',
            VERIFIER_SECRET: 'top-secret-verifier-credential',
            DEPLOY_TOKEN: 'deploy-secret',
            OPENAI_API_KEY: 'openai-key',
            ANTHROPIC_API_KEY: 'anthropic-key',
        }, { LAD_NOTES: '/tmp/note-box/n.jsonl', TMPDIR: '/tmp/scratch' }, 'claude');

        assert.equal(env['PATH'], '/usr/bin');
        assert.equal(env['LANG'], 'C.UTF-8');
        assert.equal(env['LAD_NOTES'], '/tmp/note-box/n.jsonl');
        assert.equal(env['TMPDIR'], '/tmp/scratch');
        assert.equal(env['ANTHROPIC_API_KEY'], 'anthropic-key');
        assert.equal(env['OPENAI_API_KEY'], undefined, 'other runtime credentials must not leak');
        assert.equal(env['VERIFIER_SECRET'], undefined, 'synthetic verifier credential must be stripped by allowlist');
        assert.equal(env['DEPLOY_TOKEN'], undefined);
        assert.equal(env['GIT_DIR'], undefined);
        assert.equal(env['DOCKER_HOST'], undefined);
        assert.equal(env['XDG_STATE_HOME'], undefined);
        assert.equal(env['GH_TOKEN'], undefined);
        assert.equal(env['NPM_TOKEN'], undefined);

        // Real kernel `bwrap --ro-bind` enforcement via `streamRuntime`: same-UID chmod/write on source,
        // write to sibling occurrence notes, access to masked canonical repo, and leaked env secrets ALL fail!
        const sandboxBase = mkdtempSync(join(tmpdir(), 'lad-au1-bwrap-'));
        const sourceDir = join(sandboxBase, 'source');
        const canonicalDir = join(sandboxBase, 'canonical');
        const sharedNotesDir = join(sandboxBase, 'occ-notes');
        const noteBoxDir = join(sandboxBase, 'note-box');
        const scratchDir = join(sandboxBase, 'scratch');

        mkdirSync(sourceDir, { recursive: true });
        mkdirSync(join(canonicalDir, '.git'), { recursive: true });
        mkdirSync(sharedNotesDir, { recursive: true });
        mkdirSync(noteBoxDir, { recursive: true });
        mkdirSync(scratchDir, { recursive: true });
        writeFileSync(join(sourceDir, 'hello.txt'), 'original\n');
        writeFileSync(join(canonicalDir, 'secret-repo-file.txt'), 'canonical\n');
        writeFileSync(join(sharedNotesDir, 'sibling.jsonl'), '{"id":"N-1"}\n');

        const probeScript = [
            "const fs = require('node:fs');",
            "const path = require('node:path');",
            'const out = {};',
            "try { fs.chmodSync('hello.txt', 0o644); out.chmodSource = 'allowed'; } catch (e) { out.chmodSource = e.code; }",
            "try { fs.writeFileSync('hello.txt', 'pwned'); out.writeSource = 'allowed'; } catch (e) { out.writeSource = e.code; }",
            `try { fs.writeFileSync(${JSON.stringify(join(sharedNotesDir, 'sibling.jsonl'))}, 'pwned'); out.writeSiblingNotes = 'allowed'; } catch (e) { out.writeSiblingNotes = e.code; }`,
            `out.canonicalVisible = fs.existsSync(${JSON.stringify(join(canonicalDir, 'secret-repo-file.txt'))});`,
            "out.verifierSecret = process.env.VERIFIER_SECRET ?? null;",
            `fs.writeFileSync(${JSON.stringify(join(noteBoxDir, 'own.jsonl'))}, '{"id":"N-1"}\\n'); out.noteBoxWritable = true;`,
            `fs.writeFileSync(${JSON.stringify(join(scratchDir, 'tmp.txt'))}, 'ok'); out.scratchWritable = true;`,
            'console.log(JSON.stringify(out));',
        ].join(' ');
        const prevSecret = process.env['VERIFIER_SECRET'];

        process.env['VERIFIER_SECRET'] = 'host-verifier-secret-value';

        const records: Record<string, unknown>[] = [];

        try {
            const outcome = await streamRuntime(
                [process.execPath, '-e', probeScript],
                {
                    cwd: sourceDir,
                    message: '',
                    sessionId: null,
                    profile: findProfile('anthropic-opus-5.5')!,
                    effort: 'high',
                    subagentModel: null,
                    subagentEffort: null,
                    schema: {},
                    allowed: 'read-only',
                    readOnly: true,
                    readDirectories: [],
                    writableDirectories: [noteBoxDir, scratchDir],
                    scratchDirectory: scratchDir,
                    maskedPaths: [canonicalDir],
                    caps,
                    feed: () => {},
                    transcript: () => {},
                },
                (rec) => records.push(rec),
            );

            assert.equal(outcome.exitCode, 0, outcome.stderr);
            assert.equal(records.length, 1);
            assert.equal(records[0]?.['chmodSource'], 'EROFS', 'same-UID chmod on source must fail with kernel EROFS');
            assert.equal(records[0]?.['writeSource'], 'EROFS', 'writing to source must fail with kernel EROFS');
            assert.ok(
                records[0]?.['writeSiblingNotes'] === 'EROFS' || records[0]?.['writeSiblingNotes'] === 'ENOENT',
                `writing to shared occurrence notes dir must fail with EROFS or ENOENT, got ${String(records[0]?.['writeSiblingNotes'])}`,
            );
            assert.equal(readFileSync(join(sharedNotesDir, 'sibling.jsonl'), 'utf8'), '{"id":"N-1"}\n', 'sibling occurrence notes must remain completely untouched');
            assert.equal(records[0]?.['canonicalVisible'], false, 'canonical repo checkout must be masked inside read-only mount');
            assert.equal(records[0]?.['verifierSecret'], null, 'host VERIFIER_SECRET must not enter child process');
            assert.equal(records[0]?.['noteBoxWritable'], true, 'private per-task note box must be writable');
            assert.equal(records[0]?.['scratchWritable'], true, 'private scratch dir must be writable');
        } finally {
            if (prevSecret === undefined) delete process.env['VERIFIER_SECRET'];
            else process.env['VERIFIER_SECRET'] = prevSecret;
        }
    });

    it('runs read-only Codex turns inside bwrap with visible output-schema, isolated persistent CODEX_HOME, and warning-skipping stderr diagnostics', async (t) => {
        assert.equal(
            codexDiagnosticLine('WARNING: proceeding, even though we could not create PATH aliases: Read-only file system (os error 30)\nError: failed to initialize in-process app-server client: Read-only file system (os error 30)\n'),
            'Error: failed to initialize in-process app-server client: Read-only file system (os error 30)',
        );
        assert.equal(codexDiagnosticLine('WARNING: only a warning\n'), 'WARNING: only a warning');

        if (!bwrapReadOnlyWorks()) {
            t.skip('bwrap read-only mount namespace is unavailable in this environment');

            return;
        }

        const root = mkdtempSync(join(tmpdir(), 'ladstack-codex-ro-'));
        const sourceDir = join(root, 'source');
        const scratch1 = join(root, 'scratch-1');
        const scratch2 = join(root, 'scratch-2');
        const runtimeStateDir = join(root, 'readonly-state');
        const hostCodexHome = join(root, 'host-codex-home');
        const fakeCodex = join(root, 'fake-codex.mjs');

        mkdirSync(sourceDir, { recursive: true });
        mkdirSync(scratch1, { recursive: true });
        mkdirSync(scratch2, { recursive: true });
        mkdirSync(runtimeStateDir, { recursive: true });
        mkdirSync(hostCodexHome, { recursive: true });
        writeFileSync(join(hostCodexHome, 'auth.json'), JSON.stringify({ token: 'seeded-auth-token' }));
        writeFileSync(join(hostCodexHome, 'config.toml'), 'model = "gpt-5"\n');
        writeFileSync(fakeCodex, `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const schemaIdx = args.indexOf('--output-schema');
const schemaPath = schemaIdx >= 0 ? args[schemaIdx + 1] : '';
const schemaReadable = schemaPath !== '' && existsSync(schemaPath) && JSON.parse(readFileSync(schemaPath, 'utf8')).type === 'object';
const codexHome = process.env.CODEX_HOME ?? '';
const authSeeded = codexHome !== '' && existsSync(join(codexHome, 'auth.json')) && readFileSync(join(codexHome, 'auth.json'), 'utf8').includes('seeded-auth-token');
const addDirs = args.flatMap((v, i) => (v === '--add-dir' ? [args[i + 1]] : []));
const sessionsDir = join(codexHome, 'sessions');
mkdirSync(sessionsDir, { recursive: true });
const hadPriorSession = existsSync(join(sessionsDir, 'turn1.jsonl'));
writeFileSync(join(sessionsDir, 'turn1.jsonl'), '{"turn":1}\\n');
let hostCodexWrite = 'ok';
try { writeFileSync(${JSON.stringify(join(hostCodexHome, 'tampered.txt'))}, 'x'); } catch (e) { hostCodexWrite = e.code; }
const payload = { schemaReadable, authSeeded, codexHomeExposedAsAddDir: addDirs.includes(codexHome), hadPriorSession, hostCodexWrite };
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-ro-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(payload) } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
`);
        chmodSync(fakeCodex, 0o755);

        const prevCodexHome = process.env['CODEX_HOME'];
        process.env['CODEX_HOME'] = hostCodexHome;

        try {
            const turn1 = await codexDriver.turn({
                program: fakeCodex,
                cwd: sourceDir,
                message: 'audit turn 1',
                sessionId: null,
                profile: findProfile('openai-gpt-6.2-astra')!,
                effort: 'xhigh',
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

            assert.equal(turn1.error, null);
            assert.equal(turn1.sessionId, 'thread-ro-1');
            assert.deepEqual(turn1.output, {
                schemaReadable: true,
                authSeeded: true,
                codexHomeExposedAsAddDir: false,
                hadPriorSession: false,
                hostCodexWrite: 'EROFS',
            });

            // Turn 2 (e.g. blind audit disclosure or resume) uses a brand-new per-turn scratch dir
            // and MUST still see the persisted session inside runtimeStateDirectory/codex-home.
            const turn2 = await codexDriver.turn({
                program: fakeCodex,
                cwd: sourceDir,
                message: 'audit turn 2',
                sessionId: turn1.sessionId,
                profile: findProfile('openai-gpt-6.2-astra')!,
                effort: 'xhigh',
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

            assert.equal(turn2.error, null);
            assert.deepEqual(turn2.output, {
                schemaReadable: true,
                authSeeded: true,
                codexHomeExposedAsAddDir: false,
                hadPriorSession: true,
                hostCodexWrite: 'EROFS',
            });
            assert.equal(existsSync(join(hostCodexHome, 'tampered.txt')), false);
        } finally {
            if (prevCodexHome === undefined) delete process.env['CODEX_HOME'];
            else process.env['CODEX_HOME'] = prevCodexHome;
        }
    });

    it('transforms canonical runtimeResultSchema and phaseWire schemas into OpenAI-strict schemas and strips nullable optional nulls on decode', () => {
        const assertStrict = (node: unknown, path: string[] = []): void => {
            if (node === null || typeof node !== 'object') return;
            if (Array.isArray(node)) {
                node.forEach((entry, index) => assertStrict(entry, [...path, String(index)]));

                return;
            }
            const obj = node as Record<string, unknown>;

            if (obj['properties'] !== null && typeof obj['properties'] === 'object') {
                const props = Object.keys(obj['properties'] as Record<string, unknown>);
                const req = new Set(Array.isArray(obj['required']) ? (obj['required'] as string[]) : []);

                assert.equal(obj['additionalProperties'], false, `${path.join('.')}: additionalProperties must be false`);
                for (const prop of props) {
                    assert.ok(req.has(prop), `${path.join('.')}: required must include ${prop}`);
                }
            }
            for (const forbidden of ['oneOf', 'prefixItems', 'uniqueItems', '$schema', '$id']) {
                assert.equal(forbidden in obj, false, `${path.join('.')}: forbidden OpenAI strict keyword ${forbidden}`);
            }
            for (const [k, v] of Object.entries(obj)) assertStrict(v, [...path, k]);
        };

        assertStrict(codexStrictSchema(runtimeResultSchema));
        for (const mode of ['FEATURE_IMPLEMENTATION', 'CLOSING_AUDIT', 'REMEDIATION', 'AUDIT_BRIEF'] as const) {
            const contract = phaseContractForTask({
                mode,
                allowed: mode === 'CLOSING_AUDIT' || mode === 'AUDIT_BRIEF' ? 'read-only' : 'code',
                playbookDigest: 'a'.repeat(64),
                expectedStepNumbers: [],
                hasDomains: false,
                expectedHandles: [],
                expectedFindingIds: mode === 'REMEDIATION' ? ['F-1'] : [],
                expectedPaths: ['app/Foo.php'],
                isFirstAudit: mode === 'CLOSING_AUDIT',
                linkQuestions: mode === 'REMEDIATION',
            });

            assertStrict(codexStrictSchema(phaseWire(contract).runtimeSchema as unknown as Record<string, unknown>));
        }

        // Round-trip: Codex emits explicit nulls for widened optional fields (findingRefs, dispositionOnly, kind, stepId);
        // normalizeCodexOutput must strip those nulls so canonical AJV resultShape accepts the payload cleanly.
        const rawFromCodex = {
            status: 'needs_input',
            summary: 'Need a choice.',
            questions: [{
                question: 'Which option?',
                options: ['A', 'B'],
                recommendation: 'A',
                recommended: 0,
                findingRefs: null,
                dispositionOnly: null,
                kind: null,
            }],
            decisions: [],
            guidanceUsed: [],
            steps: [],
            findings: [],
            domainChecks: [],
            dependenciesAdded: [],
            commitMessage: null,
            commits: [],
            noChange: null,
            notes: [],
            noteReview: [],
            findingReview: [],
            coverage: [],
            brief: [],
            story: [],
            requirementReview: [],
            walk: [{
                stepId: null,
                step: 'Step 1',
                verdict: 'holds',
                evidence: 'app/Foo.php:10',
                finding: null,
                missingEvidence: null,
                negativeSearch: null,
            }],
            handoff: null,
        };
        const normalized = normalizeCodexOutput(rawFromCodex, runtimeResultSchema) as Record<string, unknown>;

        assert.equal(resultShape(normalized), true, JSON.stringify(resultShape.errors));
        const q0 = (normalized['questions'] as Record<string, unknown>[])[0]!;
        const w0 = (normalized['walk'] as Record<string, unknown>[])[0]!;

        assert.equal('findingRefs' in q0, false);
        assert.equal('dispositionOnly' in q0, false);
        assert.equal('kind' in q0, false);
        assert.equal('stepId' in w0, false);
        assert.equal(w0['missingEvidence'], null);
    });
});
