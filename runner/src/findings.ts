import { subjectKeyString } from './kernel.ts';
import type { AttemptKey, CriticalSubjectCard, Subject } from './kernel.ts';
import { reportsFixedFindings, reviewSteps } from './punch-list.ts';
import type { PunchList } from './punch-list.ts';
import type { FormalFindingEnvelope } from './cards.ts';
import type { ReviewFinding } from './result.ts';
import type { PunchListRun, RunState, TaskRun } from './state.ts';

/** One finding as it stands at the end of the run, with optional origin and dispute evidence. */
export type SettledFinding = ReviewFinding & {
    /** Zero-based queue occurrence of the punch list that reported this finding (AU-38). */
    occurrence?: number;
    task: string;
    status: 'fixed' | 'disputed' | 'open';
    /** Originating task index inside run.tasks (for disambiguating repeated local finding IDs). */
    taskIndex?: number;
    /** Originating attempt number when recorded. */
    attempt?: number;
    /** Dispute or remediation evidence when settled by a later remediation. */
    settlementEvidence?: string | null;
    /** Originating audit task ID when this finding came from an audit. */
    originAudit?: string | null;
};

const SEVERITY_RANK: Record<ReviewFinding['severity'], number> = {
    critical: 4,
    high: 3,
    medium: 2,
    low: 1,
};

/**
 * Merges a continuation-turn finding with an earlier finding of the same `(attempt, id)` without
 * ever allowing a same-attempt continuation to downgrade an open Critical (or higher-severity)
 * finding or silently clear it without verified settlement (AU-7).
 */
export function mergeSameAttemptFinding(existing: ReviewFinding, incoming: ReviewFinding): ReviewFinding {
    if (!existing.fixed && SEVERITY_RANK[incoming.severity] < SEVERITY_RANK[existing.severity]) {
        return existing;
    }

    if (existing.severity === 'critical' && !existing.fixed) {
        return {
            ...incoming,
            severity: 'critical',
            likelihood: existing.likelihood ?? incoming.likelihood,
            fixed: false,
        };
    }

    return incoming;
}

/** Projects a formal Astra finding envelope into the canonical ReviewFinding shape for durable recording and settlement (PL-3 R-2). */
export function formalFindingToReviewFinding(formal: FormalFindingEnvelope): ReviewFinding {
    return {
        id: formal.findingId,
        lens: formal.lens as ReviewFinding['lens'],
        severity: formal.severity,
        likelihood: formal.likelihood,
        confidence: formal.confidence,
        title: `${formal.payload.rule} (${formal.findingId})`,
        location: formal.location ?? 'formal-finding',
        affects: formal.payload.consequenceRef,
        trigger: formal.triggerRef,
        conditions: JSON.stringify(formal.payload.inputs),
        fixed: false,
    };
}

/**
 * Returns every finding reported by a TaskRun across its durable per-attempt ledger
 * (`recordedFindings`) and its latest turn `result.findings` / `result.formalFindings`, so
 * continuation or repair turns can NEVER erase or downgrade an earlier reported Critical finding (AU-7, PL-3 R-2).
 */
export function taskRunFindings(taskRun: TaskRun): { finding: ReviewFinding; attempt: number }[] {
    const merged: { key: string; finding: ReviewFinding; attempt: number }[] = [];
    const indexByKey = new Map<string, number>();
    const defaultAttempt = Math.max(1, taskRun.attempt ?? 1);
    const findingKey = (attempt: number, finding: ReviewFinding): string => {
        const id = (finding.id ?? '').trim();

        return id !== '' ? `${attempt}:id:${id}` : `${attempt}:anon:${finding.title}|${finding.location}`;
    };

    for (const entry of taskRun.recordedFindings ?? []) {
        const key = findingKey(entry.attempt, entry.finding);
        const existing = indexByKey.get(key);

        if (existing !== undefined) {
            merged[existing] = {
                key,
                finding: mergeSameAttemptFinding(merged[existing]!.finding, entry.finding),
                attempt: entry.attempt,
            };
        } else {
            indexByKey.set(key, merged.length);
            merged.push({ key, finding: entry.finding, attempt: entry.attempt });
        }
    }

    for (const finding of taskRun.result?.findings ?? []) {
        const key = findingKey(defaultAttempt, finding);
        const existing = indexByKey.get(key);

        if (existing !== undefined) {
            merged[existing] = {
                key,
                finding: mergeSameAttemptFinding(merged[existing]!.finding, finding),
                attempt: defaultAttempt,
            };
        } else {
            indexByKey.set(key, merged.length);
            merged.push({ key, finding, attempt: defaultAttempt });
        }
    }

    // PL-3 R-2: Include formal-only findings (`result.formalFindings`) so Critical/High formal findings
    // (including disputed ones) always enter settledFindings, unresolvedCriticalSubjects, and merge holds!
    for (const formal of taskRun.result?.formalFindings ?? []) {
        const mapped = formalFindingToReviewFinding(formal);
        const key = findingKey(defaultAttempt, mapped);
        const existing = indexByKey.get(key);

        if (existing === undefined) {
            indexByKey.set(key, merged.length);
            merged.push({ key, finding: mapped, attempt: defaultAttempt });
        }
    }

    return merged.map(({ finding, attempt }) => ({ finding, attempt }));
}

