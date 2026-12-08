import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { briefFor, briefLines, briefSubjects, manifestLines, requirementsToJudge } from './audit.ts';
import type { ManifestGroup, SealedBriefPackage } from './audit.ts';
import type { RepositoryConfig } from './config.ts';
import { taskRunFindings } from './findings.ts';
import { guidanceDirectory } from './guidance.ts';
import { findProfile } from './profiles.ts';
import { buildTasks, coveredRequirements, firstAuditId, provesFirst, reportsFixedFindings, reviewSteps } from './punch-list.ts';

export { reportsFixedFindings };
import type { PunchList, Task } from './punch-list.ts';
import { ledgerLine } from './ledger.ts';
import type { LedgerNote } from './ledger.ts';
import { normalizeCachedOrigin, originChain } from './origins.ts';
import { autoFix, defaultRiskBar, riskSection } from './risk.ts';
import type { RiskBar } from './risk.ts';
import { questionKey } from './result.ts';
import type { BriefEntry, ReviewFinding, TaskResult } from './result.ts';
import type { PunchListRun, TaskRun } from './state.ts';

export const maxRepairRounds = 3;

/** The lad command, by its full path, so an agent can run it whatever its PATH. */
export const ladProgram = fileURLToPath(new URL('./cli.ts', import.meta.url));

const rereadFirst = `Read the task again, and your open notes: \`${ladProgram} note --list --open\`.`;

/** How an agent keeps its notes in a run, with the commands it runs. */
function notesSection(file: string): string[] {
    return [
        '## Notes',
        '',
        `Keep notes as ${guidanceDirectory}principles/keep-a-notes-file.md says, with the \`lad note\` command, not in a file of your own. The operator sees each note as you write it, and the runner refuses a done result while a note is still open.`,
        '',
        `- Add a note: \`${ladProgram} note "<what you saw>" --type <candidate|return|question|out-of-scope|observation> --file <path>:<line>\`. It prints the note's ID, such as N-1.`,
        `- List them: \`${ladProgram} note --list\`, or only the open ones with \`--open\`.`,
        `- Close one: \`${ladProgram} note --close N-1 --how <fixed|finding|moved|retracted> --reason "<the commit, the finding ID, or why it does not hold>"\`.`,
        '',
        `Your notes file is ${file}, and LAD_NOTES holds its path, so the commands of your subagents find it too. Tell each subagent to add \`--agent <a short name for it>\` to its notes.`,
    ];
}

/** The commands the runner runs when a task returns done, each one time: a check that repeats a command of the done gate adds no run. */
export function taskChecks(punchList: PunchList, task: Task, config: RepositoryConfig): string[] {
    return [...new Set([...config.gate, ...(task.checks ?? punchList.defaults?.checks ?? [])])];
}

/**
 * A review or an audit judges the work from the code, so its prompt leaves out what the earlier tasks' agents said
 * about their own work. So does an audit brief, which maps the code for the audit. A post-review, a later audit, and a
 * remediation get what the task before them claimed or found instead, because that is what they check or fix.
 */
export function judgesIndependently(task: Pick<Task, 'mode'>): boolean {
    return task.mode === 'REVIEW_AND_FIX' || task.mode === 'POST_REVIEW' || task.mode === 'AUDIT' || task.mode === 'AUDIT_BRIEF' || task.mode === 'CLOSING_AUDIT' || task.mode === 'REMEDIATION';
}

/** One finding, with everything a later task needs to test it. */
function findingLine(finding: ReviewFinding): string {
    return `- ${finding.id ?? '(no id)'} (${finding.severity}, ${finding.likelihood ?? 'likelihood not given'}, ${finding.lens}, ${finding.confidence}): ${finding.title} At ${finding.location}. Needs: ${finding.conditions ?? 'not given'}.${finding.proofTest ? ` Test: ${finding.proofTest}.` : ''}`;
}

/**
 * Where a finding of an audit came from, when the runner traced it to an earlier fix of the run, and what to do when
 * the fixes of one chain broke the code again two or more times.
 */
function originLines(run: PunchListRun, audit: TaskRun, finding: ReviewFinding, expectedRunId: string | undefined = run.runId, repositoryRoot?: string): string[] {
    const auditAttempt = audit.attempt;
    const rawOrigin = auditAttempt !== undefined
        ? (audit.origins ?? []).find((entry) => entry.finding === finding.id && (entry.attempt ?? 1) === auditAttempt)
        : (audit.origins ?? []).find((entry) => entry.finding === finding.id);

    if (rawOrigin === undefined || rawOrigin.inFixOf.length === 0 || finding.id === undefined) {
        return [];
    }

    const origin = normalizeCachedOrigin(run, audit, rawOrigin, expectedRunId, repositoryRoot);

    if (origin === null || origin.inFixOf.length === 0) {
        return [];
    }

    const chain = originChain(run, finding.id, audit.id, origin.attempt ?? 1, expectedRunId, repositoryRoot);

    return [
        origin.commit === null
            ? `  It is a defect of the fix for ${origin.inFixOf.join(', ')} (task ${origin.introducedBy}): that fix changed code elsewhere, or left this path as it was. Read that fix and its tests first: they did not cover this case.`
            : `  The lines it names were changed by the fix for ${origin.inFixOf.join(', ')} (commit ${origin.commit.slice(0, 8)}, task ${origin.introducedBy}). Read that commit and its tests first: they did not cover this case.`,
        ...(chain.length < 3
            ? []
            : [`  Each fix in this chain caused the next defect: ${chain.join(', then ')}. Don't patch this code again. Write the full case table of the rule (\`sieves/CASE_TABLE.md\`), give each row its own test, and change the rule so that every row passes. When nothing settles the result of a row, put it in \`questions\`.`]),
    ];
}

