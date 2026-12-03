import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { playbookStepCount } from '../src/guidance.ts';
import { decodePhase, phaseContractForTask, phaseWire, stepProblems, taskResultProblems } from '../src/result.ts';
import type { TaskResult } from '../src/result.ts';
import { resultPhaseShape, resultSchema } from '../src/schemas.ts';
import { compileV1ListTarget, createActiveV1ContinuationOverlay, readArchivedRunState } from '../src/state.ts';
import type { RunState } from '../src/state.ts';

function doneResult(): TaskResult {
    return {
        status: 'done',
        summary: 'Added the Post aggregate and its repository.',
        questions: [],
        guidanceUsed: [{ file: 'modes/FEATURE_IMPLEMENTATION.md', why: 'The task mode.' }],
        steps: [
            { step: 1, status: 'done', evidence: 'No Post aggregate existed.' },
            { step: 2, status: 'skipped', evidence: 'The task names no spec rows.' },
        ],
        findings: [],
        dependenciesAdded: [],
        commitMessage: null,
        commits: [],
        decisions: [],
        domainChecks: [],
        noteReview: [], findingReview: [], coverage: [], brief: [], story: [], requirementReview: [], walk: [{ step: 'The operator does the work.', verdict: 'holds', evidence: 'app/Work.php:1 does it.', finding: null }],
        noChange: null,
        notes: [],
        handoff: null,
    };
}

describe('playbook steps', () => {
    it('accepts one entry per step, in order, each with evidence', () => {
        assert.deepEqual(stepProblems(doneResult(), 2), []);
    });

    it('names a missing or extra step', () => {
        assert.deepEqual(stepProblems(doneResult(), 3), [
            'result.steps: lists steps 1, 2, but the playbook has steps 1 to 3; give each one entry, in order',
        ]);
    });

    it('requires evidence for a skipped step', () => {
        const result = doneResult();
        result.steps[1] = { step: 2, status: 'skipped', evidence: ' ' };

        assert.deepEqual(stepProblems(result, 2), ['result.steps: step 2 is skipped without evidence']);
    });

    it('counts the numbered steps in a playbook', () => {
        assert.equal(playbookStepCount('FEATURE_IMPLEMENTATION'), 9);
        assert.equal(playbookStepCount('SPEC_TO_PUNCHLIST'), 11);
        assert.equal(playbookStepCount('CLOSING_AUDIT'), 10);
        assert.equal(playbookStepCount('AUDIT_BRIEF'), 7);
        assert.equal(playbookStepCount('REMEDIATION'), 7);
    });
});