/**
 * Each finding across EVERY reporting mode of the punch list (reviews, audits, standalone audits,
 * hardening, build tasks, and controller-issued repair jobs), as it stands at the end.
 *
 * - An audit's finding stands as its paired remediation settled it (`fixed`, `disputed`, or `open`);
 *   without a remediation (or when skipped/omitted), it stays `open`.
 * - Only a paired `REMEDIATION` task OR a controller-issued repair job (`taskRun.repairJobId` bound
 *   to explicit `repairSubjects`, with attributable commits and accepted fix evidence) can settle an
 *   earlier finding. Task-name prefixes (`repair-*`) have ZERO settlement authority (AU-8).
 * - Earlier unresolved findings are preserved durably across continuation turns until explicitly
 *   superseded by verified evidence (AU-7).
 */
export function settledFindings(
    punchList: PunchList,
    run: PunchListRun,
    options?: { runId?: string; requireCriticalProof?: boolean },
): SettledFinding[] {
    const occurrence = run.occurrence ?? 0;
    const steps = reviewSteps(punchList);
    const settled: SettledFinding[] = [];
    const taskDefs = new Map(punchList.tasks.map((task) => [task.id, task]));

    run.tasks.forEach((taskRun, taskIndex) => {
        const task = taskDefs.get(taskRun.id);
        const result = taskRun.result ?? null;
        const reported = taskRunFindings(taskRun);

        if (result === null && reported.length === 0) return;

        // Controller-issued bounded repair job (AU-6, AU-8): settles ONLY its explicitly bound
        // `(runId, occurrence, task, attempt, findingId)` subject when the repair job finished cleanly with
        // real commits, an accepted red-on-start fix proof, completed independent verification (when
        // paired), and unambiguous findingReview matching the complete issued subject!
        if (taskRun.repairJobId !== undefined && Array.isArray(taskRun.repairSubjects)) {
            const verifyRun = run.tasks.find((entry) => entry.repairVerifyOf === taskRun.repairJobId);
            const verifyPassed = verifyRun === undefined || verifyRun.status === 'done';
            const committedFix = taskRun.status === 'done'
                && verifyPassed
                && taskRun.startCommit !== null
                && taskRun.endCommit !== null
                && taskRun.startCommit !== taskRun.endCommit;

            if (committedFix && result !== null) {
                const fixedFindingIds = new Set(
                    (result.findings ?? [])
                        .filter((f) => f.fixed === true && (f.id ?? '').trim() !== '')
                        .map((f) => f.id!.trim()),
                );
                const acceptedProofIds = new Set(
                    (taskRun.proofs ?? [])
                        .filter((proof) => proof.subject === 'finding' && proof.onStartCommit === 'failed')
                        .map((proof) => proof.id.trim()),
                );
                const repairTargetsById = new Map<string, number>();
                const repairTargetsByTaskAndId = new Map<string, number>();

                for (const subject of taskRun.repairSubjects) {
                    const targetTask = subject.subject[0][2];
                    const targetId = subject.subject[2].trim();

                    repairTargetsById.set(targetId, (repairTargetsById.get(targetId) ?? 0) + 1);
                    repairTargetsByTaskAndId.set(`${targetTask}\0${targetId}`, (repairTargetsByTaskAndId.get(`${targetTask}\0${targetId}`) ?? 0) + 1);
                }

                for (const subject of taskRun.repairSubjects) {
                    const [origin, , subjectFindingId] = subject.subject;
                    const [targetRunId, targetOccurrence, targetTask, targetAttempt] = origin;
                    const targetId = subjectFindingId.trim();

                    if (options?.runId !== undefined && targetRunId !== options.runId) continue;
                    if (targetOccurrence !== occurrence) continue;

                    const matchingAttempts = settled.filter(
                        (item) => item.status !== 'fixed'
                            && (item.occurrence ?? occurrence) === targetOccurrence
                            && item.task === targetTask
                            && (item.id ?? '').trim() === targetId,
                    );
                    const hasMultipleAttempts = matchingAttempts.length > 1;
                    // AU-8: Disallow bare local IDs (`F-1`) in `findingReview` whenever multiple attempts OR
                    // multiple repair subjects share that bare local ID (even across different tasks!), so
                    // one bare review can NEVER clear two distinct origin-qualified Criticals!
                    const allowBareRepairClaim = (repairTargetsById.get(targetId) ?? 0) <= 1;
                    const allowBareReviewId = !hasMultipleAttempts && allowBareRepairClaim;
                    const allowTaskScopedReviewId = !hasMultipleAttempts && (repairTargetsByTaskAndId.get(`${targetTask}\0${targetId}`) ?? 0) <= 1;
                    const attemptScopedKey = `${targetTask}#${targetAttempt}:${targetId}`;
                    const taskScopedKey = `${targetTask}:${targetId}`;
                    const matchingReviews = (result.findingReview ?? []).filter((entry) => {
                        const ref = entry.finding.trim();

                        if (ref === subject.subjectKey || ref === attemptScopedKey) return true;
                        if (allowTaskScopedReviewId && ref === taskScopedKey) return true;

                        return allowBareReviewId && ref === targetId;
                    });

                    // AU-8: Require EXACTLY one unambiguous `fixed` review with non-empty evidence per
                    // repair subject — duplicate aliases or empty evidence fail closed regardless of order!
                    if (
                        matchingReviews.length !== 1
                        || matchingReviews[0]!.status !== 'fixed'
                        || (matchingReviews[0]!.evidence ?? '').trim() === ''
                    ) {
                        continue;
                    }

                    const review = matchingReviews[0]!;
                    const hasFixedClaim = fixedFindingIds.has(subject.subjectKey)
                        || fixedFindingIds.has(attemptScopedKey)
                        || (allowTaskScopedReviewId && fixedFindingIds.has(taskScopedKey))
                        || (allowBareRepairClaim && fixedFindingIds.has(targetId));

                    if (!hasFixedClaim) continue;

                    const matchesSubjectProofId = (pid: string): boolean => pid === subject.subjectKey
                        || pid === attemptScopedKey
                        || (allowTaskScopedReviewId && pid === taskScopedKey)
                        || (allowBareRepairClaim && pid === targetId);
                    const hasAcceptedProof = acceptedProofIds.has(subject.subjectKey)
                        || acceptedProofIds.has(attemptScopedKey)
                        || (allowTaskScopedReviewId && acceptedProofIds.has(taskScopedKey))
                        || (allowBareRepairClaim && acceptedProofIds.has(targetId));
                    const hasContradictoryProof = (taskRun.proofs ?? []).some(
                        (proof) => proof.subject === 'finding'
                            && proof.onStartCommit !== 'failed'
                            && matchesSubjectProofId(proof.id.trim()),
                    );

                    if (!hasAcceptedProof || hasContradictoryProof) {
                        continue;
                    }

                    const exactTarget = settled.find(
                        (item) => item.status !== 'fixed'
                            && (item.occurrence ?? occurrence) === targetOccurrence
                            && item.task === targetTask
                            && Math.max(1, item.attempt ?? 1) === Math.max(1, targetAttempt)
                            && (item.id ?? '').trim() === targetId,
                    );

                    if (exactTarget !== undefined) {
                        exactTarget.status = 'fixed';
                        exactTarget.fixed = true;
                        exactTarget.settlementEvidence = review.evidence;
                    }
                }
            }

            for (const { finding, attempt } of reported) {
                if (!finding.fixed) {
                    settled.push({ ...finding, occurrence, task: taskRun.id, taskIndex, attempt, status: 'open', settlementEvidence: null, originAudit: null });
                }
            }

            return;
        }

        if (task?.mode === 'CLOSING_AUDIT' || taskRun.repairVerifyOf !== undefined) {
            const remediation = task === undefined ? undefined : steps.find((step) => step.role === 'remediation' && step.of === task.id);
            const remediationRun = remediation === undefined ? undefined : run.tasks.find((entry) => entry.id === remediation.id);
            const remediationDone = remediationRun?.status === 'done';
            const remediationZeroCommit = remediationRun !== undefined
                && remediationRun.startCommit !== null
                && remediationRun.endCommit !== null
                && remediationRun.startCommit === remediationRun.endCommit;
            const remediationHasCommit = remediationRun !== undefined
                && remediationRun.startCommit !== null
                && remediationRun.endCommit !== null
                && remediationRun.startCommit !== remediationRun.endCommit;
            const reviews = remediationDone ? (remediationRun?.result?.findingReview ?? []) : [];
            const remediationFixedIds = new Set(
                (remediationRun?.result?.findings ?? [])
                    .filter((f) => f.fixed && typeof f.id === 'string' && f.id.trim() !== '')
                    .map((f) => f.id!.trim()),
            );
            const remediationProofs = remediationRun?.proofs;
            const acceptedRemediationProofIds = new Set(
                (remediationProofs ?? [])
                    .filter((proof) => proof.subject === 'finding' && proof.onStartCommit === 'failed')
                    .map((proof) => proof.id.trim()),
            );

            // AU-8: Count distinct attempts reporting each local ID in this audit so a bare local ID
            // can NEVER settle multiple attempts on the declared audit/remediation path!
            const attemptsById = new Map<string, Set<number>>();

            for (const { finding, attempt } of reported) {
                const fid = (finding.id ?? '').trim();

                if (fid === '') continue;

                const set = attemptsById.get(fid) ?? new Set<number>();

                set.add(Math.max(1, attempt));
                attemptsById.set(fid, set);
            }

            // First pass: resolve each reported finding's matching review with strict runId binding,
            // and count how many distinct attempts claim `fixed` per bare local ID so two attempts
            // can NEVER share a single bare proof (AU-8).
            const matchedReviews = reported.map(({ finding, attempt }) => {
                const fid = (finding.id ?? '').trim();
                const normAttempt = Math.max(1, attempt);
                const multiAttempt = fid !== '' && (attemptsById.get(fid)?.size ?? 0) > 1;
                const attemptScopedKey = `${taskRun.id}#${normAttempt}:${fid}`;
                const canonicalKey = options?.runId !== undefined
                    ? `${options.runId}/${occurrence}/${taskRun.id}#${normAttempt}:finding:${fid}`
                    : null;
                const matching = fid === ''
                    ? []
                    : reviews.filter((entry) => {
                        const ref = entry.finding.trim();

                        if (ref === attemptScopedKey) return true;
                        if (ref.includes('/')) {
                            return canonicalKey !== null && ref === canonicalKey;
                        }

                        if (multiAttempt) return false;

                        return ref === `${taskRun.id}:${fid}` || ref === fid;
                    });
                // AU-8: Never depend on review array order when multiple aliases match the same
                // `(task, attempt, finding)` subject! Any duplicate aliases targeting a `fixed`
                // subject, any contradictory status, or any empty evidence fails closed order-independently!
                const statuses = new Set(matching.map((entry) => entry.status));
                let review: (typeof matching)[number] | undefined;
                let hasConflict = false;

                if (matching.length === 1) {
                    review = matching[0];
                } else if (matching.length > 1) {
                    if (statuses.size === 1 && !statuses.has('fixed')) {
                        const allEvidencePresent = matching.every((entry) => (entry.evidence ?? '').trim() !== '');

                        if (allEvidencePresent) {
                            review = matching[0];
                        } else {
                            hasConflict = true;
                        }
                    } else {
                        hasConflict = true;
                        review = matching.find((entry) => entry.status === 'disputed')
                            ?? matching.find((entry) => entry.status === 'open')
                            ?? undefined;
                    }
                }

                return { finding, fid, normAttempt, attemptScopedKey, canonicalKey, review, hasConflict };
            });

            const fixedAttemptsById = new Map<string, Set<number>>();

            for (const item of matchedReviews) {
                if (item.fid !== '' && !item.hasConflict && item.review?.status === 'fixed') {
                    const set = fixedAttemptsById.get(item.fid) ?? new Set<number>();

                    set.add(item.normAttempt);
                    fixedAttemptsById.set(item.fid, set);
                }
            }

            for (const { finding, fid, normAttempt, attemptScopedKey, canonicalKey, review, hasConflict } of matchedReviews) {
                let status: SettledFinding['status'] = hasConflict
                    ? (review?.status === 'disputed' ? 'disputed' : 'open')
                    : (review?.status ?? 'open');

                if (status === 'fixed') {
                    const hasEvidence = (review?.evidence ?? '').trim() !== '';
                    const hasFixedClaim = remediationFixedIds.has(fid)
                        || remediationFixedIds.has(attemptScopedKey)
                        || (canonicalKey !== null && remediationFixedIds.has(canonicalKey));
                    const allowBareProof = (fixedAttemptsById.get(fid)?.size ?? 0) <= 1;
                    const hasQualifiedProof = acceptedRemediationProofIds.has(attemptScopedKey)
                        || (canonicalKey !== null && acceptedRemediationProofIds.has(canonicalKey));
                    const hasAcceptedProof = hasQualifiedProof || (allowBareProof && acceptedRemediationProofIds.has(fid));
                    const hasFailedProof = (remediationProofs ?? []).some((proof) => {
                        if (proof.subject !== 'finding' || proof.onStartCommit === 'failed') return false;

                        const pid = proof.id.trim();

                        return pid === attemptScopedKey
                            || (canonicalKey !== null && pid === canonicalKey)
                            || (allowBareProof && pid === fid);
                    });
                    const proofMissing = finding.severity === 'critical'
                        && (remediationProofs !== undefined ? !hasAcceptedProof : options?.requireCriticalProof === true);
                    const proofRejected = hasFailedProof || proofMissing;
                    const commitMissing = (remediationZeroCommit && /^[0-9a-f]{7,64}$/i.test(remediationRun!.startCommit!))
                        || (finding.severity === 'critical' && options?.requireCriticalProof === true && !remediationHasCommit);

                    if (!hasEvidence || (finding.severity === 'critical' && !hasFixedClaim) || proofRejected || commitMissing) {
                        status = 'open';
                    }
                }

                const entry: SettledFinding = {
                    ...finding,
                    occurrence,
                    fixed: status === 'fixed',
                    task: taskRun.id,
                    taskIndex,
                    attempt: normAttempt,
                    status,
                    settlementEvidence: status === 'open' ? null : (review?.evidence ?? null),
                    originAudit: taskRun.id,
                };

                settled.push(entry);
            }

            return;
        }

        if (task !== undefined && reportsFixedFindings(task)) {
            const audit = steps.find((step) => step.role === 'remediation' && step.id === task.id)?.of;
            const auditTaskRun = audit === undefined || audit === null ? undefined : run.tasks.find((entry) => entry.id === audit);
            const audited = new Set((auditTaskRun === undefined ? [] : taskRunFindings(auditTaskRun)).map((entry) => entry.finding.id));

            for (const { finding, attempt } of reported) {
                if (audit !== undefined && audit !== null && audited.has(finding.id)) continue;

                const entry: SettledFinding = {
                    ...finding,
                    occurrence,
                    task: task.id,
                    taskIndex,
                    attempt,
                    status: finding.fixed ? 'fixed' : 'open',
                    settlementEvidence: null,
                    originAudit: null,
                };

                settled.push(entry);
            }

            return;
        }

        // Any other reporting mode (standalone AUDIT, FEATURE_IMPLEMENTATION, BUG_FIX, etc.): collect findings too,
        // without granting settlement authority over earlier tasks' findings.
        for (const { finding, attempt } of reported) {
            const entry: SettledFinding = {
                ...finding,
                occurrence,
                task: taskRun.id,
                taskIndex,
                attempt,
                status: finding.fixed ? 'fixed' : 'open',
                settlementEvidence: null,
                originAudit: null,
            };

            settled.push(entry);
        }
    });

    return settled;
}