function decisionLines(result: TaskResult | null): string[] {
    const decisions = (result?.decisions ?? []).map((decision) => `- ${decision.decision} Chose: ${decision.chose}${decision.finding === null ? '' : ` (for ${decision.finding})`}`);

    return decisions.length === 0 ? [] : ['', 'The choices its agent made without the operator:', '', ...decisions];
}

/** What the operator answered to a task's questions, or nothing when nobody was asked. */
function answerLines(taskRun: TaskRun): string[] {
    return (taskRun.answers ?? []).flatMap((entry) => ['', 'It asked the operator:', '', ...entry.questions.map((question) => `- ${question}`), '', `The operator answered: ${entry.answer}`]);
}

/**
 * What a task of the review tail checks or fixes:
 * - the first closing audit: the punch list's commits;
 * - a post-review: the closing review's commits and what its agent claimed;
 * - a later audit: the remediation's commits and what its agent claimed;
 * - a remediation: the audit's findings, and the operator's answers to the audit's questions.
 * The claims are what to test, not evidence: each task judges from the code.
 */
export function tailSection(punchList: PunchList, run: PunchListRun, task: Pick<Task, 'id'>, bar: RiskBar = defaultRiskBar, expectedRunId: string | undefined = run.runId, repositoryRoot?: string): string[] {
    const taskRun = run.tasks.find((entry) => entry.id === task.id);

    // Controller-issued bounded repair job admitted from an operator Fix decision (AU-6).
    if (taskRun?.repairJobId !== undefined && taskRun.repairSubjects !== undefined) {
        const countById = new Map<string, number>();

        for (const subject of taskRun.repairSubjects) {
            const baseId = subject.findingId.trim();

            countById.set(baseId, (countById.get(baseId) ?? 0) + 1);
        }

        const needsQualifiedId = (subject: (typeof taskRun.repairSubjects)[number]): boolean => {
            const baseId = subject.findingId.trim();

            if ((countById.get(baseId) ?? 0) > 1) return true;

            const originRun = run.tasks.find((entry) => entry.id === subject.task);
            const attempts = new Set(
                (originRun === undefined ? [] : taskRunFindings(originRun))
                    .filter(({ finding }) => (finding.id ?? '').trim() === baseId)
                    .map(({ attempt }) => Math.max(1, attempt)),
            );

            return attempts.size > 1;
        };
        const anyNeedsQualified = taskRun.repairSubjects.some(needsQualifiedId);
        const items = taskRun.repairSubjects.map((subject) => {
            const label = needsQualifiedId(subject) ? `${subject.task}#${subject.subject[0][3]}:${subject.findingId}` : subject.findingId;

            return `- ${label} (${subject.severity}, ${subject.likelihood ?? 'unknown'}, origin ${subject.subjectKey}): ${subject.title} At ${subject.location}.${subject.affects ? ` Affects: ${subject.affects}` : ''}${subject.trigger ? ` Trigger: ${subject.trigger}` : ''} Evidence: ${subject.evidence}${subject.operatorNote ? ` Operator note: ${subject.operatorNote}` : ''}`;
        });

        return [
            '## Operator-authorized Critical repair subjects',
            '',
            `Repair job \`${taskRun.repairJobId}\` is strictly bounded to the Critical findings the operator chose to Fix:`,
            '',
            ...items,
            '',
            anyNeedsQualified
                ? 'Fix ONLY these selected findings. Because multiple subjects or attempts share a local ID, use the exact qualified ID (`<task>#<attempt>:<id>` or full `subjectKey`) in BOTH `findingReview[].finding` AND `findings[].id` (with `fixed` true and `proofTest`, and name that exact ID in its commit message) so each subject settles with its own verified proof.'
                : 'Fix ONLY these selected findings. Give each one a status in `findingReview` by its `findingId` (or full `subjectKey`), and list each fixed finding in `findings` with `fixed` true and its `proofTest`.',
        ];
    }

    // Independent verification audit following a controller-issued repair job (AU-6).
    if (taskRun?.repairVerifyOf !== undefined) {
        const repaired = run.tasks.find((entry) => entry.repairJobId === taskRun.repairVerifyOf);

        if (repaired === undefined || repaired.status !== 'done' || repaired.startCommit == null || repaired.endCommit == null) {
            return ['## Repair job to verify', '', `\`${taskRun.repairVerifyOf}\` has not finished, so there is nothing to verify. Return \`blocked\` and say so.`];
        }

        const range = `${repaired.startCommit}..${repaired.endCommit}`;
        const claims = (repaired.result?.findingReview ?? []).map((review) => `- ${review.finding}: ${review.status}. ${review.evidence}`);

        return [
            '## Repair job to verify',
            '',
            `The bounded repair job \`${repaired.id}\` ran on \`${repaired.profile}\`. Its commits are \`${range}\`: read them with \`git log --reverse --stat ${range}\` and \`git diff ${range}\`. Independently verify the fix and report any remaining or newly introduced defects.`,
            '',
            ...(claims.length === 0 ? ['Its agent listed no finding reviews.'] : ['What its agent claimed to fix:', '', ...claims]),
        ];
    }

    const step = reviewSteps(punchList).find((entry) => entry.id === task.id);

    if (step === undefined || step.role === 'review') {
        return [];
    }

    if (step.of === null) {
        const first = run.tasks[0]?.startCommit;

        return [
            '## What to audit',
            '',
            first == null
                ? `Audit the punch list's work on \`${run.branch}\`, from where it leaves \`${run.base}\`.`
                : `The punch list's work is the commits \`${first}..HEAD\` on \`${run.branch}\`: read them with \`git log --reverse --stat ${first}..HEAD\` and \`git diff ${first}..HEAD\`. Audit that work.`,
        ];
    }

    const of = run.tasks.find((entry) => entry.id === step.of);
    const ofRole = reviewSteps(punchList).find((entry) => entry.id === step.of)?.role;
    // An audit checks the fixes of the task before it: a remediation's, or a closing review's or post-review's when
    // the audit pairs extend a review tail of the older form.
    const checked = ofRole === 'review' ? 'The closing review' : ofRole === 'post-review' ? 'The post-review' : 'The remediation';
    const title = { 'post-review': '## The closing review', audit: `## ${checked} to audit`, remediation: "## The audit's findings" }[step.role];

    if (of?.status !== 'done' || of.startCommit == null || of.endCommit == null) {
        return [title, '', `\`${step.of}\` has not finished, so there is nothing to check. Return \`blocked\` and say so.`];
    }

    const result = of.result;
    const range = `${of.startCommit}..${of.endCommit}`;
    const commits = `Its commits are \`${range}\`: read them with \`git log --reverse --stat ${range}\` and \`git diff ${range}\`.`;

    if (step.role === 'remediation') {
        // PL-3 R-2: Read durable findings across `recordedFindings`, `result.findings`, AND `result.formalFindings`
        // so routing, prompt construction, and verification ALWAYS agree on the exact findings to address!
        const allAuditEntries = taskRunFindings(of);
        const attemptsById = new Map<string, Set<number>>();

        for (const { finding, attempt } of allAuditEntries) {
            const fid = (finding.id ?? '').trim();

            if (fid === '') continue;

            const set = attemptsById.get(fid) ?? new Set<number>();

            set.add(Math.max(1, attempt));
            attemptsById.set(fid, set);
        }

        const toFix = allAuditEntries.filter(({ finding }) => autoFix(finding, bar));
        const others = allAuditEntries.length - toFix.length;
        const anyQualified = toFix.some(({ finding }) => {
            const fid = (finding.id ?? '').trim();

            return fid !== '' && (attemptsById.get(fid)?.size ?? 0) > 1;
        });
        const findings = toFix.flatMap(({ finding, attempt }) => {
            const fid = (finding.id ?? '').trim();
            const qualified = fid !== '' && (attemptsById.get(fid)?.size ?? 0) > 1
                ? { ...finding, id: `${of.id}#${Math.max(1, attempt)}:${fid}` }
                : finding;

            return [findingLine(qualified), ...originLines(run, of, finding, expectedRunId, repositoryRoot)];
        });
        const formalLines = (result?.formalFindings ?? []).map((ff) => {
            const loc = ff.location ?? '(no v1 file:line locus)';
            const evRefs = ff.payload.evidenceRefs.map((e) => `${e.ref}[${e.basis}]`).join(', ');
            const exp = 'choiceRef' in ff.payload.expected
                ? `choiceRef=${ff.payload.expected.choiceRef}`
                : `${ff.payload.expected.decision} (${ff.payload.expected.facts.map((fact) => `${fact.slot}=${fact.value} ${fact.unit}`).join(', ')})`;
            const obs = `${ff.payload.observed.decision} (${ff.payload.observed.facts.map((fact) => `${fact.slot}=${fact.value} ${fact.unit}`).join(', ')})`;

            return `- ${ff.findingId} (${ff.severity}, ${ff.likelihood}, ${ff.lens}, ${ff.confidence}, modality=${ff.modality}): rule \`${ff.payload.rule}\` on subject \`${ff.subjectOid}\` at ${loc}; observed: ${obs}; expected: ${exp}; evidence: ${evRefs}`;
        });

        return [
            title,
            '',
            `The audit, \`${of.id}\`, ran on \`${of.profile}\` and changed no code.`,
            '',
            ...(findings.length === 0 ? ['It listed no finding that the risk bar sends to a fix.'] : ['The findings that the risk bar sends to a fix:', '', ...findings]),
            ...(formalLines.length === 0 ? [] : ['', 'Original technical evidence for formal findings (including null-location findings):', '', ...formalLines]),
            ...(others === 0 ? [] : ['', `${others === 1 ? 'One other finding goes' : `${others} other findings go`} to a person to judge or to the known limits. Don't fix ${others === 1 ? 'it' : 'them'}.`]),
            ...decisionLines(result),
            ...answerLines(of),
            '',
            anyQualified
                ? 'Give each finding a status in `findingReview`, by the exact ID shown above (keep the `<task>#<attempt>:<id>` prefix where shown): `fixed`, `disputed`, or `open`. List each one you fix in `findings` too, with that exact same id, `fixed` true, and its `proofTest`.'
                : 'Give each finding a status in `findingReview`, by its id: `fixed`, `disputed`, or `open`. List each one you fix in `findings` too, with the same id, `fixed` true, and its `proofTest`.',
        ];
    }

    // A remediation says what it did with each of its audit's findings; a review or a post-review lists its own findings.
    const fromRemediation = step.role === 'audit' && ofRole === 'remediation';
    const claims = fromRemediation
        ? (result?.findingReview ?? []).map((review) => '- ' + review.finding + ': ' + review.status + '. ' + review.evidence)
        : taskRunFindings(of).map(({ finding }) => '- ' + (finding.id ?? '(no id)') + ' (' + finding.severity + ', ' + (finding.fixed ? 'fixed; proofTest: ' + (finding.proofTest ?? 'none') : 'not fixed') + '): ' + finding.title + ' at ' + finding.location);
    const questions = of.questions.map((question) => '- ' + question.question);

    return [
        title,
        '',
        (step.role === 'post-review' ? 'The closing review' : checked) + ', `' + of.id + '`, ran on `' + of.profile + '`. ' + commits + ' Review only those commits.',
        '',
        ...(claims.length === 0 ? ['Its agent listed no findings.'] : [fromRemediation ? "What its agent says it did with each of the audit's findings:" : 'The findings its agent listed:', '', ...claims]),
        ...decisionLines(result),
        ...(questions.length === 0 ? [] : ['', 'The questions it left for the operator:', '', ...questions]),
    ];
}