describe('task result', () => {
    it('accepts a finished task', () => {
        assert.deepEqual(taskResultProblems(doneResult()), []);
    });

    it('requires a question when the agent needs input', () => {
        assert.deepEqual(taskResultProblems({ ...doneResult(), status: 'needs_input' }), [
            'result.questions: status needs_input requires at least one question',
        ]);

        const question = { question: 'Who may publish?', options: ['Authors', 'Editors'], recommendation: 'Editors: authors draft, editors publish.', recommended: 1 };
        assert.deepEqual(taskResultProblems({ ...doneResult(), status: 'needs_input', questions: [question] }), []);
    });

    it('requires every field, so the schema works with strict structured output', () => {
        const { commitMessage: _commitMessage, ...result } = doneResult();

        assert.deepEqual(taskResultProblems(result), ['result: missing required field "commitMessage"']);
    });

    it('lets a path be in one listed commit only, and each commit hold a path', () => {
        const commit = (message: string, paths: string[]): { message: string; paths: string[] } => ({ message, paths });

        assert.deepEqual(taskResultProblems({ ...doneResult(), commits: [commit(':bug: Fix A', ['a.php']), commit(':bug: Fix B', ['b.php'])] }), []);
        assert.deepEqual(taskResultProblems({ ...doneResult(), commits: [commit(':bug: Fix A', ['a.php', 'c.php']), commit(':bug: Fix B', ['c.php'])] }), [
            'result.commits: c.php is in more than one commit; a path can be in one commit only, so put the fixes that change it in one commit',
        ]);
        assert.deepEqual(taskResultProblems({ ...doneResult(), commits: [commit(':bug: Fix A', [])] }), ['result.commits: each commit must list at least one path']);
    });

    it('requires each finding to state its conditions and its likelihood, apart from its severity', () => {
        const finding = { id: 'F-1', lens: 'SECURITY', severity: 'critical', confidence: 'confirmed', title: 'A guest skips the terms.', affects: 'A reader sees the wrong greeting.', trigger: 'A reader opens the page.', location: 'app/Http/Middleware/Terms.php:12', fixed: false, proofTest: null };
        const rated = { ...finding, conditions: 'An old browser, in the minutes after a deployment.', likelihood: 'rare' };

        assert.deepEqual(taskResultProblems({ ...doneResult(), findings: [rated] }), []);
        assert.match(taskResultProblems({ ...doneResult(), findings: [finding] }).join('\n'), /missing required field "conditions"/);
        assert.match(taskResultProblems({ ...doneResult(), findings: [{ ...rated, likelihood: 'unlikely' }] }).join('\n'), /likelihood/);
    });

    it('rejects unknown fields', () => {
        assert.deepEqual(taskResultProblems({ ...doneResult(), confidence: 0.9 }), ['result: unknown field "confidence"']);
    });

    it('uses only keywords that Claude Code, Codex, and Grok Build all accept', () => {
        const allowed = new Set(['$schema', '$id', 'title', 'description', 'type', 'properties', 'required', 'additionalProperties', 'items', 'enum']);
        const used = new Set<string>();
        const collect = (node: unknown, isPropertyMap: boolean): void => {
            if (node === null || typeof node !== 'object' || Array.isArray(node)) {
                return;
            }

            for (const [key, value] of Object.entries(node)) {
                if (!isPropertyMap) {
                    used.add(key);
                }

                collect(value, !isPropertyMap && key === 'properties');
            }
        };

        collect(resultSchema, false);

        assert.deepEqual([...used].filter((keyword) => !allowed.has(keyword)), []);
    });
});