/**
 * Builds the canonical list of EVERY unresolved Critical finding in a punch-list run (including
 * rare Criticals, non-rare open Criticals, disputed Criticals, standalone/build findings, and
 * duplicate local finding IDs across tasks), each keyed by its originating occurrence and attempt.
 */
export function unresolvedCriticalSubjects(
    state: Pick<RunState, 'runId'>,
    occurrence: number,
    punchList: PunchList,
    run: PunchListRun,
): CriticalSubjectCard[] {
    const settled = settledFindings(punchList, run, { runId: state.runId, requireCriticalProof: true });
    const cards: CriticalSubjectCard[] = [];
    const perTaskCounter = new Map<string, number>();

    for (const finding of settled) {
        if (finding.severity !== 'critical' || finding.status === 'fixed') {
            continue;
        }

        const taskRun = run.tasks.find((entry) => entry.id === finding.task);
        const attempt = Math.max(1, finding.attempt ?? taskRun?.attempt ?? 1);
        const ordinal = (perTaskCounter.get(finding.task) ?? 0) + 1;

        perTaskCounter.set(finding.task, ordinal);

        const findingId = (finding.id ?? '').trim() !== '' ? finding.id!.trim() : `F-${ordinal}`;
        const origin: AttemptKey = [state.runId, occurrence, finding.task, attempt];
        const subject: Subject = [origin, 'finding', findingId];
        const key = subjectKeyString(subject);

        cards.push({
            subject,
            subjectKey: key,
            task: finding.task,
            findingId,
            severity: finding.severity,
            likelihood: finding.likelihood ?? null,
            title: finding.title,
            location: finding.location,
            affects: finding.affects ?? null,
            trigger: finding.trigger ?? null,
            consequence: finding.affects ?? finding.conditions ?? null,
            evidence: finding.settlementEvidence ?? `${finding.location}${finding.conditions ? ` — ${finding.conditions}` : ''}`,
            disputed: finding.status === 'disputed',
            status: finding.status,
            choices: ['Accept', 'Fix'],
        });
    }

    return cards.sort((a, b) => a.subjectKey.localeCompare(b.subjectKey));
}