/**
 * The domain questions that the run's earlier tasks raised, so that a later task does not raise one again, and where
 * the owners answer them. Without the list, tasks raise the same question again and again.
 */
export function domainQuestionsSection(run: PunchListRun, task: Pick<Task, 'id'>, ownerAnswers: string | null): string[] {
    const seen = new Set<string>();
    const raised: string[] = [];

    for (const entry of run.tasks) {
        if (entry.id === task.id) break;

        for (const check of entry.result?.domainChecks ?? []) {
            if (check.kind !== 'question' || seen.has(questionKey(check.item))) continue;

            seen.add(questionKey(check.item));
            raised.push(`- ${check.domain}: ${check.item} (${entry.id})`);
        }
    }

    if (raised.length === 0 && ownerAnswers === null) {
        return [];
    }

    return [
        '## Domain questions already raised',
        '',
        ...(ownerAnswers === null ? [] : [`The owners answer domain questions in \`${ownerAnswers}\`. Read it before you raise one, and don't raise a question that it answers.`, '']),
        ...(raised.length === 0
            ? []
            : ["The run's earlier tasks raised these questions for the operator. Don't raise one of them again; in `domainChecks`, raise only a question that is new.", '', ...raised, '']),
    ];
}

/** What an earlier task leaves for a later one: its handoff, or the start of its summary when it gave none. */
function leftForLater(result: TaskResult): string {
    const handoff = (result.handoff ?? '').replace(/\s+/g, ' ').trim();

    return handoff === '' ? result.summary.replace(/\s+/g, ' ').slice(0, 400) : handoff;
}

