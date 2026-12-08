import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { auditManifest, BlindAuditSession, briefFor, briefLines, briefProblems, briefSubjects, checkBlindSessionFirewall, manifestLines, requirementReviewProblems, requirementsToJudge, sealAuditBrief, sealStorySteps, storyStepId, walkProblems } from '../src/audit.ts';
import { defaultRiskBar } from '../src/risk.ts';
import type { RepositoryConfig } from '../src/config.ts';
import { taskPrompt } from '../src/prompt.ts';
import { auditBriefTask, buildTasks, firstAuditId, tailIds, validatePunchListText } from '../src/punch-list.ts';
import type { PunchList, Task } from '../src/punch-list.ts';
import type { TaskResult } from '../src/result.ts';
import type { PunchListRun, TaskRun } from '../src/state.ts';

const build = (id: string, covers: string[] = []): Task => ({ id, title: `Build ${id}`, mode: 'FEATURE_IMPLEMENTATION', goal: `${id} works.`, allowed: 'code', steps: ['Build it.'], outcomes: ['It works.'], checks: ['true'], ...(covers.length === 0 ? {} : { covers }) });
const brief = (overrides: Partial<Task> = {}): Task => ({ id: 'audit-brief', title: 'Write the audit brief', mode: 'AUDIT_BRIEF', profile: 'google-gemini-4-neon', effort: 'xhigh', goal: 'The audit has a brief.', allowed: 'read-only', steps: ['Write it.'], outcomes: ['Each requirement has an entry.'], ...overrides });
const audit = (id: string): Task => ({ id, title: 'Audit', mode: 'CLOSING_AUDIT', profile: 'openai-gpt-6.2-astra', effort: 'xhigh', goal: 'The work is audited.', allowed: 'read-only', steps: ['Audit.'], outcomes: ['Each finding is listed.'] });
const remediation = (id: string, profile: string): Task => ({ id, title: 'Remediate', mode: 'REMEDIATION', profile, effort: 'xhigh', goal: 'Each finding is fixed.', allowed: 'code', steps: ['Fix.'], outcomes: ['Each finding is settled.'], checks: ['true'] });

/** Two build tasks, a brief on Neon, and two audit pairs. */
function punchList(tasks?: Task[]): PunchList {
    return {
        schemaVersion: 1, id: 'pay', kind: 'feature', title: 'Pay', goal: 'Each person is paid once.', authority: [{ path: 'ladstack.json', governs: 'everything' }],
        requirements: [
            { id: 'R-1', summary: 'A person is paid once for an hour.', severity: 'critical', status: 'covered' },
            { id: 'R-2', summary: 'A manager sees the total.', status: 'covered' },
            { id: 'R-3', summary: 'An export exists.', status: 'deferred', reason: 'Later.' },
        ],
        defaults: { profile: 'anthropic-opus-5.5' },
        tasks: tasks ?? [build('rules', ['R-1']), build('page', ['R-2']), brief(), audit('audit'), remediation('remediate', 'google-gemini-4-neon'), audit('audit-fixes'), remediation('remediate-fixes', 'anthropic-opus-5.5')],
    };
}

const errorsOf = (document: PunchList): string[] => validatePunchListText(JSON.stringify(document)).findings.filter((finding) => finding.severity === 'error').map((finding) => `${finding.where}: ${finding.message}`);

function taskRun(id: string, overrides: Partial<TaskRun> = {}): TaskRun {
    return {
        id, profile: 'anthropic-opus-5.5', status: 'done', sessionId: 's', startCommit: `${id}-start`, endCommit: `${id}-end`, rounds: 0, turns: 1, result: null,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false, ...overrides,
    };
}

function result(overrides: Partial<TaskResult> = {}): TaskResult {
    return {
        status: 'done', summary: 'Done.', questions: [], guidanceUsed: [], steps: [], findings: [], dependenciesAdded: [], commitMessage: null, commits: [], decisions: [], domainChecks: [],
        noChange: null, notes: [], noteReview: [], findingReview: [], coverage: [], brief: [], story: [], requirementReview: [], walk: [], handoff: null, ...overrides,
    };
}