/**
 * Checks whether any covered `critical` requirement lacks authorized independent audit proof
 * (`met` from an authorized `CLOSING_AUDIT` task, or `broken` backed by a finding).
 *
 * AU-9 guarantees:
 * - Verdicts are accepted ONLY from authorized independent `CLOSING_AUDIT` tasks (never ordinary
 *   build/feature/remediation tasks).
 * - A missing verdict for any covered Critical requirement is treated as unproven (never ignored).
 * - Missing mandatory proof stays a separate check hold that Accept/Fix risk decisions cannot bypass.
 */
export function missingCriticalProofReason(punchList: PunchList, run: PunchListRun): string | null {
    const criticalIds = new Set(
        (punchList.requirements ?? [])
            .filter((req) => req.status === 'covered' && req.severity === 'critical')
            .map((req) => req.id),
    );

    if (criticalIds.size === 0) return null;

    const authorizedAuditIds = new Set(
        punchList.tasks
            .filter((task) => task.mode === 'CLOSING_AUDIT')
            .map((task) => task.id),
    );
    const latestVerdict = new Map<string, { verdict: 'met' | 'broken' | 'unproven'; evidence: string; finding: string | null; auditTask: string; findingExists: boolean }>();

    for (const taskRun of run.tasks) {
        if (taskRun.status !== 'done') {
            continue;
        }

        if (!authorizedAuditIds.has(taskRun.id) && taskRun.repairVerifyOf === undefined) {
            continue;
        }

        const reportedIds = new Set(
            taskRunFindings(taskRun)
                .map(({ finding }) => (finding.id ?? '').trim())
                .filter((id) => id !== ''),
        );

        for (const review of taskRun.result?.requirementReview ?? []) {
            if (criticalIds.has(review.requirement)) {
                const refId = review.finding?.trim() ?? '';

                latestVerdict.set(review.requirement, {
                    verdict: review.verdict,
                    evidence: review.evidence,
                    finding: review.finding,
                    auditTask: taskRun.id,
                    findingExists: refId !== '' && reportedIds.has(refId),
                });
            }
        }
    }

    const unproven: string[] = [];

    for (const id of criticalIds) {
        const entry = latestVerdict.get(id);

        if (entry === undefined) {
            unproven.push(`${id}: no authorized closing audit verdict recorded`);
            continue;
        }

        if (entry.verdict === 'unproven') {
            unproven.push(`${id}: ${entry.evidence}`);
        } else if (entry.verdict === 'broken') {
            if (entry.finding === null || entry.finding.trim() === '') {
                unproven.push(`${id}: marked broken with no finding (${entry.evidence})`);
            } else if (!entry.findingExists) {
                unproven.push(`${id}: marked broken naming nonexistent finding "${entry.finding.trim()}" in ${entry.auditTask}`);
            }
        }
    }

    if (unproven.length === 0) return null;

    return `check hold: mandatory proof is missing for critical ${unproven.length === 1 ? 'requirement' : 'requirements'} (${unproven.join('; ')}); prove the requirement rather than accepting risk`;
}