/**
 * Verbatim operator answers recorded on finished earlier tasks of this run, forwarded to
 * downstream non-independent tasks so binding operator decisions made during earlier `needs_input`
 * stops are never lost to lossy handoff paraphrases. Independent reviews/audits never receive this.
 */
export function earlierAnswersSection(run: PunchListRun, task: Pick<Task, 'id' | 'mode'>): string[] {
    if (judgesIndependently(task)) return [];

    const currentIndex = run.tasks.findIndex((entry) => entry.id === task.id);
    const prior = currentIndex === -1 ? run.tasks : run.tasks.slice(0, currentIndex);
    const answered = prior.filter((entry) => entry.status === 'done' && (entry.answers ?? []).length > 0);

    if (answered.length === 0) return [];

    return [
        '',
        '## Operator answers from earlier tasks',
        '',
        'The operator answered these questions during earlier tasks in this run. Treat these answers as binding clarifications for your task unless a later explicit instruction overrides them.',
        ...answered.flatMap((entry) => [
            '',
            `### \`${entry.id}\``,
            ...answerLines(entry),
        ]),
    ];
}

/**
 * The first message of a task's session: where the guidance is, the punch-list
 * header, the task, and what earlier tasks left for it.
 */
/** The prompt section that lists the notes a task must check, or nothing when there are none. */
export function notesToCheckSection(task: Pick<Task, 'mode'>, notes: LedgerNote[]): string[] {
    if (notes.length === 0) return [];

    return [
        '## Notes to check',
        '',
        task.mode === 'NOTES_TO_PUNCHLIST'
            ? 'The operator chose these notes for the punch list you write.'
            : task.mode === 'NOTES_REVIEW'
                ? 'The operator chose these notes for a review of their relevance. Change no file.'
                : "The run's other tasks left these notes open or moved them out of their scope. A later task may already have done what one asks. Fix none of them unless it is in your task's scope.",
        task.mode === 'NOTES_REVIEW'
            ? 'Give each note a status in `noteReview`, by its handle, with the evidence: `open` when it still holds and meets the risk bar for a fix; `judge` when it holds only in a case that the bar sends to a person; `no-action` when it holds or records a fact but asks for no change, or is below the bar; `resolved` when the code already does what it asks, it repeats another note, or it is wrong.'
            : 'For each note, check whether it still holds at your last commit. Give each one a status in `noteReview`, by its handle, with the evidence: `open` when it still holds; `resolved` when the code already does what it asks, it repeats another note, or it is wrong.',
        '',
        ...notes.map((note) => `- ${ledgerLine(note)}`),
        '',
    ];
}