const entry = (subject: string, overrides: Partial<NonNullable<TaskResult['brief']>[number]> = {}): NonNullable<TaskResult['brief']>[number] => ({
    subject, claim: 'A person is paid once for an hour.', loci: ['app/Pay.php:12 Pay::total'], conditions: 'minutes > 0, and status === paid', questions: ['Does Pay::total at app/Pay.php:12 count a kept shift twice?'], ...overrides,
});

/** Files changed by each task's commits, by the task's start commit. */
const git = { changedPathsBetween: (from: string): string[] => ({ 'rules-start': ['app/Pay.php', 'tests/PayTest.php'], 'page-start': ['app/Pay.php', 'resources/pay.blade.php'], 'remediate-start': ['app/Pay.php'] }[from] ?? []) };

describe('an audit brief in a punch list', () => {
    it('is the task right before the first audit, read-only, on another vendor than the audit', () => {
        const document = punchList();

        assert.deepEqual(errorsOf(document), []);
        assert.equal(auditBriefTask(document)?.id, 'audit-brief');
        assert.equal(firstAuditId(document), 'audit');
        assert.deepEqual(buildTasks(document).map((task) => task.id), ['rules', 'page']);
        assert.deepEqual(tailIds(document), ['audit-brief', 'audit', 'remediate', 'audit-fixes', 'remediate-fixes'], 'a new model for every task leaves the brief on its own');

        const early = punchList();

        early.tasks = [early.tasks[0]!, brief(), ...early.tasks.filter((task) => task.id !== 'audit-brief').slice(1)];
        assert.match(errorsOf(early).join('\n'), /tasks\[1\] \(audit-brief\): an AUDIT_BRIEF task is right before the first CLOSING_AUDIT task/);
        assert.match(errorsOf(punchList([build('rules'), build('page'), brief({ allowed: 'code', checks: ['true'] }), audit('audit'), remediation('remediate', 'google-gemini-4-neon')])).join('\n'), /an audit brief maps the code and changes no file, so allowed is read-only/);
        assert.match(errorsOf(punchList([build('rules'), build('page'), brief({ profile: 'openai-gpt-6-astra' }), audit('audit'), remediation('remediate', 'google-gemini-4-neon')])).join('\n'), /the audit brief, audit-brief, would run on openai-gpt-6-astra, which is from openai, like the audit's openai-gpt-6\.2-astra/);

        const unnamed = brief();

        delete unnamed.profile;
        assert.match(errorsOf(punchList([build('rules'), build('page'), unnamed, audit('audit'), remediation('remediate', 'google-gemini-4-neon')])).join('\n'), /the audit brief must name a profile, from a vendor other than the audit's/);
        // A punch list with no brief is as valid as before.
        assert.deepEqual(errorsOf(punchList(punchList().tasks.filter((task) => task.id !== 'audit-brief'))), []);
    });
});

describe('the manifest of an audit', () => {
    const document = punchList();
    const run = { id: 'pay', branch: 'feature/pay', base: 'develop', tasks: [taskRun('rules'), taskRun('page'), taskRun('audit-brief', { startCommit: 'page-end', endCommit: 'page-end' }), taskRun('audit', { status: 'pending' }), taskRun('remediate'), taskRun('audit-fixes', { status: 'pending' })] } as unknown as PunchListRun;

    it('groups the changed files by the task that changed them, with the requirements each task delivers', () => {
        const expected = [
            { task: 'rules', title: 'Build rules', requirements: ['R-1'], range: 'rules-start..rules-end', paths: ['app/Pay.php', 'tests/PayTest.php'] },
            { task: 'page', title: 'Build page', requirements: ['R-2'], range: 'page-start..page-end', paths: ['app/Pay.php', 'resources/pay.blade.php'] },
        ];

        assert.deepEqual(auditManifest(git, document, run, 'audit-brief'), expected);
        assert.deepEqual(auditManifest(git, document, run, 'audit'), expected, 'the first audit gets the same manifest as the brief, and the brief is not in it');
        assert.deepEqual(auditManifest(git, document, run, 'audit-fixes'), [{ task: 'remediate', title: 'Remediate', requirements: [], range: 'remediate-start..remediate-end', paths: ['app/Pay.php'] }]);
        assert.deepEqual(auditManifest(git, document, run, 'rules'), [], 'a task that audits nothing gets no manifest');
        assert.deepEqual(manifestLines(expected).slice(0, 7), ['**1. `rules`: Build rules**', '', '- Requirements: R-1', '- Commits: `rules-start..rules-end`', '- Files (2):', '  - `app/Pay.php`', '  - `tests/PayTest.php`']);
        assert.deepEqual(manifestLines([]), ['No earlier task made a commit, so there is no file to list.']);
    });

    it('names what a brief must cover and what a first audit must judge', () => {
        const defaultBrief = briefSubjects(document, buildTasks(document));
        const defaultJudged = requirementsToJudge(document, 'audit');

        assert.deepEqual(defaultBrief.slice(0, 2), [{ id: 'R-1', text: 'A person is paid once for an hour.', severity: 'critical' }, { id: 'R-2', text: 'A manager sees the total.', severity: null }]);
        assert.deepEqual(defaultBrief.map((subject) => subject.id), defaultJudged, 'brief and first audit share one compiled obligation inventory');
        assert.deepEqual(briefSubjects(document, buildTasks(document), { includeObligations: false }), [{ id: 'R-1', text: 'A person is paid once for an hour.', severity: 'critical' }, { id: 'R-2', text: 'A manager sees the total.', severity: null }]);
        assert.deepEqual(requirementsToJudge(document, 'audit', { includeObligations: false }), ['R-1', 'R-2']);
        assert.deepEqual(requirementsToJudge(document, 'audit-fixes'), [], 'a later audit judges fixes, not requirements');

        const bare = punchList();

        delete bare.requirements;
        bare.tasks = bare.tasks.map((task) => ({ ...task, covers: undefined })) as Task[];
        assert.deepEqual(briefSubjects(bare, buildTasks(bare), { includeObligations: false }).map((subject) => subject.id), ['rules', 'page'], 'with no requirements, the brief covers each task');
    });
});

describe('the checks on a brief and on an audit', () => {
    const root = mkdtempSync(join(tmpdir(), 'lad-brief-'));

    mkdirSync(join(root, 'app'));
    writeFileSync(join(root, 'app/Pay.php'), '<?php\n');

    it('accepts a brief with an entry, a real place, and a question for each subject, and a story', () => {
        const good = result({ brief: [entry('R-1'), entry('R-2', { loci: [] }), entry('MONEY: totals equal their lines')], story: ['A manager opens the page.', 'The manager saves a shift of 60 minutes.', 'The page shows 60 minutes.'] });

        assert.deepEqual(briefProblems(['R-1', 'R-2'], good, root), [], 'an entry may name no place when no code implements its claim');
        assert.deepEqual(briefProblems(['R-1', 'R-2'], result({ brief: [entry('R-1', { loci: ['`app/Pay.php:12` Pay::total', 'app/Gone.php:3 Gone::run'], questions: [' '], conditions: '' })], story: ['One.', 'Two.'] }), root), [
            'brief has no entry for R-2; give each subject under "Subjects the brief must cover" one entry, with its ID as the subject',
            'brief names a path that does not exist: app/Gone.php (R-1); write each place as path:line from the repository root, then the name',
            'brief asks no question about R-1; give each entry at least one question that names code and a case to try',
            'brief gives no conditions for R-1; write what the code branches on at the places it names',
            'story has 2 steps; write the main story from its first action to its last result, one step in each entry, with explicit values',
        ]);
    });

    it('wants one verdict for each requirement, the code for a met one, and the finding for a broken one', () => {
        const met = { requirement: 'R-1', verdict: 'met' as const, evidence: 'app/Pay.php:12 adds each minute once, and tests/PayTest.php:30 fails without it.', proves: 'The test covers one shift, not two that overlap.', finding: null };

        assert.deepEqual(requirementReviewProblems(['R-1', 'R-2'], [met, { requirement: 'R-2', verdict: 'broken', evidence: 'The total leaves out project time.', proves: 'No test', finding: 'A-1' }], [{ id: 'A-1' }]), []);
        assert.deepEqual(requirementReviewProblems(['R-1', 'R-2'], [met, { requirement: 'R-2', verdict: 'unproven', evidence: 'No test reads the page.', proves: 'No test', finding: null }], []), [], 'unproven needs no finding');
        assert.deepEqual(requirementReviewProblems(['R-1', 'R-2'], [{ ...met, evidence: 'It works.', proves: '' }, met, { requirement: 'R-9', verdict: 'broken', evidence: 'Wrong.', proves: 'No test', finding: 'A-7' }], [{ id: 'A-1' }]), [
            'requirementReview has no verdict for R-2; give each requirement under "Requirements to judge" one: met, broken, or unproven',
            'requirementReview names R-9, which the brief did not list; use the IDs under "Requirements to judge"',
            'requirementReview gives R-1 more than one verdict; give each requirement one',
            'requirementReview marks R-9 broken without a finding of this result; name in finding the id of the finding that shows it, and list that finding in findings',
            'requirementReview marks R-1 met without a place in the code; give in evidence the path:line of the code that makes it true and the test that proves it, or mark it unproven',
            'requirementReview does not say what the tests of R-1 prove; fill in proves, or write "No test"',
        ]);
    });

    it("wants a walk of each step of the brief's story, or a story of the audit's own", () => {
        const step1 = { step: 'One.', verdict: 'holds' as const, evidence: 'app/Pay.php:12 stores it.', finding: null };
        const step2 = { step: 'Two.', verdict: 'holds' as const, evidence: 'app/Pay.php:20 reads it.', finding: null };

        assert.deepEqual(walkProblems(['One.', 'Two.'], [step1, step2], []), []);
        assert.deepEqual(walkProblems(null, [step1], []), [], 'with no brief, the audit writes the story');
        assert.deepEqual(walkProblems(null, [], []), ['walk is empty; write the main story of the work with explicit values, and walk each step through the code']);
        assert.deepEqual(walkProblems(['One.', 'Two.', 'Three.'], [step1, { ...step2, verdict: 'breaks', finding: 'A-2', evidence: '' }], [{ id: 'A-1' }]), [
            'walk has 2 entries, but "The story to walk" has 3 steps; give each step one entry, in order',
            "walk marks a step as breaks without a finding of this result; name the finding's id in finding, and list that finding in findings",
            'walk has a step with no evidence; give the code that handles the step as path:line',
        ]);
    });

    it('rejects duplicated story steps with the correct total length, enforces cryptographic stepId + pinned-tree loci, and drives blind-first two-turn audit disclosure [pl-3:R-3]', () => {
        const story = ['A manager opens the page.', 'The manager saves a shift of 60 minutes.', 'The page shows 60 minutes.'];
        const sealed = sealStorySteps(story);

        assert.equal(sealed.steps[0]!.stepId, storyStepId(sealed.storyDigest, 0, story[0]!));

        // 1. Duplicated story step with the CORRECT total length (3 entries, step 0 repeated in slot 1) MUST BE REJECTED!
        const duplicatedWalk = [
            { stepId: sealed.steps[0]!.stepId, step: story[0]!, verdict: 'holds' as const, evidence: 'app/Pay.php:10 opens page.', finding: null },
            { stepId: sealed.steps[0]!.stepId, step: story[0]!, verdict: 'holds' as const, evidence: 'app/Pay.php:10 duplicated.', finding: null },
            { stepId: sealed.steps[2]!.stepId, step: story[2]!, verdict: 'holds' as const, evidence: 'app/Pay.php:30 renders total.', finding: null },
        ];
        const dupProblems = walkProblems(story, duplicatedWalk, [], {
            requireStepIds: true,
            pinnedPaths: new Set(['app/Pay.php']),
        });

        assert.ok(dupProblems.some((p) => /duplicates stepId/i.test(p)), 'must catch duplicate stepId');
        assert.ok(dupProblems.some((p) => /duplicates an earlier story step/i.test(p)), 'must catch duplicated echoed text');

        // 2. Documented negativeSearch supports an absent implementation ONLY on unproven/breaks with no positive locus;
        //    out-of-range line (app/Pay.php:999999) and recycled evidence across steps MUST be rejected!
        const absentWalk = [
            { stepId: sealed.steps[0]!.stepId, step: story[0]!, verdict: 'holds' as const, evidence: 'app/Pay.php:1 opens page.', finding: null },
            { stepId: sealed.steps[1]!.stepId, step: story[1]!, verdict: 'unproven' as const, evidence: 'No save handler exists.', missingEvidence: 'missing InvoiceController::store', negativeSearch: 'rg "InvoiceController::store" app/ -> 0 matches', finding: null },
            { stepId: sealed.steps[2]!.stepId, step: story[2]!, verdict: 'holds' as const, evidence: 'app/Pay.php:1 renders total.', finding: null },
        ];

        assert.deepEqual(walkProblems(story, absentWalk, [], { requireStepIds: true, pinnedBlobs: new Map([['app/Pay.php', 40]]) }), []);

        const outOfRangeAndRecycled = sealed.steps.map((s) => ({
            stepId: s.stepId,
            step: s.exactText,
            verdict: 'holds' as const,
            evidence: 'app/Pay.php:999999 same text.',
            finding: null,
        }));
        const lineErrs = walkProblems(story, outOfRangeAndRecycled, [], {
            requireStepIds: true,
            pinnedBlobs: new Map([['app/Pay.php', 40]]),
        });

        assert.ok(lineErrs.some((p) => /out-of-range line app\/Pay\.php:999999/i.test(p)), 'must reject out-of-range line number');
        assert.ok(lineErrs.some((p) => /recycles identical evidence/i.test(p)), 'must reject recycled identical evidence across steps');

        // 3. Blind-first firewall rejects leakage in prompts OR accessible tools/files!
        const badFirewall = checkBlindSessionFirewall({
            promptText: 'Neutral diff only.',
            accessiblePaths: ['app/Pay.php', '.ladstack/notes.json', 'sealed-brief.json'],
            excludedMarkers: ['SECRET-BENCH-LABEL'],
            sealedBriefPath: 'sealed-brief.json',
        });

        assert.equal(badFirewall.ok, false);
        assert.ok(badFirewall.violations.some((v) => /notes_ledger/i.test(v)));
        assert.ok(badFirewall.violations.some((v) => /sealed brief/i.test(v)));

        // 4. Full BlindAuditSession: seal brief -> Turn 1 cold discovery (durable digest) -> Turn 2 outbox -> Turn 2 reconciliation!
        const treeOid = 'a'.repeat(40);
        const sealedBrief = sealAuditBrief(treeOid, [entry('R-1'), entry('R-2')], story);
        const statePath = join(root, 'blind-audit-state.json');
        const session = new BlindAuditSession({
            sessionId: 'sess-astra-1',
            attempt: ['run-r3', 0, 'audit', 1],
            treeOid,
            sealedBrief,
            requiredObligations: ['R-1', 'R-2'],
            firewall: {
                promptText: 'Neutral manifest, public diff, authority, deployment, and obligations.',
                accessiblePaths: ['app/Pay.php', 'tests/PayTest.php'],
                excludedMarkers: ['bench-expected-defect-42'],
                sealedBriefPath: 'private/brief.json',
            },
            preregisteredBudgetMicroUsd: 5000,
            statePath,
        });

        // Cannot disclose brief before Turn 1 is durably sealed!
        assert.equal(session.prepareDisclosureOutbox().ok, false);

        // Turn 1: seal 2 cold candidates (one will be confirmed, one retracted in Turn 2!)
        const cold = session.recordColdDiscovery({
            sessionId: 'sess-astra-1',
            treeOid,
            coldCandidates: [
                { candidateId: 'COLD-1', suspectedRule: 'R-1', publicInputs: 'overlap=60m', evidenceRefs: ['app/Pay.php:12'] },
                { candidateId: 'COLD-2', suspectedRule: 'R-2', publicInputs: 'empty=0m', evidenceRefs: ['app/Pay.php:20'] },
            ],
            checkedScope: ['app/Pay.php'],
            auditorStory: ['Open page.', 'Save 60m shift.', 'Read 60m total.'],
        }, 1200);

        assert.equal(cold.ok, true);
        assert.ok(cold.firstTurnDigest !== null);

        // Persist Turn 2 outbox disclosure intent bound to session/attempt/tree/briefDigest/firstTurnDigest/seq
        const outbox = session.prepareDisclosureOutbox(2);

        assert.equal(outbox.ok, true);
        assert.equal(outbox.intent?.firstTurnDigest, cold.firstTurnDigest);
        assert.equal(outbox.intent?.briefDigest, sealedBrief.briefDigest);

        // After disclosure intent, restarting BlindAuditSession on the SAME statePath MUST recover `disclosure_persisted`
        // and REFUSE cold rediscovery (never resetting back to `fresh`)!
        const restarted = new BlindAuditSession({
            sessionId: 'sess-astra-1',
            attempt: ['run-r3', 0, 'audit', 1],
            treeOid,
            sealedBrief,
            requiredObligations: ['R-1', 'R-2'],
            auditedPaths: ['app/Pay.php'],
            firewall: {
                promptText: 'Neutral manifest, public diff, authority, deployment, and obligations.',
                accessiblePaths: ['app/Pay.php', 'tests/PayTest.php'],
                excludedMarkers: ['bench-expected-defect-42'],
                sealedBriefPath: 'private/brief.json',
            },
            preregisteredBudgetMicroUsd: 5000,
            statePath,
        });

        assert.equal(restarted.state.status, 'disclosure_persisted', 'restart must recover persisted disclosure state');
        const retryCold = restarted.recordColdDiscovery({
            sessionId: 'sess-astra-1',
            treeOid,
            coldCandidates: [],
            checkedScope: ['app/Pay.php'],
            auditorStory: ['A', 'B', 'C'],
        }, 100);

        assert.equal(retryCold.ok, false);
        assert.match(retryCold.errors[0]!, /cannot be cold again/i);

        // Turn 2 with a finding of UNKNOWN origin (not in coldDispositions or newDiscoveries) MUST BE REJECTED!
        const validWalk = sealedBrief.sealedSteps.map((s, idx) => ({
            stepId: s.stepId,
            step: s.exactText,
            verdict: idx === 1 ? 'breaks' as const : 'holds' as const,
            evidence: `app/Pay.php:${1 + idx} step ${idx} checked.`,
            finding: idx === 1 ? 'F-1' : null,
        }));
        const unknownOriginRes = restarted.recordPostDisclosureResult({
            sessionId: 'sess-astra-1',
            treeOid,
            briefDigest: sealedBrief.briefDigest,
            firstTurnDigest: cold.firstTurnDigest!,
            coldDispositions: [
                { candidateId: 'COLD-1', disposition: 'confirmed', findingId: 'F-1', reason: 'Verified overlap double-count.' },
                { candidateId: 'COLD-2', disposition: 'retracted', findingId: null, reason: 'Empty case handled.' },
            ],
            newDiscoveries: [],
            requirementReview: [
                { requirement: 'R-1', verdict: 'broken', evidence: 'app/Pay.php:1 double counts.', proves: 'No overlap test', finding: 'F-1' },
                { requirement: 'R-2', verdict: 'met', evidence: 'app/Pay.php:1 renders total.', proves: 'PayTest covers display', finding: null },
            ],
            coverage: [{ path: 'app/Pay.php', units: ['Pay::total'], checks: 'MONEY', result: 'findings' }],
            walk: validWalk,
            findings: [{ id: 'F-1' }, { id: 'F-MYSTERY' }],
        }, 1500, { pinnedBlobs: new Map([['app/Pay.php', 40]]) });

        assert.equal(unknownOriginRes.ok, false);
        assert.ok(unknownOriginRes.errors.some((e) => /F-MYSTERY.*unknown origin/i.test(e)));

        // Idempotent resend allowed ONLY when transport proves delivery token + alive session + unchanged tree!
        assert.equal(
            restarted.handleTurn2Interruption({
                idempotentDeliveryProven: true,
                deliveryToken: outbox.intent!.deliveryToken,
                sessionAlive: true,
                currentTreeOid: treeOid,
                leakageDetected: false,
                incurredCostMicroUsd: 0,
            }).action,
            'resend',
        );

        // Turn 2 reconciliation in the SAME session: confirms COLD-1, explicitly retracts COLD-2, adds separate post_disclosure finding!
        const turn2 = restarted.recordPostDisclosureResult({
            sessionId: 'sess-astra-1',
            treeOid,
            briefDigest: sealedBrief.briefDigest,
            firstTurnDigest: cold.firstTurnDigest!,
            coldDispositions: [
                { candidateId: 'COLD-1', disposition: 'confirmed', findingId: 'F-1', reason: 'Verified overlap double-count.' },
                { candidateId: 'COLD-2', disposition: 'retracted', findingId: null, reason: 'Empty case handled by guard at line 20.' },
            ],
            newDiscoveries: [
                { findingId: 'F-POST-1', origin: 'post_disclosure', title: 'Missing rounding check', evidence: 'app/Pay.php:35' },
            ],
            requirementReview: [
                { requirement: 'R-1', verdict: 'broken', evidence: 'app/Pay.php:15 double counts.', proves: 'No overlap test', finding: 'F-1' },
                { requirement: 'R-2', verdict: 'met', evidence: 'app/Pay.php:20 renders total.', proves: 'PayTest covers display', finding: null },
            ],
            coverage: [{ path: 'app/Pay.php', units: ['Pay::total'], checks: 'MONEY', result: 'findings' }],
            walk: validWalk,
            findings: [{ id: 'F-1' }, { id: 'F-POST-1' }],
        }, 1500, { pinnedBlobs: new Map([['app/Pay.php', 40]]) });

        assert.equal(turn2.ok, true, `unexpected Turn 2 errors: ${turn2.errors.join('; ')}`);
        assert.equal(turn2.retractionsPreserved.length, 1);
        assert.equal(turn2.retractionsPreserved[0]!.candidateId, 'COLD-2');
        assert.equal(restarted.state.status, 'completed');
        assert.equal(restarted.state.chargedMicroUsd, 2700);

        // 5. Empty cold candidate list is valid; ambiguous interruption invalidates & charges attempt once (NEVER returning resend afterward)!
        const statePath2 = join(root, 'blind-audit-state-2.json');
        const emptyColdSession = new BlindAuditSession({
            sessionId: 'sess-astra-2',
            attempt: ['run-r3', 0, 'audit', 2],
            treeOid,
            sealedBrief,
            requiredObligations: ['R-1'],
            firewall: { promptText: 'Clean diff.', accessiblePaths: ['app/Pay.php'], excludedMarkers: [] },
            preregisteredBudgetMicroUsd: 3000,
            statePath: statePath2,
        });

        assert.equal(emptyColdSession.recordColdDiscovery({
            sessionId: 'sess-astra-2',
            treeOid,
            coldCandidates: [],
            checkedScope: ['app/Pay.php'],
            auditorStory: ['Step 1.', 'Step 2.', 'Step 3.'],
        }, 1000).ok, true);
        const outbox2 = emptyColdSession.prepareDisclosureOutbox(2);
        const interrupted = emptyColdSession.handleTurn2Interruption({
            idempotentDeliveryProven: false,
            deliveryToken: null,
            sessionAlive: false,
            currentTreeOid: treeOid,
            leakageDetected: false,
            incurredCostMicroUsd: 500,
        });

        assert.equal(interrupted.action, 'invalidate_and_restart');
        assert.equal(emptyColdSession.state.status, 'invalidated');
        assert.equal(emptyColdSession.state.chargedMicroUsd, 1500);

        // Once invalidated, even presenting the original delivery token MUST NEVER return `resend` or double-charge!
        const retryAfterInvalidation = emptyColdSession.handleTurn2Interruption({
            idempotentDeliveryProven: true,
            deliveryToken: outbox2.intent!.deliveryToken,
            sessionAlive: true,
            currentTreeOid: treeOid,
            leakageDetected: false,
            incurredCostMicroUsd: 500,
        });

        assert.notEqual(retryAfterInvalidation.action, 'resend', 'invalidated attempt must NEVER resend');
        assert.equal(emptyColdSession.state.chargedMicroUsd, 1500, 'invalidation charge must be idempotent');
    });
});

describe('the prompt of an audit', () => {
    const config = { gate: ['true'], frozen: [], wrapper: null, defaultProfile: 'anthropic-opus-5.5', ownerAnswers: 'docs/owners.md', requirementTests: null, risk: { ...defaultRiskBar, deployment: 'One web server and one database for an internal billing tool.', impossible: ['A second database'] } } as unknown as RepositoryConfig;
    const document = punchList();
    const story = ['A manager saves a shift of 60 minutes.', 'The page shows 60 minutes.', 'The manager keeps a second shift over it.'];
    const briefRun = taskRun('audit-brief', { profile: 'google-gemini-4-neon', startCommit: 'page-end', endCommit: 'page-end', result: result({ brief: [entry('R-1'), entry('R-2')], story }) });
    const run = (tasks: TaskRun[]): PunchListRun => ({ id: 'pay', file: '/pay.json', digest: 'd', branch: 'feature/pay', base: 'develop', after: 'hold', status: 'running', tasks });

    it('gives a first audit with no brief the same four parts, and has it write the story', () => {
        const bare = punchList(punchList().tasks.filter((task) => task.id !== 'audit-brief'));
        const message = taskPrompt(bare, bare.tasks[2]!, run([taskRun('rules'), taskRun('page'), taskRun('audit', { status: 'pending', profile: 'openai-gpt-6.2-astra' })]), config, '/repo', undefined, [], auditManifest(git, bare, run([taskRun('rules'), taskRun('page'), taskRun('audit', { status: 'pending' })]), 'audit'));

        assert.equal(briefFor(bare, run([taskRun('rules')]), 'audit'), null);
        assert.match(message, /# Closing audit: Pay\n/);
        assert.match(message, /### The application and its risk bar\n\nThe application: One web server and one database for an internal billing tool\./);
        assert.match(message, /The punch list's work is the commits `rules-start\.\.HEAD` on `feature\/pay`/);
        assert.match(message, /Give each of these one verdict in `requirementReview`:\n\n- R-1 \(critical\): A person is paid once for an hour\.\n- R-2: A manager sees the total\.\n/);
        assert.doesNotMatch(message.slice(0, message.indexOf('## Appendix A')), /R-3/, 'a deferred requirement is not judged');
        assert.doesNotMatch(message, /### Questions from the brief/);
        assert.match(message, /No brief gives a story\. Write the main story of the work yourself/);
        assert.doesNotMatch(message, /<!-- runner:/);
        assert.match(message, /## Appendix B: your task\n\n```json\n\{\n {2}"id": "audit"/);
    });

    it('gives a later audit the fixes to check, their claims, and no requirement to judge', () => {
        const remediated = taskRun('remediate', { profile: 'google-gemini-4-neon', result: result({ findingReview: [{ finding: 'A-1', status: 'fixed', evidence: 'The total counts a kept shift once.' }] }) });
        const tasks = [taskRun('rules'), taskRun('page'), briefRun, taskRun('audit', { profile: 'openai-gpt-6.2-astra' }), remediated, taskRun('audit-fixes', { status: 'pending', profile: 'openai-gpt-6.2-astra' })];
        const message = taskPrompt(document, document.tasks[5]!, run(tasks), config, '/repo', undefined, [], auditManifest(git, document, run(tasks), 'audit-fixes'));

        assert.match(message, /# Audit of fixes: Pay\n/);
        assert.match(message, /an audit of the fixes of the task before you/);
        assert.match(message, /### The remediation to audit\n\nThe remediation, `remediate`, ran on `google-gemini-4-neon`\. Its commits are `remediate-start\.\.remediate-end`/);
        assert.match(message, /- A-1: fixed\. The total counts a kept shift once\./);
        assert.match(message, /\*\*1\. `remediate`: Remediate\*\*\n\n- Requirements: none named\n- Commits: `remediate-start\.\.remediate-end`\n- Files \(1\):\n {2}- `app\/Pay\.php`/);
        assert.match(message, /This audit checks fixes, so it judges no requirement\. Leave `requirementReview` and `walk` empty\./);
        assert.doesNotMatch(message, /### Questions from the brief/, 'the brief is for the first audit');
        assert.equal(briefFor(document, run(tasks), 'audit-fixes'), null);
        assert.deepEqual(briefFor(document, run(tasks), 'audit')?.story, story);
    });

    it("prints a brief's entry as its claim, its places, its conditions, and its numbered questions", () => {
        assert.deepEqual(briefLines([entry('R-1', { questions: ['First?', 'Second?'] })]), [
            '**R-1**', '', '- Claim: A person is paid once for an hour.', '- Places:', '  - app/Pay.php:12 Pay::total', '- The code branches on: minutes > 0, and status === paid', '- Questions:', '  1. First?', '  2. Second?', '',
        ]);
    });
});