describe('Wave 1 phase schema projection, decodePhase, and v1 compatibility (PL-1 R-2)', () => {
    it('projects closed phase schemas, rejects reserved extra collisions, and decodes progress/proposal/ask/blocked replies [pl-1:R-2]', () => {
        assert.equal(resultPhaseShape({ reply: { status: 'blocked', summary: 'Blocked on external API.' } }), true);

        // 1. Audit brief phase only requires summary, steps, guidanceUsed, brief, story — NOT all 21 v1 fields!
        const briefContract = phaseContractForTask({
            mode: 'AUDIT_BRIEF',
            allowed: 'read-only',
            playbookDigest: 'a'.repeat(64),
            expectedStepNumbers: [1, 2],
            linkQuestions: true,
        });
        const projected = phaseWire(briefContract);

        assert.equal(Object.hasOwn(projected.runtimeSchema, '$schema'), false, 'runtimeSchema must strip $schema');
        assert.equal(Object.hasOwn(projected.runtimeSchema, '$id'), false, 'runtimeSchema must strip $id');
        assert.match(projected.schemaDigest, /^[a-f0-9]{64}$/);

        const decodedProposal = decodePhase(briefContract, {
            reply: {
                status: 'done',
                summary: 'Mapped all requirements.',
                steps: [
                    { step: 1, status: 'done', evidence: 'Read spec.' },
                    { step: 2, status: 'done', evidence: 'Wrote story.' },
                ],
                guidanceUsed: [{ file: 'modes/AUDIT_BRIEF.md', why: 'Mode.' }],
                brief: [{ subject: 'R-1', claim: 'Holds.', loci: ['a.ts:1'], conditions: 'none', questions: ['Does it hold?'] }],
                story: ['Step 1', 'Step 2', 'Step 3'],
            },
        });

        assert.equal(decodedProposal.ok, true);
        if (decodedProposal.ok && decodedProposal.kind === 'proposal') {
            assert.equal(decodedProposal.presentFields.has('brief'), true);
            assert.equal(decodedProposal.presentFields.has('findings'), false, 'omitted inapplicable fields stay absent from presentFields');
            assert.equal(decodedProposal.result.brief?.length, 1);
        }

        // 2. Duplicate field in `extra` throws immediately.
        assert.throws(
            () => phaseWire({ ...briefContract, extra: { summary: { type: 'string' } } }),
            /duplicate field/i,
        );

        // 3. linkQuestions enforces 1-to-1 subjects rows on needs_input.
        const decodedAsk = decodePhase(briefContract, {
            reply: {
                status: 'needs_input',
                summary: 'Need clarification.',
                questions: [{ question: 'Accept F-1?', options: ['Accept', 'Fix'], recommendation: 'Accept', recommended: 0 }],
                subjects: [{ questionIndex: 0, findingRefs: ['F-1'] }],
            },
        });
        assert.equal(decodedAsk.ok, true);
        if (decodedAsk.ok) assert.equal(decodedAsk.kind, 'needs_input');

        const badAsk = decodePhase(briefContract, {
            reply: {
                status: 'needs_input',
                summary: 'Missing subject row.',
                questions: [{ question: 'Accept F-1?', options: ['Accept', 'Fix'], recommendation: 'Accept', recommended: 0 }],
                subjects: [],
            },
        });
        assert.equal(badAsk.ok, false);

        // 4. Notes review enforces exact bijection across all 4 dispositions including no-action and judge.
        const notesContract = phaseContractForTask({
            mode: 'NOTES_REVIEW',
            allowed: 'read-only',
            playbookDigest: 'b'.repeat(64),
            expectedStepNumbers: [1],
            expectedHandles: ['N-1', 'N-2'],
        });
        const notesOk = decodePhase(notesContract, {
            reply: {
                status: 'done',
                summary: 'Reviewed notes.',
                steps: [{ step: 1, status: 'done', evidence: 'Checked N-1 and N-2.' }],
                guidanceUsed: [],
                noteReview: [
                    { note: 'N-1', status: 'no-action', evidence: 'Intentional design.' },
                    { note: 'N-2', status: 'judge', evidence: 'Needs operator call.' },
                ],
            },
        });
        assert.equal(notesOk.ok, true);

        const notesMissing = decodePhase(notesContract, {
            reply: {
                status: 'done',
                summary: 'Forgot N-2.',
                steps: [{ step: 1, status: 'done', evidence: 'Checked N-1.' }],
                guidanceUsed: [],
                noteReview: [{ note: 'N-1', status: 'resolved', evidence: 'Done.' }],
            },
        });
        assert.equal(notesMissing.ok, false);

        // 5. Non-terminal progress phases (`locate`, `predict`, `diagnose`, `audit` with `cold`).
        const locateContract = phaseContractForTask({
            mode: 'BUG_FIX',
            allowed: 'code',
            phase: 'locate',
            playbookDigest: 'c'.repeat(64),
            expectedStepNumbers: [],
        });
        const decodedLocate = decodePhase(locateContract, {
            reply: { symbolRefs: ['runner/src/run.ts:drive'], missingContext: [] },
        });
        assert.equal(decodedLocate.ok, true);
        if (decodedLocate.ok) assert.equal(decodedLocate.kind, 'progress');
    });

    it('preserves archived v1 bytes/result-only notes, compiles new v1 lists, and overlays active v1 sessions [pl-1:R-2]', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lad-pl1-v1compat-'));

        try {
            // Entry Point 1: Archived v1 — unknown field, absent-vs-null, and result-only note preserved verbatim with zero disk mutation.
            const archivedJson = JSON.stringify({
                runId: '20261120-090000',
                repository: '/legacy/repo',
                createdAt: '2026-11-20T09:00:00.000Z',
                status: 'done',
                reason: null,
                legacyUnknownField: { preserved: true },
                punchLists: [{
                    file: '/legacy/list.json',
                    digest: '1'.repeat(64),
                    id: 'legacy-list',
                    branch: 'bugfix/legacy-list',
                    base: 'develop',
                    after: 'merge',
                    status: 'done',
                    tasks: [{
                        id: 'fix',
                        profile: 'anthropic-opus-5.5',
                        status: 'done',
                        sessionId: 'legacy-sess-1',
                        startCommit: 'a'.repeat(40),
                        endCommit: 'b'.repeat(40),
                        rounds: 0,
                        turns: 2,
                        result: {
                            ...doneResult(),
                            notes: ['Result-only legacy note that must survive intact.'],
                            handoff: null,
                        },
                        questions: [],
                        runnerQuestion: false,
                        nextMessage: null,
                        failures: [],
                        approvedPackages: [],
                        pendingApproval: [],
                        reverify: false,
                    }],
                }],
            }, null, 2);
            const rawEvents = '{"type":"start","at":"2026-11-20T09:00:00Z"}\n{"type":"done","at":"2026-11-20T09:05:00Z"}\n';

            writeFileSync(join(dir, 'state.json'), archivedJson);
            writeFileSync(join(dir, 'events.jsonl'), rawEvents);

            const archived = readArchivedRunState(dir);

            assert.equal(archived.rawStateBytes, archivedJson);
            assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), archivedJson, 'archived state.json must never be mutated');
            assert.equal(archived.rawEventsBytes, rawEvents);
            assert.ok(archived.eventsDigest !== null);
            assert.deepEqual(archived.rawEventLines, rawEvents.trim().split('\n'));
            assert.deepEqual(archived.rawState['legacyUnknownField'], { preserved: true });
            assert.equal(archived.resultOnlyNotes.length, 1);
            assert.equal(archived.resultOnlyNotes[0]!.notes[0], 'Result-only legacy note that must survive intact.');

            // Trailing newline difference MUST produce distinct rawEventsBytes and eventsDigest!
            const dirNoLf = mkdtempSync(join(tmpdir(), 'lad-pl1-v1-nolf-'));

            try {
                writeFileSync(join(dirNoLf, 'state.json'), archivedJson);
                writeFileSync(join(dirNoLf, 'events.jsonl'), rawEvents.replace(/\n$/, ''));
                const archivedNoLf = readArchivedRunState(dirNoLf);

                assert.notEqual(archivedNoLf.rawEventsBytes, archived.rawEventsBytes);
                assert.notEqual(archivedNoLf.eventsDigest, archived.eventsDigest);
            } finally {
                rmSync(dirNoLf, { recursive: true, force: true });
            }

            // Entry Point 2: New run from v1 list -> validates v1 list & compiles CompilationTarget.
            const v1ListText = JSON.stringify({
                schemaVersion: 1,
                id: 'v1-new',
                kind: 'bugfix',
                after: 'hold',
                title: 'V1 list',
                goal: 'Compile target from v1 list.',
                authority: [{ path: 'ladstack.json', governs: 'config' }],
                tasks: [{
                    id: 'only',
                    title: 'Only task',
                    mode: 'AUDIT',
                    allowed: 'read-only',
                    steps: ['Check invariants.'],
                    outcomes: ['Checked.'],
                }],
            });
            const compiled = compileV1ListTarget({
                listText: v1ListText,
                runId: 'run-v1-new',
                occurrence: 0,
                taskId: 'only',
                attempt: 1,
                baseOid: 'c'.repeat(40),
                controls: {
                    list: '0'.repeat(64), authority: '0'.repeat(64), policy: '0'.repeat(64),
                    deployment: '0'.repeat(64), inventory: '0'.repeat(64), registry: '0'.repeat(64),
                    environment: '0'.repeat(64), generation: 1,
                },
                execution: {
                    profileId: 'anthropic-opus-5.5', producer: 'anthropic', family: 'opus',
                    model: 'claude-opus-4-6', build: '1', quantization: null,
                    tier: 'frontier', transport: 'desktop', runtime: 'claude', effort: 'high',
                },
                playbookDigest: 'd'.repeat(64),
                expectedStepNumbers: [1, 2],
            });

            assert.equal(compiled.rawListText, v1ListText);
            assert.equal(compiled.punchList.schemaVersion, 1);
            assert.deepEqual(compiled.target.key, ['run-v1-new', 0, 'only', 1]);
            assert.equal(compiled.target.contract.phase, 'audit');

            // compileV1ListTarget rejects v2 lists and duplicate task IDs.
            assert.throws(
                () => compileV1ListTarget({
                    listText: v1ListText.replace('"schemaVersion":1', '"schemaVersion":2'),
                    runId: 'r', occurrence: 0, taskId: 'only', attempt: 1, baseOid: 'c'.repeat(40),
                    controls: compiled.target.controls, execution: compiled.target.execution,
                    playbookDigest: 'd'.repeat(64), expectedStepNumbers: [1],
                }),
                /schemaVersion 1/i,
            );
            const dupV1 = JSON.stringify({
                ...JSON.parse(v1ListText),
                tasks: [JSON.parse(v1ListText).tasks[0], JSON.parse(v1ListText).tasks[0]],
            });
            assert.throws(
                () => compileV1ListTarget({
                    listText: dupV1,
                    runId: 'r', occurrence: 0, taskId: 'only', attempt: 1, baseOid: 'c'.repeat(40),
                    controls: compiled.target.controls, execution: compiled.target.execution,
                    playbookDigest: 'd'.repeat(64), expectedStepNumbers: [1],
                }),
                /invalid v1 punch list/i,
            );

            // Entry Point 3: Active v1 continuation overlay derives persisted inboxDone, deep-clones nested state,
            // refuses active driver, and surfaces unknown authority/containment preconditions.
            const activeState: RunState = {
                ...archived.state,
                status: 'needs_input',
                inboxDone: 7,
                punchLists: [{
                    ...archived.state.punchLists[0]!,
                    tasks: [{
                        ...archived.state.punchLists[0]!.tasks[0]!,
                        status: 'needs_input',
                        questions: [{ question: 'Should we keep UTC?', options: ['Yes', 'No'], recommendation: 'Yes', recommended: 0 }],
                        steers: ['Keep it minimal.'],
                        reverify: true,
                    }],
                }],
            };
            assert.throws(
                () => createActiveV1ContinuationOverlay({ state: activeState, occurrence: 0, taskId: 'fix', driverActive: true }),
                /still active/i,
            );

            const overlay = createActiveV1ContinuationOverlay({
                state: activeState,
                occurrence: 0,
                taskId: 'fix',
            });

            // Mutating source question options AFTER creating overlay must NOT mutate overlay!
            activeState.punchLists[0]!.tasks[0]!.questions[0]!.options.push('Mutated');

            assert.equal(overlay.wireContract, 'v1', 'started legacy session retains negotiated v1 wire contract');
            assert.equal(overlay.sessionId, 'legacy-sess-1');
            assert.equal(overlay.questions.length, 1);
            assert.deepEqual(overlay.questions[0]!.options, ['Yes', 'No']);
            assert.deepEqual(overlay.steers, ['Keep it minimal.']);
            assert.equal(overlay.inboxCursor, 7, 'persisted inboxDone cursor must be preserved');
            assert.equal(overlay.reverify, true);
            assert.equal(overlay.missingConditions.length, 2, 'unspecified authority and containment status must both be surfaced');

            // decodePhase rejects unknown linked finding ref, empty remediation findingReview, and wrong coverage path!
            const remContract = phaseContractForTask({
                mode: 'REMEDIATION',
                allowed: 'code',
                playbookDigest: 'b'.repeat(64),
                expectedStepNumbers: [1],
                expectedFindingIds: ['F-1'],
                linkQuestions: true,
            });
            const badAsk = decodePhase(remContract, {
                reply: {
                    status: 'needs_input',
                    summary: 'Need guidance',
                    questions: [{ question: 'Fix?', options: ['Yes', 'No'], recommendation: 'Yes', recommended: 0 }],
                    subjects: [{ questionIndex: 0, findingRefs: ['UNKNOWN-99'] }],
                },
            });
            assert.equal(badAsk.ok, false, 'unknown linked findingRef must be rejected');

            const emptyRem = decodePhase(remContract, {
                reply: {
                    status: 'done',
                    summary: 'Done',
                    steps: [{ step: 1, status: 'done', evidence: 'Checked' }],
                    guidanceUsed: [],
                    dependenciesAdded: [],
                    findingReview: [],
                    noChange: null,
                },
            });
            assert.equal(emptyRem.ok, false, 'empty remediation findingReview with routed F-1 must be rejected');

            const auditContract = phaseContractForTask({
                mode: 'AUDIT',
                allowed: 'read-only',
                playbookDigest: 'b'.repeat(64),
                expectedStepNumbers: [1],
                expectedPaths: ['src/pay.ts'],
            });
            const wrongCoverage = decodePhase(auditContract, {
                reply: {
                    status: 'done',
                    summary: 'Audit complete',
                    steps: [{ step: 1, status: 'done', evidence: 'Audited' }],
                    guidanceUsed: [],
                    findings: [],
                    coverage: [{ path: 'src/other.ts', units: ['foo'], checks: 'checked', result: 'ok' }],
                    requirementReview: [],
                    story: [],
                    walk: [],
                    noChange: null,
                },
            });
            assert.equal(wrongCoverage.ok, false, 'coverage naming wrong path must be rejected');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