export function taskPrompt(
    punchList: PunchList,
    task: Task,
    run: PunchListRun,
    config: RepositoryConfig,
    repository: string,
    notes?: string,
    notesToCheck: LedgerNote[] = [],
    manifest: ManifestGroup[] = [],
    expectedRunId: string | undefined = run.runId,
    options: { blindColdTurn?: boolean } = {},
): string {
    const { tasks, ...header } = punchList;
    const taskRun = run.tasks.find((entry) => entry.id === task.id);
    const profile = taskRun?.profile ?? config.defaultProfile;
    const subagents = [
        ...(taskRun?.subagentProfile == null ? [] : [`the model of profile \`${taskRun.subagentProfile}\``]),
        ...(taskRun?.subagentEffort == null ? [] : [`${taskRun.subagentEffort} effort`]),
    ];
    const finished = run.tasks.filter((entry) => entry.status === 'done' && entry.result !== null);
    const earlier = judgesIndependently(task) ? [] : finished.map((entry) => `- ${entry.id}: ${entry.result === null ? '' : leftForLater(entry.result)}`);
    const readers = tasks.slice(tasks.findIndex((entry) => entry.id === task.id) + 1).filter((entry) => !judgesIndependently(entry));
    const checks = taskChecks(punchList, task, config).map((command) => `- \`${command}\``);
    const frozen = [...config.frozen, ...(task.frozen ?? [])].filter((pattern) => !(task.unfreeze ?? []).includes(pattern));

    if (task.mode === 'CLOSING_AUDIT') {
        return auditPrompt({
            punchList,
            task,
            run,
            config,
            repository,
            profile,
            subagents,
            notes: options.blindColdTurn ? undefined : notes,
            notesToCheck: options.blindColdTurn ? [] : notesToCheck,
            manifest,
            expectedRunId,
            blindColdTurn: options.blindColdTurn === true,
        });
    }

    return [
        'You are running one task of a LAD Stack punch list, unattended. Nobody watches the session; the runner reads your structured result when you finish.',
        '',
        `Read ${guidanceDirectory}ENTRYPOINT.md first and follow its route. Your profile is \`${profile}\`, so your model note is \`models/${profile}.md\` if it exists.`,
        '',
        `The repository is ${repository}, on branch \`${run.branch}\`, which starts from \`${run.base}\`.`,
        ...(subagents.length === 0 ? [] : [`The user chose what your subagents use: ${subagents.join(' and ')}. The runner has set it. When you start a subagent, don't name another model or effort.`]),
        ...(config.wrapper === null ? [] : [`Run project commands through \`${config.wrapper}\`.`]),
        ...(findProfile(profile)?.runtime === 'agy'
            ? ['Nobody can answer the ask_question tool or a permission request in this session: agy ends the turn with no output. Put each question in `questions` in your result instead.']
            : []),
        '',
        ...(task.allowed === 'read-only'
            ? ["When you return done, the runner checks that the tree is clean and that you made no commit. It doesn't run the checks again, because the code is as the last task left it."]
            : ['When you return done, the runner checks that the tree is clean, that your commits follow the commit style, and that changed paths stay in scope, then runs these commands at your last commit:', ...checks]),
        ...(!reviewSteps(punchList).some((step) => step.id === task.id && step.role !== 'remediation')
            ? []
            : ['It also checks that `coverage` lists each file that the commits you review change, with what you checked in it and the result.']),
        ...((task.covers ?? []).length === 0 ? [] : [`It also runs the tests tagged with each requirement in \`covers\`: ${task.covers?.join(', ')}.`]),
        ...(provesFirst(task) && config.requirementTests !== null
            ? ["It then runs those tagged tests on the task's start commit with only your test files added. For each requirement, at least one test must fail there. So write the test that shows the defect or the missing behavior, and see it fail, before you change the code."]
            : []),
        ...(reportsFixedFindings(task) && config.requirementTests?.runOne !== undefined
            ? ["For each finding that you mark fixed, it runs the finding's `proofTest` at your last commit, where the test must pass, and on the task's start commit with only your test files added, where the test must fail."]
            : []),
        `It rejects a change to these frozen paths, because a task doesn't change the checks that measure it: ${frozen.join(', ')}.`,
        'Any failure comes back to you in this session.',
        '',
        readers.length === 0
            ? 'No later task receives a handoff from this one, so return `handoff` as null.'
            : `The ${readers.length === 1 ? 'agent of' : 'agents of'} ${readers.map((entry) => `\`${entry.id}\``).join(', ')} will read your \`handoff\`, not your summary. Put in it what they must know that the code doesn't show: the decisions you made, the names you introduced, and the work you left unfinished.`,
        ...(judgesIndependently(task) && finished.length > 0
            ? ["This prompt leaves out what the earlier tasks' agents wrote about their work, so that you judge the work from the code."]
            : []),
        '',
        ...(notes === undefined ? [] : [...notesSection(notes), '']),
        ...notesToCheckSection(task, notesToCheck),
        ...domainQuestionsSection(run, task, existsSync(join(repository, config.ownerAnswers)) ? config.ownerAnswers : null),
        ...riskSection(config.risk),
        '## Punch list',
        '',
        '```json',
        JSON.stringify({ ...header, taskOutline: tasks.map((entry) => ({ id: entry.id, title: entry.title })) }, null, 2),
        '```',
        '',
        '## Your task',
        '',
        '```json',
        JSON.stringify({ ...task, goal: task.goal ?? punchList.goal, profile }, null, 2),
        '```',
        ...(earlier.length === 0 ? [] : ['', '## What earlier tasks left for you', '', ...earlier]),
        ...earlierAnswersSection(run, task),
        ...['', ...tailSection(punchList, run, task, config.risk, expectedRunId, repository)],
        ...(task.mode === 'AUDIT_BRIEF' ? ['', ...briefTaskSection(punchList, run, task, manifest)] : []),
        '',
    ].join('\n');
}

/** What an audit brief maps: the punch list's commits, the manifest, the subjects that need an entry, and who reads the brief. */
function briefTaskSection(punchList: PunchList, run: PunchListRun, task: Pick<Task, 'id'>, manifest: ManifestGroup[]): string[] {
    const first = run.tasks[0]?.startCommit;
    const audit = punchList.tasks[punchList.tasks.findIndex((entry) => entry.id === task.id) + 1];
    const auditRun = run.tasks.find((entry) => entry.id === audit?.id);
    const subjects = briefSubjects(punchList, buildTasks(punchList), { listDigest: run.digest });

    return [
        '## What to brief',
        '',
        first == null
            ? `The punch list's work is on \`${run.branch}\`, from where it leaves \`${run.base}\`.`
            : `The punch list's work is the commits \`${first}..HEAD\` on \`${run.branch}\`: read them with \`git log --reverse --stat ${first}..HEAD\` and \`git diff ${first}..HEAD\`.`,
        ...(audit === undefined ? [] : ['', `The closing audit, \`${audit.id}\`, runs after you${auditRun === undefined ? '' : ` on \`${auditRun.profile}\``}. Its prompt carries your \`brief\` and your \`story\` in full, and nothing else that you write.`]),
        '',
        '### The manifest',
        '',
        'Each task that changed files, the requirements it delivers, and its files:',
        '',
        ...manifestLines(manifest),
        '### Subjects the brief must cover',
        '',
        'Give each of these one entry in `brief`, with its ID as the `subject`. The runner sends back a brief that leaves one out.',
        '',
        ...subjects.map((subject) => `- ${subject.id}${subject.severity === null ? '' : ` (${subject.severity})`}: ${subject.text}`),
    ];
}

/** A section's lines with each second-level heading one level lower, so that it sits inside a part of a larger document. */
function lower(lines: string[]): string[] {
    return lines.map((line) => (line.startsWith('## ') ? `#${line}` : line));
}

/** A guidance file's text without its frontmatter and its title, for a place inside a prompt. */
function guidanceBody(path: string): string[] {
    const text = readFileSync(`${guidanceDirectory}${path}`, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '');

    return text.split('\n').filter((line, index, lines) => !(line.startsWith('# ') && lines.slice(0, index).every((before) => before.trim() === '')));
}

interface AuditPromptParts {
    punchList: PunchList;
    task: Task;
    run: PunchListRun;
    config: RepositoryConfig;
    repository: string;
    profile: string;
    subagents: string[];
    notes: string | undefined;
    notesToCheck: LedgerNote[];
    manifest: ManifestGroup[];
    expectedRunId?: string;
    blindColdTurn?: boolean;
}

/**
 * The first message of a closing audit: one brief in four parts, which is the playbook modes/CLOSING_AUDIT.md with
 * this run's data in each part, the rating rule in full, and the punch list and the task at the end. The auditor
 * reads one document, so no rule is stated in two places with two wordings.
 *
 * When `blindColdTurn` is true (PL-3 R-3), Turn 1 is strictly blind-first: Neon's sealed brief, story, builder
 * notes, and prior domain questions are excluded until Turn 2 resumes the same session after Turn 1 is sealed!
 */
function auditPrompt({ punchList, task, run, config, repository, profile, subagents, notes, notesToCheck, manifest, expectedRunId, blindColdTurn = false }: AuditPromptParts): string {
    const { tasks, ...header } = punchList;
    const first = firstAuditId(punchList) === task.id;
    const brief = blindColdTurn ? null : briefFor(punchList, run, task.id);
    const requirements = first ? coveredRequirements(punchList) : [];
    const reqById = new Map(requirements.map((r) => [r.id, r]));
    const judgedIds = first ? requirementsToJudge(punchList, task.id, { listDigest: run.digest }) : [];
    const extraObligationIds = judgedIds.filter((id) => !reqById.has(id));
    const scope = tailSection(punchList, run, task, config.risk, expectedRunId, repository);
    const domainQuestions = blindColdTurn ? [] : domainQuestionsSection(run, task, existsSync(join(repository, config.ownerAnswers)) ? config.ownerAnswers : null);
    const slots: Record<string, string[]> = {
        risk: lower(riskSection(config.risk)),
        scope: [
            ...lower(scope),
            '',
            '### The manifest',
            '',
            ...manifestLines(manifest),
        ],
        matrix: [
            '### Requirements to judge',
            '',
            ...(!first
                ? ['This audit checks fixes, so it judges no requirement. Leave `requirementReview` and `walk` empty.', '']
                : requirements.length === 0 && extraObligationIds.length === 0
                    ? ['The punch list names no requirement. Leave `requirementReview` empty, and judge the goal of each task in the manifest.', '']
                    : [
                        'Give each of these one verdict in `requirementReview`:',
                        '',
                        ...requirements.map((requirement) => `- ${requirement.id}${requirement.severity === undefined ? '' : ` (${requirement.severity})`}: ${requirement.summary ?? ''}`),
                        ...extraObligationIds.map((id) => `- ${id}: compiled required obligation`),
                        '',
                    ]),
            ...(!first
                ? []
                : blindColdTurn
                    ? [
                        '### Turn 1: Cold independent discovery (blind-first)',
                        '',
                        'Inspect the diff, authority, deployment, and requirements cold BEFORE seeing any sealed brief or story. Record your own independent candidate findings (an empty list is valid), checked scope in `coverage`, and your own story in `story`. The runner will seal your Turn 1 response and reveal the brief in Turn 2 of this same session.',
                        '',
                    ]
                    : brief === null
                        ? ['### The story to walk', '', 'No brief gives a story. Write the main story of the work yourself, with explicit values, and walk each of its steps in `walk`.', '']
                        : [
                            '### Questions from the brief',
                            '',
                            `The task \`${brief.task.id}\` read the finished code on \`${brief.task.profile}\` and wrote these entries. Each one is a claim that the work must keep, the places where the code keeps it, and the questions that could show it false. Answer each question from the code. The entries are a map and another model's doubts; they are not the limit of the audit.`,
                            '',
                            ...briefLines(brief.entries),
                            '### The story to walk',
                            '',
                            'Give each step one entry in `walk`, in this order:',
                            '',
                            ...brief.story.map((step, index) => `${index + 1}. ${step}`),
                            '',
                        ]),
            ...lower(notesToCheckSection(task, notesToCheck)),
            ...lower(domainQuestions),
        ],
        rating: guidanceBody('principles/rate-a-finding.md'),
        appendix: [
            '## Appendix A: the punch list',
            '',
            '```json',
            JSON.stringify({ ...header, taskOutline: tasks.map((entry) => ({ id: entry.id, title: entry.title })) }, null, 2),
            '```',
            '',
            '## Appendix B: your task',
            '',
            '```json',
            JSON.stringify({ ...task, goal: task.goal ?? punchList.goal, profile }, null, 2),
            '```',
        ],
    };
    const used = new Set<string>();
    const playbook = guidanceBody('modes/CLOSING_AUDIT.md').flatMap((line) => {
        const slot = /^<!-- runner: (\w+) -->$/.exec(line.trim())?.[1];

        if (slot === undefined || slots[slot] === undefined) return [line];

        used.add(slot);

        return slots[slot];
    });
    // A playbook that lost a marker still gets that part's data, at the end.
    const unplaced = Object.keys(slots).filter((slot) => !used.has(slot)).flatMap((slot) => ['', ...slots[slot]!]);

    return [
        'You are running one task of a LAD Stack punch list, unattended. Nobody watches the session; the runner reads your structured result when you finish.',
        '',
        `This message is the whole brief for your task, ${first ? 'a closing audit of the punch list\'s work' : 'an audit of the fixes of the task before you'}. It holds \`modes/CLOSING_AUDIT.md\` and \`principles/rate-a-finding.md\` in full, with this run's data in each part, so don't open those two files.`,
        '',
        `Read ${guidanceDirectory}ENTRYPOINT.md first, for the ground rules and for where the other files are. Your profile is \`${profile}\`, so your model note is \`models/${profile}.md\` if it exists.`,
        '',
        `The repository is ${repository}, on branch \`${run.branch}\`, which starts from \`${run.base}\`.`,
        ...(subagents.length === 0 ? [] : [`The user chose what your subagents use: ${subagents.join(' and ')}. The runner has set it. When you start a subagent, don't name another model or effort.`]),
        ...(config.wrapper === null ? [] : [`Run project commands through \`${config.wrapper}\`.`]),
        ...(findProfile(profile)?.runtime === 'agy'
            ? ['Nobody can answer the ask_question tool or a permission request in this session: agy ends the turn with no output. Put each question in `questions` in your result instead.']
            : []),
        'When you return done, the runner checks your result against part 4. Any failure comes back to you in this session.',
        'No later task receives a handoff from this one, so return `handoff` as null. The remediation reads your `findings` and the answers to your `questions`.',
        ...(run.tasks.some((entry) => entry.status === 'done' && entry.result !== null) ? ["This brief leaves out what the earlier tasks' agents wrote about their work, so that you judge the work from the code."] : []),
        '',
        ...(notes === undefined ? [] : [...notesSection(notes), '']),
        `# ${first ? 'Closing audit' : 'Audit of fixes'}: ${punchList.title}`,
        ...playbook,
        ...unplaced,
        '',
    ].join('\n');
}

/**
 * @param repeated The kinds of check that also failed in the round before this one. A second
 *   failure of the same check is the trigger of the attack-the-premise principle, so the runner names it.
 */
export function repairMessage(failures: string[], round: number, repeated: string[] = []): string {
    return [
        `The runner checked your result and found ${failures.length === 1 ? 'a problem' : 'problems'} (round ${round} of ${maxRepairRounds}). Fix the cause, commit, and return a new result.`,
        '',
        ...failures.map((failure) => `- ${failure}`),
        '',
        'Before you return, run again what failed and see it pass: the tests that failed, or the command. When a command takes long, run the tests that failed in it. If you cannot run one, say which and why in your summary.',
        '',
        ...(repeated.length === 0
            ? []
            : [
                `${repeated.length === 1 ? 'This check' : 'These checks'} also failed in the round before this one: ${repeated.join('; ')}. Before another fix, read ${guidanceDirectory}principles/attack-the-premise.md. Write down the premise that your fixes share, and test it.`,
                '',
            ]),
    ].join('\n');
}

export function answerMessage(questions: string[], answer: string, fromRunner: boolean): string {
    return [
        fromRunner ? 'The runner paused your task to ask the user:' : 'You asked the user:',
        '',
        ...questions.map((question) => `- ${question}`),
        '',
        `They answered: ${answer}`,
        '',
        `${rereadFirst} Then continue the task and return a new result.`,
        '',
    ].join('\n');
}

/** A message the user sends to the agent of a running task, with lad steer or from the lad watch page. */
export function steerMessage(text: string): string {
    return `The user sent you this message while you work on the task. Follow it. Then continue the task and return your result.\n\n${text.trim()}\n`;
}

/** What an agent reads first when the runner stopped its turn to deliver a message from the user. */
export function stoppedTurnMessage(): string {
    return 'The runner stopped your last turn so that you receive a message from the user at once. A command or an edit that was running at that time did not finish, so check its state before you depend on it.\n';
}

export function resumeMessage(note: string | null): string {
    return `The user resumed the run.${note === null ? '' : ` They say: ${note}`} ${rereadFirst} Then continue the task from where you stopped and return a result.\n`;
}

/**
 * Rebuilds a self-contained prompt when a runtime cannot resume a saved session ID (e.g. an expired
 * or unpersisted session from a prior turn), preserving the original task instructions alongside
 * prior turn summary, operator answers, pending check failures, and the current turn's instruction.
 */
export function restartedSessionPrompt(
    originalPrompt: string,
    context: {
        previousSessionId: string;
        priorSummary?: string | null;
        answers?: readonly { questions: string[]; answer: string }[];
        failures?: readonly string[];
        pendingMessage?: string | null;
    },
): string {
    const sections: string[] = [
        originalPrompt.trimEnd(),
        '',
        '## Continuation in a fresh session',
        '',
        `The previous runtime session (\`${context.previousSessionId}\`) could not be resumed on disk, so the runner started a fresh session for this task. Inspect the current repository/branch state before acting and continue from the context below rather than repeating completed work.`,
    ];

    if (context.priorSummary !== undefined && context.priorSummary !== null && context.priorSummary.trim() !== '') {
        sections.push('', '### Previous turn summary', '', context.priorSummary.trim());
    }

    if (context.answers !== undefined && context.answers.length > 0) {
        sections.push('', '### Operator answers already recorded');

        for (const entry of context.answers) {
            const qs = entry.questions.map((q) => `- ${q}`).join('\n');

            sections.push('', qs, `Answer: ${entry.answer}`);
        }
    }

    if (context.failures !== undefined && context.failures.length > 0) {
        sections.push('', '### Prior check failures', '', ...context.failures.map((failure) => `- ${failure}`));
    }

    if (context.pendingMessage !== undefined && context.pendingMessage !== null && context.pendingMessage.trim() !== '') {
        sections.push('', '### Current turn instruction', '', context.pendingMessage.trim());
    }

    sections.push('');

    return sections.join('\n');
}

/**
 * Formats Turn 2 of a blind-first closing audit, resuming the SAME auditor session after Turn 1
 * cold discovery has been durably sealed, revealing Neon's brief and the sealed story steps with
 * their exact cryptographic `stepId`s (PL-3 R-3).
 */
export function blindDisclosurePrompt(
    brief: { task: TaskRun; entries: BriefEntry[]; story: string[] },
    sealedBrief: SealedBriefPackage,
    firstTurnDigest: string,
): string {
    return [
        '## Turn 2: Post-disclosure reconciliation (same session)',
        '',
        `Your Turn 1 cold discovery has been durably sealed (\`firstTurnDigest=${firstTurnDigest}\`). Now reconcile every Turn 1 cold candidate (confirm, refine, or explicitly retract), separately identify any new post-disclosure discoveries, judge every requirement in \`requirementReview\`, and walk every sealed story step below in \`walk\` with its exact \`stepId\` and echoed \`step\` text.`,
        '',
        '### Questions from the brief',
        '',
        `The task \`${brief.task.id}\` read the finished code on \`${brief.task.profile}\` and wrote these entries (\`briefDigest=${sealedBrief.briefDigest}\`). Each one is a claim that the work must keep, the places where the code keeps it, and the questions that could show it false. Answer each question from the code. The entries are a map and another model's doubts; they are not the limit of the audit.`,
        '',
        ...briefLines(brief.entries),
        '### The story to walk',
        '',
        'Give each step one entry in `walk`, in this exact order, echoing both `stepId` and `step`:',
        '',
        ...sealedBrief.sealedSteps.map((s) => `${s.ordinal + 1}. [stepId=${s.stepId}] ${s.exactText}`),
        '',
    ].join('\n');
}
