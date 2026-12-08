import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Git } from './git.ts';
import { digestOfJson } from './kernel.ts';
import type { Digest } from './kernel.ts';
import { cleanGitEnv } from './ownership.ts';
import { reportsFixedFindings, reviewSteps } from './punch-list.ts';
import type { PunchList } from './punch-list.ts';
import { findingIdsIn } from './result.ts';
import type { ReviewFinding } from './result.ts';
import { punchListRunProvenance } from './state.ts';
import type { PunchListRun, TaskRun } from './state.ts';

/** A file and a line that a finding's location names. */
export interface LocationRef {
    path: string;
    line: number;
}

/**
 * Where the lines that a finding names came from: the commit of the run that last changed them, the task that made it,
 * and the reviews of the run that had already checked that commit.
 */
export interface FindingOrigin {
    /** Zero-based queue occurrence of the punch list that reported this finding. */
    occurrence?: number;
    /** Durable submission attempt of the reporting task (AU-38). */
    attempt?: number;
    /** The finding's id. */
    finding: string;
    /** The file and the line where the runner found the commit. */
    location: string;
    /** The commit, or null when the finding names the fix it concerns but its lines are older than that fix. */
    commit: string | null;
    /** The task of the run whose commit last changed those lines, or the task that made the fix the finding names. */
    introducedBy: string;
    /** When that task fixes findings: the findings that its commit fixes. The new finding is then a defect in those fixes. */
    inFixOf: string[];
    /**
     * The earlier reviews and audits of the run that checked that commit, when the finding is in no fix. Either one
     * of them missed the defect, or a later change elsewhere made these lines wrong, so a person reads the history.
     */
    missedBy: string[];
}

/** How many lines before and after the named line the runner looks for a line that a task of the run changed. */
const reach = 10;

/** The file:line references in a finding's location, such as app/Rules.php:42, in order and without repeats. */
export function locationRefs(location: string): LocationRef[] {
    const refs: LocationRef[] = [];

    for (const match of location.matchAll(/([^\s:;,()`'"[\]]+\.[A-Za-z0-9]+):(\d+)/gu)) {
        const ref = { path: match[1]!.replace(/^\.\//, ''), line: Number(match[2]) };

        if (ref.line > 0 && !refs.some((other) => other.path === ref.path && other.line === ref.line)) refs.push(ref);
    }

    return refs;
}

/**
 * The commits that a task of the review tail checks, or null for a remediation or when the commits aren't known yet:
 * - the closing review, or a first closing audit: the punch list's commits before the task started;
 * - a post-review, or a later audit: the commits of the task that it checks.
 */
export function reviewedRange(punchList: PunchList, run: PunchListRun, taskId: string): { from: string; to: string } | null {
    const step = reviewSteps(punchList).find((entry) => entry.id === taskId);
    const task = run.tasks.find((entry) => entry.id === taskId);

    if (step === undefined || step.role === 'remediation' || task?.startCommit == null) {
        return null;
    }

    if (step.of === null) {
        const first = run.tasks[0]?.startCommit;

        return first == null ? null : { from: first, to: task.startCommit };
    }

    const of = run.tasks.find((entry) => entry.id === step.of);

    return of?.startCommit == null || of.endCommit == null ? null : { from: of.startCommit, to: of.endCommit };
}

const escapeOriginRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function splitOriginRunId(runId: string | undefined): { base: string; hash?: string } | undefined {
    if (runId === undefined || runId === '') return undefined;

    const match = /^(.+)@([0-9a-f]{8})$/i.exec(runId);

    return match === null
        ? { base: runId }
        : { base: match[1]!, hash: match[2]!.toLowerCase() };
}

function originRunIdsMatch(
    refRunId: string | undefined,
    expectedRunId: string | undefined,
    storeDirectory?: string,
): boolean {
    const ref = splitOriginRunId(refRunId);
    const exp = splitOriginRunId(expectedRunId);

    if (ref === undefined || exp === undefined) return true;
    if (ref.base !== exp.base) return false;
    if (ref.hash === undefined) return true;
    if (exp.hash !== undefined) return ref.hash === exp.hash;

    if (storeDirectory !== undefined && storeDirectory !== '') {
        const candidates = new Set<string>([resolve(storeDirectory)]);

        try {
            candidates.add(realpathSync(storeDirectory));
        } catch {
            // Fall back to resolved path only.
        }

        for (const dir of candidates) {
            if (createHash('sha256').update(dir).digest('hex').slice(0, 8) === ref.hash) {
                return true;
            }
        }
    }

    return false;
}

function collectFindingTextsForAttempt(task: TaskRun | undefined, attempt: number, findingId: string): string[] {
    if (task === undefined) return [];

    const texts: string[] = [];

    for (const recorded of task.recordedFindings ?? []) {
        if (recorded.attempt === attempt && recorded.finding.id === findingId) {
            texts.push(`${recorded.finding.title}\n${recorded.finding.location}\n${recorded.finding.conditions ?? ''}`);
        }
    }

    if ((task.attempt ?? 1) === attempt) {
        for (const entry of task.result?.findings ?? []) {
            if (entry.id === findingId) {
                texts.push(`${entry.title}\n${entry.location}\n${entry.conditions ?? ''}`);
            }
        }
    }

    return texts;
}

function maskSpansInUtf16(text: string, spans: readonly { start: number; end: number }[]): string {
    if (spans.length === 0) return text;

    // Use UTF-16 code units (`split('')`, NOT `[...text]`) so match.index offsets stay exact after non-BMP emojis.
    const chars = text.split('');

    for (const span of spans) {
        for (let idx = span.start; idx < span.end; idx += 1) {
            chars[idx] = ' ';
        }
    }

    return chars.join('');
}

function extractReferencedAttempt(
    texts: readonly string[],
    targetTaskId: string,
    targetFindingId: string,
    listId: string | undefined,
    expectedOccurrence: number,
    expectedRunId: string | undefined,
    storeDirectory?: string,
): number | undefined {
    if (texts.length === 0 || !targetTaskId || !targetFindingId) return undefined;

    const taskPattern = escapeOriginRegExp(targetTaskId);
    const idPattern = escapeOriginRegExp(targetFindingId);
    const listPattern = listId !== undefined && listId !== '' ? escapeOriginRegExp(listId) : null;
    const colonRe = new RegExp(
        `(?:^|[^A-Za-z0-9._-])((?:([A-Za-z0-9._-]+(?:@[0-9a-f]{8})?)\\/(\\d+)\\/)?${taskPattern}#(\\d+):(?:finding:)?${idPattern})(?=$|[^A-Za-z0-9._-])`,
        'g',
    );
    const slashRe = listPattern === null
        ? null
        : new RegExp(
            `(?:^|[^A-Za-z0-9._-])(([A-Za-z0-9._-]+(?:@[0-9a-f]{8})?)\\/(?:(\\d+)\\/)?${listPattern}\\/${taskPattern}\\/${idPattern}#a(\\d+))(?=$|[^A-Za-z0-9._-])`,
            'g',
        );
    let matchedAttempt: number | undefined;

    for (const text of texts) {
        for (const match of text.matchAll(colonRe)) {
            const refRunId = match[2];
            const refOcc = match[3] !== undefined ? Number(match[3]) : undefined;
            const refAttempt = Number(match[4]);

            if (!originRunIdsMatch(refRunId, expectedRunId, storeDirectory)) continue;
            if (refOcc !== undefined && refOcc !== expectedOccurrence) continue;
            if (Number.isInteger(refAttempt) && refAttempt > 0) matchedAttempt = refAttempt;
        }

        if (slashRe !== null) {
            for (const match of text.matchAll(slashRe)) {
                const refRunId = match[2];
                const refOcc = match[3] !== undefined ? Number(match[3]) : 0;
                const refAttempt = Number(match[4]);

                if (!originRunIdsMatch(refRunId, expectedRunId, storeDirectory)) continue;
                if (refOcc !== expectedOccurrence) continue;
                if (Number.isInteger(refAttempt) && refAttempt > 0) matchedAttempt = refAttempt;
            }
        }
    }

    return matchedAttempt;
}

/** Positive-only cache of immutable Git commit messages (`${dir}\0${sha}` -> message); misses are NEVER cached so `git fetch --unshallow` is immediately observed (AU-38). */
const commitMessageCache = new Map<string, string>();

function discoverStateHomeRepositories(run: PunchListRun): string[] {
    const isDirEntry = (parent: string, entry: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }): boolean => {
        if (entry.isDirectory()) return true;
        if (!entry.isSymbolicLink()) return false;

        try {
            return statSync(join(parent, entry.name)).isDirectory();
        } catch {
            return false;
        }
    };
    const envXdg = process.env['XDG_STATE_HOME'];
    const envHome = process.env['HOME'];
    const stateHomes = [...new Set([
        // Preserve empty `XDG_STATE_HOME=""` (`join('', 'ladstack')` = `./ladstack`) alongside
        // XDG default `~/.local/state` so direct JSON reads find archives created under either layout (AU-38).
        ...(envXdg !== undefined ? [envXdg] : []),
        ...(envHome !== undefined && envHome !== '' ? [join(envHome, '.local', 'state')] : []),
        join(homedir(), '.local', 'state'),
    ])];
    const matchingRepos = new Set<string>();
    const otherRepos = new Set<string>();

    for (const stateHome of stateHomes) {
        const ladDir = join(stateHome, 'ladstack');

        if (!existsSync(ladDir)) continue;

        let repoDirs;

        try {
            repoDirs = readdirSync(ladDir, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const repoEntry of repoDirs) {
            if (!isDirEntry(ladDir, repoEntry)) continue;

            const repoStateDir = join(ladDir, repoEntry.name);
            let runDirs;

            try {
                runDirs = readdirSync(repoStateDir, { withFileTypes: true });
            } catch {
                continue;
            }

            for (const runEntry of runDirs) {
                if (!isDirEntry(repoStateDir, runEntry) || runEntry.name === 'bench' || runEntry.name === 'starts') continue;

                const statePath = join(repoStateDir, runEntry.name, 'state.json');

                if (!existsSync(statePath)) continue;

                try {
                    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as {
                        runId?: unknown;
                        repository?: unknown;
                        punchLists?: { id?: unknown; file?: unknown; digest?: unknown }[];
                    };

                    if (typeof parsed.repository !== 'string' || parsed.repository === '' || !existsSync(parsed.repository)) {
                        continue;
                    }

                    const matchesRun = (typeof run.runId === 'string' && run.runId !== '' && parsed.runId === run.runId)
                        || (Array.isArray(parsed.punchLists) && parsed.punchLists.some(
                            (pl) => pl.id === run.id && (pl.digest === run.digest || pl.file === run.file),
                        ));

                    if (matchesRun) {
                        matchingRepos.add(parsed.repository);
                        otherRepos.delete(parsed.repository);
                    } else if (!matchingRepos.has(parsed.repository)) {
                        otherRepos.add(parsed.repository);
                    }
                } catch {
                    // Skip unreadable state files.
                }
            }
        }
    }

    return [...matchingRepos, ...otherRepos];
}

function readCommitMessageForOrigin(
    run: PunchListRun,
    sha: string,
    repositoryRoot?: string,
): string | null {
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) return null;

    const tryDirs = (dirs: readonly (string | undefined)[]): string | null => {
        for (const dir of dirs) {
            if (typeof dir !== 'string' || dir === '' || !existsSync(dir)) continue;

            const key = `${dir}\0${sha}`;
            const cached = commitMessageCache.get(key);

            if (cached !== undefined) return cached;

            const proc = spawnSync('git', ['-C', dir, 'show', '-s', '--format=%s%n%b', sha], {
                env: cleanGitEnv(),
                encoding: 'utf8',
                timeout: 5000,
            });

            if (proc.status === 0) {
                const msg = proc.stdout.trim();

                commitMessageCache.set(key, msg);

                return msg;
            }
        }

        return null;
    };

    const provenance = punchListRunProvenance(run);
    const directCandidates = [...new Set([
        repositoryRoot,
        provenance?.openedRepository,
        provenance?.repository,
        typeof run.file === 'string' && run.file !== '' ? dirname(run.file) : undefined,
    ])];
    const directHit = tryDirs(directCandidates);

    if (directHit !== null) return directHit;

    // AU-38: For direct JSON reads of external-list archives (where `run.file` lies outside the repo
    // and no `RunStore.load()` provenance or `repositoryRoot` was passed), locate the owning repo
    // from `XDG_STATE_HOME` / `~/.local/state/ladstack` (or `cwd` for full commit OIDs). Because
    // Git commit OIDs are content-addressed over the commit message, any repo containing `sha`
    // yields the exact immutable message.
    const discovered = discoverStateHomeRepositories(run);
    const extraCandidates = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(sha)
        ? [...discovered, process.cwd()]
        : discovered;

    return tryDirs(extraCandidates);
}

/**
 * Re-resolves a cached origin against the reporting finding's text (and, for commit-backed origins,
 * the actual commit message when accessible) using the exact same qualified-reference rules as
 * `findingOrigins` (AU-38):
 * - Returns `null` when a named-reference origin (`commit === null`) is backed solely by a
 *   foreign-run, foreign-occurrence, foreign-list, nonexistent/later-task, or nonexistent-attempt
 *   qualified reference.
 * - Re-attributes stale pre-Wave `introducedBy` / `inFixOf` values when a same-run qualified
 *   reference explicitly names an earlier fixer (e.g. `reconcile-first` rather than latest fixer
 *   `reconcile-second`), so `originChain`, `buildScorecard`, `tailSection`, and `taskPrompt` agree
 *   with fresh `findingOrigins`.
 * - For commit-backed origins (`commit !== null`), recomputes `fromCommit` from the actual commit
 *   message (preserving any ID that genuinely came from that commit while stripping IDs polluted
 *   solely by invalid qualified references in the finding text).
 */
export function normalizeCachedOrigin(
    run: PunchListRun,
    task: TaskRun,
    origin: FindingOrigin,
    expectedRunId: string | undefined = run.runId,
    repositoryRoot?: string,
): FindingOrigin | null {
    if (origin.inFixOf.length === 0) return origin;

    const effectiveExpectedRunId = expectedRunId ?? run.runId;
    const storeDirectory = punchListRunProvenance(run)?.storeDirectory;
    // AU-38: Unstamped legacy origins (written by pre-Wave archives before `origin.attempt` existed)
    // belong to attempt 1, never to a later resubmission attempt on `task`.
    const texts = [...new Set(collectFindingTextsForAttempt(task, origin.attempt ?? 1, origin.finding))];

    if (texts.length === 0) return origin;

    const taskIndex = run.tasks.findIndex((entry) => entry.id === task.id);
    const earlierTasks = run.tasks.slice(0, taskIndex >= 0 ? taskIndex : run.tasks.length);
    const earlierTaskIds = new Set(earlierTasks.map((entry) => entry.id));
    const allKnownTaskIds = new Set(run.tasks.map((entry) => entry.id));
    const fixedBy = new Map<string, string>();
    const fixedByTask = new Map<string, Set<string>>();
    const fixedByTaskAttempt = new Map<string, Set<string>>();
    const recordFixed = (fixerTaskId: string, attempt: number, entry: ReviewFinding): void => {
        if (!entry.fixed || entry.id === undefined || entry.id === '') return;

        fixedBy.set(entry.id, fixerTaskId);

        let taskSet = fixedByTask.get(fixerTaskId);

        if (taskSet === undefined) {
            taskSet = new Set<string>();
            fixedByTask.set(fixerTaskId, taskSet);
        }

        taskSet.add(entry.id);

        const attemptKey = `${fixerTaskId}#${Math.max(1, attempt)}`;
        let attemptSet = fixedByTaskAttempt.get(attemptKey);

        if (attemptSet === undefined) {
            attemptSet = new Set<string>();
            fixedByTaskAttempt.set(attemptKey, attemptSet);
        }

        attemptSet.add(entry.id);
    };

    for (const earlier of earlierTasks) {
        for (const recorded of earlier.recordedFindings ?? []) {
            recordFixed(earlier.id, recorded.attempt, recorded.finding);
        }

        for (const entry of earlier.result?.findings ?? []) {
            recordFixed(earlier.id, earlier.attempt ?? 1, entry);
        }
    }

    const candidateIds = [...new Set([...fixedBy.keys(), ...origin.inFixOf])];

    if (candidateIds.length === 0) return origin;

    const idPattern = candidateIds
        .slice()
        .sort((a, b) => b.length - a.length)
        .map(escapeOriginRegExp)
        .join('|');
    const expectedOccurrence = run.occurrence ?? 0;
    const colonRe = new RegExp(
        `(?:^|[^A-Za-z0-9._-])((?:([A-Za-z0-9._-]+(?:@[0-9a-f]{8})?)\\/(\\d+)\\/)?([A-Za-z0-9._-]+)(?:#([A-Za-z0-9._-]+))?:(finding:)?(${idPattern}))(?=$|[^A-Za-z0-9._-])`,
        'g',
    );
    const slashRe = new RegExp(
        `(?:^|[^A-Za-z0-9._-])(([A-Za-z0-9._-]+(?:@[0-9a-f]{8})?)\\/(?:(\\d+)\\/)?([A-Za-z0-9._-]+)\\/([A-Za-z0-9._-]+)\\/(${idPattern})(?:#a([A-Za-z0-9._-]+))?)(?=$|[^A-Za-z0-9._-])`,
        'g',
    );
    const PLAIN_COLON_LABELS = new Set(['finding', 'fix', 'fixes', 'fixed', 're', 'ref', 'refs', 'see', 'id']);
    const hasRecordedFixers = fixedBy.size > 0;
    const qualifiedHits: { id: string; task: string; order: number }[] = [];
    const bareHits: { id: string; task: string; order: number }[] = [];
    const invalidQualifiedIds = new Set<string>();
    let sawInvalidQualified = false;
    let baseOrder = 0;

    for (const text of texts) {
        const maskedSpans: { start: number; end: number }[] = [];

        for (const match of text.matchAll(colonRe)) {
            const fullToken = match[1]!;
            const refRunId = match[2];
            const refOcc = match[3] !== undefined ? Number(match[3]) : undefined;
            const refTask = match[4]!;
            const refAttempt = match[5];
            const hasFindingMarker = match[6] !== undefined;
            const refId = match[7]!;

            if (!hasFindingMarker
                && refRunId === undefined
                && refOcc === undefined
                && refAttempt === undefined
                && !allKnownTaskIds.has(refTask)
                && PLAIN_COLON_LABELS.has(refTask.toLowerCase())) {
                continue;
            }

            const offset = match.index! + match[0].length - fullToken.length;

            maskedSpans.push({ start: offset, end: offset + fullToken.length });

            if (!originRunIdsMatch(refRunId, effectiveExpectedRunId, storeDirectory)) {
                sawInvalidQualified = true;
                invalidQualifiedIds.add(refId);
                continue;
            }

            if (refOcc !== undefined && refOcc !== expectedOccurrence) {
                sawInvalidQualified = true;
                invalidQualifiedIds.add(refId);
                continue;
            }

            if (!earlierTaskIds.has(refTask)) {
                sawInvalidQualified = true;
                invalidQualifiedIds.add(refId);
                continue;
            }

            if (hasRecordedFixers) {
                if (refAttempt !== undefined) {
                    if (!/^\d+$/.test(refAttempt) || !(fixedByTaskAttempt.get(`${refTask}#${Number(refAttempt)}`)?.has(refId) ?? false)) {
                        sawInvalidQualified = true;
                        invalidQualifiedIds.add(refId);
                        continue;
                    }
                } else if (!(fixedByTask.get(refTask)?.has(refId) ?? false)) {
                    sawInvalidQualified = true;
                    invalidQualifiedIds.add(refId);
                    continue;
                }
            }

            qualifiedHits.push({ id: refId, task: refTask, order: baseOrder + offset });
        }

        for (const match of text.matchAll(slashRe)) {
            const fullToken = match[1]!;
            const refRunId = match[2];
            const refOcc = match[3] !== undefined ? Number(match[3]) : 0;
            const refList = match[4]!;
            const refTask = match[5]!;
            const refId = match[6]!;
            const refAttempt = match[7];
            const offset = match.index! + match[0].length - fullToken.length;

            maskedSpans.push({ start: offset, end: offset + fullToken.length });

            if (!originRunIdsMatch(refRunId, effectiveExpectedRunId, storeDirectory)) {
                sawInvalidQualified = true;
                invalidQualifiedIds.add(refId);
                continue;
            }

            if (refOcc !== expectedOccurrence || (run.id !== undefined && run.id !== '' && refList !== run.id)) {
                sawInvalidQualified = true;
                invalidQualifiedIds.add(refId);
                continue;
            }

            if (!earlierTaskIds.has(refTask)) {
                sawInvalidQualified = true;
                invalidQualifiedIds.add(refId);
                continue;
            }

            if (hasRecordedFixers) {
                if (refAttempt !== undefined) {
                    if (!/^\d+$/.test(refAttempt) || !(fixedByTaskAttempt.get(`${refTask}#${Number(refAttempt)}`)?.has(refId) ?? false)) {
                        sawInvalidQualified = true;
                        invalidQualifiedIds.add(refId);
                        continue;
                    }
                } else if (!(fixedByTask.get(refTask)?.has(refId) ?? false)) {
                    sawInvalidQualified = true;
                    invalidQualifiedIds.add(refId);
                    continue;
                }
            }

            qualifiedHits.push({ id: refId, task: refTask, order: baseOrder + offset });
        }

        const masked = maskSpansInUtf16(text, maskedSpans);
        const barePool = hasRecordedFixers ? [...fixedBy.keys()] : candidateIds;
        const bareIds = findingIdsIn(masked, barePool.filter((id) => id !== origin.finding));

        for (const id of bareIds) {
            const re = new RegExp(`(?<![A-Za-z0-9._-])${escapeOriginRegExp(id)}(?![A-Za-z0-9._-])`);
            const pos = masked.search(re);

            bareHits.push({
                id,
                task: fixedBy.get(id) ?? origin.introducedBy,
                order: baseOrder + (pos >= 0 ? pos : text.length),
            });
        }

        baseOrder += text.length + 1;
    }

    const allHits = [...qualifiedHits, ...bareHits].sort((a, b) => a.order - b.order);

    // AU-38: For commit-backed origins (`commit !== null`), recompute `fromCommit` against the
    // actual commit message when accessible so IDs genuinely fixed by `origin.commit` are ALWAYS
    // preserved (matching fresh `findingOrigins`) while IDs polluted solely by invalid qualified
    // references in the finding text are ALWAYS stripped! When no git repository is accessible on
    // disk, preserve the `fromCommit` prefix of `origin.inFixOf` (since pre-Wave `develop` built
    // `[...new Set([...fromCommit, ...named])]` with `fromCommit.length > 0` whenever `commit !== null`).
    if (origin.commit !== null) {
        if (!sawInvalidQualified) return origin;

        const validNamed = [...new Set(allHits.map((hit) => hit.id))];
        const commitOwnerFixed = fixedByTask.get(origin.introducedBy);
        const ownerFixedIds = commitOwnerFixed === undefined ? [] : [...commitOwnerFixed];
        const commitMsg = readCommitMessageForOrigin(run, origin.commit, repositoryRoot);

        if (commitMsg !== null) {
            const fromCommit = ownerFixedIds.length > 0 ? findingIdsIn(commitMsg, ownerFixedIds) : [];
            const recomputed = [...new Set([...fromCommit, ...validNamed])];
            const unchanged = recomputed.length === origin.inFixOf.length
                && recomputed.every((id, idx) => origin.inFixOf[idx] === id);

            return unchanged ? origin : { ...origin, inFixOf: recomputed };
        }

        const validHitIds = new Set(validNamed);
        const preserved: string[] = [];
        let passedCommitPrefix = false;

        for (const id of origin.inFixOf) {
            const isValid = validHitIds.has(id);
            const isInvalidOnly = invalidQualifiedIds.has(id) && !isValid;

            if (isInvalidOnly) {
                if (!passedCommitPrefix && (commitOwnerFixed?.has(id) ?? false)) {
                    preserved.push(id);
                }
            } else {
                preserved.push(id);
                passedCommitPrefix = true;
            }
        }

        const unchanged = preserved.length === origin.inFixOf.length
            && preserved.every((id, idx) => origin.inFixOf[idx] === id);

        return unchanged ? origin : { ...origin, inFixOf: preserved };
    }

    if (allHits.length > 0) {
        return {
            ...origin,
            introducedBy: allHits.at(-1)!.task,
            inFixOf: [...new Set(allHits.map((hit) => hit.id))],
        };
    }

    if (sawInvalidQualified) {
        return null;
    }

    return origin;
}

/**
 * Returns true when a named-reference origin (`commit === null`) in `task` is backed solely by a
 * foreign or invalid qualified finding reference rather than a valid same-run origin (AU-38).
 */
export function isForeignRunOrigin(
    run: PunchListRun,
    task: TaskRun,
    origin: FindingOrigin,
    expectedRunId: string | undefined = run.runId,
    repositoryRoot?: string,
): boolean {
    return normalizeCachedOrigin(run, task, origin, expectedRunId, repositoryRoot) === null;
}

/**
 * Finds, for each finding of a review or an audit, the commit of the run that last changed the lines it names. The
 * runner reads git blame at the task's start commit, on the named line and up to ten lines around it. It takes the
 * named line's commit when an earlier task of the run made it, and otherwise the commit of the latest task that
 * changed a line in that window. A finding whose text names a finding that an earlier task fixed is a defect of that
 * fix, also when its lines are older. A finding with neither gets no origin: the defect is older than the run. The
 * result is a strong hint, not a proof: a person reads the commit to confirm it.
 *
 * @param at The commit where the findings' line numbers hold: the reviewing task's start commit.
 * @param expectedRunId Optional owning run ID used to reject foreign-run qualified references.
 */
export function findingOrigins(
    git: Git,
    punchList: PunchList,
    run: PunchListRun,
    taskId: string,
    findings: ReviewFinding[],
    at: string,
    expectedRunId: string | undefined = run.runId,
): FindingOrigin[] {
    const index = run.tasks.findIndex((entry) => entry.id === taskId);
    const earlier = run.tasks.slice(0, Math.max(index, 0)).filter((task) => task.status === 'done' && task.startCommit != null && task.endCommit != null && task.startCommit !== task.endCommit);
    const owners = new Map<string, { task: string; message: string }>();

    for (const task of earlier) {
        for (const commit of git.commitsSince(task.startCommit!, task.endCommit!)) owners.set(commit.sha, { task: task.id, message: `${commit.subject}\n${commit.body}` });
    }

    if (owners.size === 0) {
        return [];
    }

    const reviewed = reviewSteps(punchList)
        .filter((step) => step.role !== 'remediation' && run.tasks.slice(0, Math.max(index, 0)).some((task) => task.id === step.id && task.status === 'done' && task.skipped === undefined))
        .flatMap((step) => {
            const range = reviewedRange(punchList, run, step.id);

            return range === null ? [] : [{ id: step.id, commits: new Set(git.commitsSince(range.from, range.to).map((commit) => commit.sha)) }];
        });
    let files: string[] | null = null;
    const resolve = (path: string): string | null => {
        files ??= git.filesAt(at);

        if (files.includes(path)) return path;

        const matches = files.filter((file) => file.endsWith(`/${path}`));

        return matches.length === 1 ? matches[0]! : null;
    };
    const origins: FindingOrigin[] = [];

    /** Each finding that earlier tasks fixed: per-task and per-(task, attempt) fixed IDs across both recordedFindings and final result, plus latest fixer per ID for bare text references. */
    const fixedBy = new Map<string, string>();
    const fixedByTask = new Map<string, Set<string>>();
    const fixedByTaskAttempt = new Map<string, Set<string>>();
    const recordFixed = (fixerTaskId: string, attempt: number, entry: ReviewFinding): void => {
        if (!entry.fixed || entry.id === undefined || entry.id === '') return;

        fixedBy.set(entry.id, fixerTaskId);

        let taskSet = fixedByTask.get(fixerTaskId);

        if (taskSet === undefined) {
            taskSet = new Set<string>();
            fixedByTask.set(fixerTaskId, taskSet);
        }

        taskSet.add(entry.id);

        const attemptKey = `${fixerTaskId}#${Math.max(1, attempt)}`;
        let attemptSet = fixedByTaskAttempt.get(attemptKey);

        if (attemptSet === undefined) {
            attemptSet = new Set<string>();
            fixedByTaskAttempt.set(attemptKey, attemptSet);
        }

        attemptSet.add(entry.id);
    };

    for (const task of run.tasks.slice(0, Math.max(index, 0))) {
        const definition = punchList.tasks.find((entry) => entry.id === task.id);

        if (definition === undefined || !reportsFixedFindings(definition)) continue;

        for (const recorded of task.recordedFindings ?? []) {
            recordFixed(task.id, recorded.attempt, recorded.finding);
        }

        for (const entry of task.result?.findings ?? []) {
            recordFixed(task.id, task.attempt ?? 1, entry);
        }
    }

    const earlierTaskIds = new Set(run.tasks.slice(0, Math.max(index, 0)).map((task) => task.id));
    const allKnownTaskIds = new Set([
        ...run.tasks.map((task) => task.id),
        ...punchList.tasks.map((task) => task.id),
    ]);
    const expectedOccurrence = run.occurrence ?? 0;
    const storeDirectory = punchListRunProvenance(run)?.storeDirectory;

    /**
     * Resolves explicit task-qualified finding references (`<taskId>(?:#<attempt>)?:(?:finding:)?<id>`,
     * optionally prefixed with `<runId>/<occurrence>/`, or canonical slash-delimited ledger keys) BEFORE
     * bare ID matching so reused local IDs like `first-review#1:F-1` attribute to `first-review` even when
     * a later task also fixed `F-1` or `first-review` later resubmitted, while rejecting and masking
     * foreign run IDs, nonexistent attempts, nonexistent/later tasks, and foreign occurrences.
     */
    const resolveNamedFixRefs = (text: string, currentFindingId: string): { id: string; task: string }[] => {
        const allFixedIds = [...fixedBy.keys()];

        if (allFixedIds.length === 0) return [];

        const qualifiedHits: { id: string; task: string; start: number; end: number }[] = [];
        const maskedSpans: { start: number; end: number }[] = [];
        const idPattern = allFixedIds
            .slice()
            .sort((a, b) => b.length - a.length)
            .map(escapeOriginRegExp)
            .join('|');

        const PLAIN_COLON_LABELS = new Set(['finding', 'fix', 'fixes', 'fixed', 're', 'ref', 'refs', 'see', 'id']);
        const evaluateQualified = (
            fullToken: string,
            matchStart: number,
            matchLength: number,
            opts: {
                refRunId: string | undefined;
                refOcc: string | undefined;
                implicitOccZero?: boolean;
                refList?: string;
                refTask: string;
                refAttempt: string | undefined;
                refId: string;
                alwaysQualified: boolean;
            },
        ): void => {
            const { refRunId, refOcc, implicitOccZero = false, refList, refTask, refAttempt, refId, alwaysQualified } = opts;

            if (!alwaysQualified
                && refRunId === undefined
                && refOcc === undefined
                && refAttempt === undefined
                && !allKnownTaskIds.has(refTask)
                && PLAIN_COLON_LABELS.has(refTask.toLowerCase())) {
                return;
            }

            const tokenOffset = matchStart + matchLength - fullToken.length;
            const tokenEnd = tokenOffset + fullToken.length;

            maskedSpans.push({ start: tokenOffset, end: tokenEnd });

            if (!originRunIdsMatch(refRunId, expectedRunId, storeDirectory)) {
                return;
            }

            if (!earlierTaskIds.has(refTask)) return;
            if (refList !== undefined && refList !== run.id) return;

            const effectiveOcc = refOcc !== undefined ? Number(refOcc) : (implicitOccZero ? 0 : undefined);

            if (effectiveOcc !== undefined && effectiveOcc !== expectedOccurrence) return;

            if (refAttempt !== undefined) {
                if (!/^\d+$/.test(refAttempt)) return;
                if (!(fixedByTaskAttempt.get(`${refTask}#${Number(refAttempt)}`)?.has(refId) ?? false)) return;
            } else if (!(fixedByTask.get(refTask)?.has(refId) ?? false)) {
                return;
            }

            qualifiedHits.push({ id: refId, task: refTask, start: tokenOffset, end: tokenEnd });
        };

        if (idPattern !== '') {
            const colonQualifiedRe = new RegExp(
                `(?:^|[^A-Za-z0-9._-])((?:([A-Za-z0-9._-]+(?:@[0-9a-f]{8})?)\\/(\\d+)\\/)?([A-Za-z0-9._-]+)(?:#([A-Za-z0-9._-]+))?:(finding:)?(${idPattern}))(?=$|[^A-Za-z0-9._-])`,
                'g',
            );

            for (const match of text.matchAll(colonQualifiedRe)) {
                evaluateQualified(match[1]!, match.index!, match[0].length, {
                    refRunId: match[2],
                    refOcc: match[3],
                    refTask: match[4]!,
                    refAttempt: match[5],
                    refId: match[7]!,
                    alwaysQualified: match[6] !== undefined,
                });
            }

            const slashQualifiedRe = new RegExp(
                `(?:^|[^A-Za-z0-9._-])(([A-Za-z0-9._-]+(?:@[0-9a-f]{8})?)\\/(?:(\\d+)\\/)?([A-Za-z0-9._-]+)\\/([A-Za-z0-9._-]+)\\/(${idPattern})(?:#a([A-Za-z0-9._-]+))?)(?=$|[^A-Za-z0-9._-])`,
                'g',
            );

            for (const match of text.matchAll(slashQualifiedRe)) {
                evaluateQualified(match[1]!, match.index!, match[0].length, {
                    refRunId: match[2],
                    refOcc: match[3],
                    implicitOccZero: true,
                    refList: match[4]!,
                    refTask: match[5]!,
                    refId: match[6]!,
                    refAttempt: match[7],
                    alwaysQualified: true,
                });
            }
        }

        const maskedText = maskSpansInUtf16(text, maskedSpans);

        const bareIds = findingIdsIn(maskedText, allFixedIds.filter((id) => id !== currentFindingId));
        const bareHits: { id: string; task: string; start: number }[] = [];

        for (const id of bareIds) {
            const ownerTask = fixedBy.get(id);

            if (ownerTask === undefined) continue;

            const re = new RegExp(`(?<![A-Za-z0-9._-])${escapeOriginRegExp(id)}(?![A-Za-z0-9._-])`);
            const pos = maskedText.search(re);

            bareHits.push({ id, task: ownerTask, start: pos >= 0 ? pos : text.length });
        }

        return [...qualifiedHits, ...bareHits]
            .sort((a, b) => a.start - b.start)
            .map(({ id, task }) => ({ id, task }));
    };

    for (const finding of findings) {
        if (finding.id === undefined || finding.id === '') continue;

        let hit: { path: string; line: number; sha: string } | undefined;

        for (const ref of locationRefs(finding.location)) {
            const path = resolve(ref.path);

            if (path === null) continue;

            // The named line's own commit when a task of the run made it. Otherwise the commit of the latest task in
            // the window: a defect beside a recent change most often comes from that change.
            const order = (sha: string): number => run.tasks.findIndex((task) => task.id === owners.get(sha)?.task);
            const lines = git.blameLines(at, path, Math.max(1, ref.line - reach), ref.line + reach).filter((entry) => owners.has(entry.sha));
            const line = lines.find((entry) => entry.line === ref.line)
                ?? lines.sort((a, b) => order(b.sha) - order(a.sha) || Math.abs(a.line - ref.line) - Math.abs(b.line - ref.line))[0];

            if (line !== undefined) {
                hit = { path, ...line };
                break;
            }
        }

        // A finding that names a fixed finding, such as "Fix R-10 leaves the invoice list with a wrong total" or an explicit
        // task-qualified ref "first-review#1:F-1", is a defect of that fix, also when its lines are older: the fix
        // changed code elsewhere, or left this path as it was.
        const namedRefs = resolveNamedFixRefs(`${finding.title}\n${finding.location}\n${finding.conditions ?? ''}`, finding.id);
        const named = [...new Set(namedRefs.map((ref) => ref.id))];
        const owner = hit === undefined ? undefined : owners.get(hit.sha)!;
        const ownerTask = owner === undefined ? undefined : punchList.tasks.find((task) => task.id === owner.task);
        const ownerFixedIds = owner === undefined ? [] : [...(fixedByTask.get(owner.task) ?? [])];
        const fromCommit = owner !== undefined && ownerTask !== undefined && reportsFixedFindings(ownerTask) && ownerFixedIds.length > 0
            ? findingIdsIn(owner.message, ownerFixedIds)
            : [];
        const inFixOf = [...new Set([...fromCommit, ...named])];

        if (hit === undefined && namedRefs.length === 0) continue;

        const introducedBy = fromCommit.length > 0 || namedRefs.length === 0 ? owner!.task : namedRefs.at(-1)!.task;

        const reportingTask = run.tasks[index];

        origins.push({
            ...(run.occurrence === undefined ? {} : { occurrence: run.occurrence }),
            ...(reportingTask?.attempt === undefined ? {} : { attempt: reportingTask.attempt }),
            finding: finding.id,
            location: hit === undefined ? (locationRefs(finding.location).map((ref) => `${ref.path}:${ref.line}`)[0] ?? finding.location) : `${hit.path}:${hit.line}`,
            commit: fromCommit.length > 0 || namedRefs.length === 0 ? hit!.sha : null,
            introducedBy,
            inFixOf,
            missedBy: inFixOf.length > 0 || hit === undefined ? [] : reviewed.filter((review) => review.id !== taskId && review.commits.has(hit.sha)).map((review) => review.id),
        });
    }

    return origins;
}

/**
 * The chain of findings that ends at a finding, oldest first: each finding in it is a defect in the fix of the one
 * before. ['A-1', 'B-1', 'C-1'] says that the fix of A-1 caused B-1, and the fix of B-1 caused C-1. A finding with no
 * such origin gives a chain of one. When `reportedByTask` is provided, disambiguates reused local finding IDs by
 * anchoring at the reporting task and stepping strictly backward through earlier tasks (AU-38).
 */
export function originChain(
    run: PunchListRun,
    finding: string,
    reportedByTask?: string,
    reportedByAttempt?: number,
    expectedRunId: string | undefined = run.runId,
    repositoryRoot?: string,
): string[] {
    const chain = [finding];
    const tagged = run.tasks.flatMap((task, taskIndex) => (task.origins ?? []).map((origin) => ({
        taskIndex,
        taskId: task.id,
        // AU-38: Legacy unstamped origins (`origin.attempt === undefined`) originated on attempt 1,
        // never on a later resubmitted `task.attempt`.
        attempt: origin.attempt ?? 1,
        origin,
    })));
    let maxTaskIndex = reportedByTask === undefined
        ? Number.POSITIVE_INFINITY
        : run.tasks.findIndex((task) => task.id === reportedByTask);

    if (maxTaskIndex === -1) maxTaskIndex = Number.POSITIVE_INFINITY;

    let targetTask: string | undefined = reportedByTask;
    let targetAttempt: number | undefined = reportedByAttempt;
    const taskReportedFinding = (taskId: string, findingId: string): boolean => {
        const task = run.tasks.find((entry) => entry.id === taskId);

        if (task === undefined) return false;

        return (task.result?.findings ?? []).some((entry) => entry.id === findingId)
            || (task.recordedFindings ?? []).some((entry) => entry.finding.id === findingId);
    };

    while (chain.length < 20) {
        const current = chain[0]!;
        const targetMatch = targetTask !== undefined
            ? (targetAttempt !== undefined
                ? tagged.find((entry) => entry.taskId === targetTask
                    && entry.taskIndex <= maxTaskIndex
                    && entry.origin.finding === current
                    && entry.attempt === targetAttempt)
                : [...tagged].reverse().find((entry) => entry.taskId === targetTask
                    && entry.taskIndex <= maxTaskIndex
                    && entry.origin.finding === current))
            : undefined;
        // Never cross identity to another attempt or an unrelated earlier task when an explicit
        // reporting/referenced attempt is missing or the referenced introducing task reported `current`
        // itself with no own origin.
        const blockFallback = targetTask !== undefined
            && targetMatch === undefined
            && (chain.length === 1 || targetAttempt !== undefined || taskReportedFinding(targetTask, current));
        const match = targetMatch
            ?? (blockFallback
                ? undefined
                : [...tagged].reverse().find((entry) => entry.taskIndex <= maxTaskIndex && entry.origin.finding === current));
        if (match === undefined) break;

        const reportingTask = run.tasks[match.taskIndex];
        const normalizedOrigin = reportingTask === undefined
            ? match.origin
            : normalizeCachedOrigin(run, reportingTask, match.origin, expectedRunId, repositoryRoot);
        const before = normalizedOrigin?.inFixOf ?? [];

        if (normalizedOrigin === null || before.length !== 1 || chain.includes(before[0]!)) break;

        const nextId = before[0]!;
        const referencedAttempt = extractReferencedAttempt(
            collectFindingTextsForAttempt(reportingTask, match.attempt, current),
            normalizedOrigin.introducedBy,
            nextId,
            run.id,
            run.occurrence ?? 0,
            expectedRunId,
            punchListRunProvenance(run)?.storeDirectory,
        );
        const introducedIndex = run.tasks.findIndex((task) => task.id === normalizedOrigin.introducedBy);
        const upperBound = introducedIndex !== -1 ? Math.min(match.taskIndex - 1, introducedIndex) : match.taskIndex - 1;

        maxTaskIndex = Math.max(0, upperBound);
        targetTask = normalizedOrigin.introducedBy;
        targetAttempt = referencedAttempt;
        chain.unshift(nextId);
    }

    return chain;
}

// ---------------------------------------------------------------------------
// Wave 3 Causal Nomination, Four-Cell Intervention Replay & Rule Trials (PL-3 R-4)
// ---------------------------------------------------------------------------

export const MIN_RULE_SHADOW_CHANGES = 10;

export type FourCellId = '00' | '01' | '10' | '11';

export type FourCellAttribution =
    | 'interaction'
    | 'implicates_A'
    | 'implicates_B'
    | 'either_sufficient'
    | 'predates_both'
    | 'fails_to_reproduce'
    | 'conditional_unresolved'
    | 'unresolved';

export interface CausalNomination {
    /** Exact key: `${occurrence}:${taskId}#${attempt}:${findingId}`. */
    nominationKey: string;
    occurrence: number;
    taskId: string;
    attempt: number;
    findingId: string;
    minimizedWitnessDigest: string;
    alternativeExplanation: string;
    parentOid: string;
    childOid: string;
    deltaA: { id: string; description: string };
    deltaB: { id: string; description: string };
    environmentId: string;
    checkId: string;
    neighborCheckId: string;
    /** Earlier successful sibling cases that MUST be preserved. */
    preservedSiblingCases: readonly string[];
    /** Source digest to detect source drift requiring witness rebinding. */
    witnessSourceDigest?: string;
}

export interface RestrictedEquivalenceProof {
    restrictedScopePaths: readonly string[];
    restrictedTreeDigest: string;
    targetRestrictedTreeDigest: string;
}

export type CellMaterializationResult =
    | {
        ok: true;
        treeOid: string;
        /** Required when cell '11' treeOid differs from childOid: cryptographic proof over the restricted scope. */
        equivalenceProof?: RestrictedEquivalenceProof;
    }
    | {
        ok: false;
        reason: 'conflict' | 'interface_changed' | 'error';
        detail: string;
    };

export interface CellRepeatObservation {
    /** Unique identifier of the clean environment reset for this repeat (must differ between repeat 1 and repeat 2). */
    resetToken: string;
    /** Unique observation identifier for this repeat (must differ between repeat 1 and repeat 2). */
    observationId: string;
    defectPresent: boolean;
    neighborPassed: boolean;
    preservedSiblingsPassed: boolean;
    sourceDigest?: string;
    /** Non-blank when execution failed due to infrastructure error (missing binary, timeout, signal), forcing `unresolved` (PL-3 R-4). */
    infrastructureError?: string | null;
}

export interface FourCellOutcomeRecord {
    cellId: FourCellId;
    treeOid: string;
    defectPresent: boolean;
    neighborPassed: boolean;
    preservedSiblingsPassed: boolean;
    stableAcrossTwoResets: boolean;
    repeatResetTokens: readonly [string, string];
    repeatObservationIds: readonly [string, string];
}

export interface FourCellReplayResult {
    nominationKey: string;
    attribution: FourCellAttribution;
    /** 4-bit string in `00,01,10,11` order when all 4 cells materialized and stabilized; else null. */
    bitPattern: string | null;
    cells: readonly FourCellOutcomeRecord[];
    requiresWitnessRebind: boolean;
    neighborRejected: boolean;
    siblingRegressed: boolean;
    reason: string;
}

/** Builds a canonical occurrence/finding-keyed causal nomination hypothesis (PL-3 R-4). */
export function nominateCausalHypothesis(input: Omit<CausalNomination, 'nominationKey'>): CausalNomination {
    if (input.findingId.trim() === '' || input.taskId.trim() === '') {
        throw new Error('causal nomination requires non-blank taskId and findingId');
    }
    if (input.minimizedWitnessDigest.trim() === '' || input.alternativeExplanation.trim() === '') {
        throw new Error('causal nomination requires minimizedWitnessDigest and alternativeExplanation');
    }
    if (input.parentOid.trim() === '' || input.childOid.trim() === '') {
        throw new Error('causal nomination requires parentOid and childOid');
    }

    return {
        ...input,
        nominationKey: `${input.occurrence}:${input.taskId}#${Math.max(1, input.attempt)}:${input.findingId}`,
    };
}

/**
 * Interprets the four-cell defect bit pattern in `(00, 01, 10, 11)` order per Blueprint Section 5:
 * - `0001`: interaction
 * - `0011`: implicates A
 * - `0101`: implicates B
 * - `0111`: either is sufficient in this context
 * - `1111`: predates both
 * - `0000`: fails to reproduce
 * - anything else: observed conditional evidence (`conditional_unresolved`)
 */
export function interpretFourCellBits(bitPattern: string): FourCellAttribution {
    switch (bitPattern) {
        case '0001': return 'interaction';
        case '0011': return 'implicates_A';
        case '0101': return 'implicates_B';
        case '0111': return 'either_sufficient';
        case '1111': return 'predates_both';
        case '0000': return 'fails_to_reproduce';
        default: return 'conditional_unresolved';
    }
}

/**
 * Materializes the four controlled Git intervention cells (`00=P`, `01=P+B`, `10=P+A`, `11=P+A+B`)
 * in a clean temporary worktree off `repoRoot` using real Git cherry-pick + `git write-tree`
 * without mutating the source checkout (PL-3 R-4).
 */
export function materializeGitFourCell(input: {
    repoRoot: string;
    cellId: FourCellId;
    parentOid: string;
    deltaACommit: string;
    deltaBCommit: string;
    tempDir: string;
}): CellMaterializationResult {
    const runGit = (cwd: string, args: string[]) => spawnSync('git', ['-C', cwd, ...args], {
        env: cleanGitEnv(),
        encoding: 'utf8',
        timeout: 15_000,
    });

    const wtDir = join(input.tempDir, `cell-${input.cellId}`);
    const addRes = runGit(input.repoRoot, ['worktree', 'add', '--detach', wtDir, input.parentOid]);

    if (addRes.status !== 0) {
        return { ok: false, reason: 'error', detail: (addRes.stderr || addRes.stdout).trim() };
    }

    try {
        const commitsToApply: string[] = input.cellId === '00'
            ? []
            : input.cellId === '01'
                ? [input.deltaBCommit]
                : input.cellId === '10'
                    ? [input.deltaACommit]
                    : [input.deltaACommit, input.deltaBCommit];

        for (const sha of commitsToApply) {
            const cp = runGit(wtDir, ['cherry-pick', '--no-commit', sha]);

            if (cp.status !== 0) {
                return { ok: false, reason: 'conflict', detail: `cherry-pick ${sha.slice(0, 8)} conflicted: ${(cp.stderr || cp.stdout).trim()}` };
            }
        }

        const treeRes = runGit(wtDir, ['write-tree']);

        if (treeRes.status !== 0) {
            return { ok: false, reason: 'error', detail: (treeRes.stderr || treeRes.stdout).trim() };
        }

        return { ok: true, treeOid: treeRes.stdout.trim() };
    } finally {
        runGit(input.repoRoot, ['worktree', 'remove', '--force', wtDir]);
    }
}

/**
 * Computes a real Git-derived restricted tree digest over ONLY `scopePaths` inside `treeOid` (PL-3 R-4).
 * Returns null if Git cannot inspect `treeOid` or if `scopePaths` is empty/invalid.
 */
export function computeRestrictedGitTreeDigest(
    repoRoot: string,
    treeOid: string,
    scopePaths: readonly string[],
): Digest | null {
    const cleanPaths = [...new Set(scopePaths.map((p) => p.trim().replaceAll('\\', '/').replace(/^\.\//, '')).filter((p) => p !== '' && !p.startsWith('..') && !p.startsWith('/')))].sort();

    if (cleanPaths.length === 0 || treeOid.trim() === '') return null;

    const res = spawnSync('git', ['-C', repoRoot, 'ls-tree', '-r', '-z', treeOid, '--', ...cleanPaths], {
        env: cleanGitEnv(),
        encoding: 'utf8',
        timeout: 15_000,
    });

    if (res.status !== 0) return null;

    const entries = res.stdout.split('\0').filter((entry) => entry !== '').sort();

    // PL-3 R-4: A restricted scope absent from the tree cannot establish restricted-tree equivalence!
    if (entries.length === 0) return null;

    return digestOfJson({ scopePaths: cleanPaths, entries });
}

/**
 * Executes the four-cell controlled causal intervention replay (`00=P, 01=P+B, 10=P+A, 11=P+A+B`):
 * 1. Materializes all four cells; verifies `00` equals nominated `parentOid` and `11` equals
 *    `childOid` (or carries a Git-verified `equivalenceProof` over the restricted scope).
 * 2. Runs the same check and neighbor control TWICE per cell with distinct independent `resetToken`
 *    and `observationId` values; returns `unresolved` on instability or duplicate reset evidence.
 * 3. Preserves observed `bitPattern` and returns `unresolved` whenever any neighbor fails, any
 *    preserved sibling regresses, or `witnessSourceDigest` is missing or drifted!
 */
export async function runFourCellIntervention(input: {
    nomination: CausalNomination;
    repoRoot?: string;
    materializeCell: (cellId: FourCellId, nomination: CausalNomination) => Promise<CellMaterializationResult>;
    runCellCheck: (cellId: FourCellId, treeOid: string, repeat: 1 | 2) => Promise<CellRepeatObservation>;
}): Promise<FourCellReplayResult> {
    const order: readonly FourCellId[] = ['00', '01', '10', '11'];
    const materialized = new Map<FourCellId, { treeOid: string; equivalenceProof?: RestrictedEquivalenceProof }>();

    for (const cellId of order) {
        const res = await input.materializeCell(cellId, input.nomination);

        if (!res.ok) {
            return {
                nominationKey: input.nomination.nominationKey,
                attribution: 'unresolved',
                bitPattern: null,
                cells: [],
                requiresWitnessRebind: false,
                neighborRejected: false,
                siblingRegressed: false,
                reason: `cell ${cellId} failed to materialize (${res.reason}): ${res.detail}`,
            };
        }
        materialized.set(cellId, {
            treeOid: res.treeOid,
            ...(res.equivalenceProof === undefined ? {} : { equivalenceProof: res.equivalenceProof }),
        });
    }

    // Verify cell `00` matches nominated parentOid!
    const cell00 = materialized.get('00')!;

    if (cell00.treeOid !== input.nomination.parentOid) {
        return {
            nominationKey: input.nomination.nominationKey,
            attribution: 'unresolved',
            bitPattern: null,
            cells: [],
            requiresWitnessRebind: true,
            neighborRejected: false,
            siblingRegressed: false,
            reason: `cell 00 tree ${cell00.treeOid} does not match nominated parentOid ${input.nomination.parentOid}`,
        };
    }

    // Verify cell `11` reconstructs target childOid OR provides a Git-verified cryptographic equivalenceProof (PL-3 R-4)!
    const cell11 = materialized.get('11')!;
    let hasValidEquivalenceProof = false;

    if (
        cell11.treeOid !== input.nomination.childOid
        && cell11.equivalenceProof !== undefined
        && cell11.equivalenceProof.restrictedScopePaths.length > 0
        && input.repoRoot !== undefined
        && input.repoRoot.trim() !== ''
    ) {
        const computedCell11 = computeRestrictedGitTreeDigest(input.repoRoot, cell11.treeOid, cell11.equivalenceProof.restrictedScopePaths);
        const computedChild = computeRestrictedGitTreeDigest(input.repoRoot, input.nomination.childOid, cell11.equivalenceProof.restrictedScopePaths);

        hasValidEquivalenceProof = computedCell11 !== null
            && computedChild !== null
            && computedCell11 === computedChild
            && cell11.equivalenceProof.restrictedTreeDigest === computedCell11
            && cell11.equivalenceProof.targetRestrictedTreeDigest === computedChild;
    }

    if (cell11.treeOid !== input.nomination.childOid && !hasValidEquivalenceProof) {
        return {
            nominationKey: input.nomination.nominationKey,
            attribution: 'unresolved',
            bitPattern: null,
            cells: [],
            requiresWitnessRebind: true,
            neighborRejected: false,
            siblingRegressed: false,
            reason: `cell 11 tree ${cell11.treeOid} did not reconstruct target child ${input.nomination.childOid} and lacked a verified restricted equivalenceProof`,
        };
    }

    const cellRecords: FourCellOutcomeRecord[] = [];
    const seenResetTokens = new Set<string>();
    const seenObsIds = new Set<string>();
    let requiresWitnessRebind = false;
    let neighborRejected = false;
    let siblingRegressed = false;

    for (const cellId of order) {
        const mat = materialized.get(cellId)!;
        const r1 = await input.runCellCheck(cellId, mat.treeOid, 1);
        const r2 = await input.runCellCheck(cellId, mat.treeOid, 2);

        const infraErr = (typeof r1.infrastructureError === 'string' && r1.infrastructureError.trim() !== '' ? r1.infrastructureError.trim() : null)
            ?? (typeof r2.infrastructureError === 'string' && r2.infrastructureError.trim() !== '' ? r2.infrastructureError.trim() : null);

        if (infraErr !== null) {
            return {
                nominationKey: input.nomination.nominationKey,
                attribution: 'unresolved',
                bitPattern: null,
                cells: cellRecords,
                requiresWitnessRebind,
                neighborRejected,
                siblingRegressed,
                reason: `cell ${cellId} replay check infrastructure error: ${infraErr}`,
            };
        }

        // Require distinct, non-blank resetToken & observationId proving two independent clean resets!
        const resetValid = typeof r1.resetToken === 'string' && r1.resetToken.trim() !== ''
            && typeof r2.resetToken === 'string' && r2.resetToken.trim() !== ''
            && r1.resetToken !== r2.resetToken
            && !seenResetTokens.has(r1.resetToken)
            && !seenResetTokens.has(r2.resetToken)
            && typeof r1.observationId === 'string' && r1.observationId.trim() !== ''
            && typeof r2.observationId === 'string' && r2.observationId.trim() !== ''
            && r1.observationId !== r2.observationId
            && !seenObsIds.has(r1.observationId)
            && !seenObsIds.has(r2.observationId);

        if (!resetValid) {
            return {
                nominationKey: input.nomination.nominationKey,
                attribution: 'unresolved',
                bitPattern: null,
                cells: cellRecords,
                requiresWitnessRebind,
                neighborRejected,
                siblingRegressed,
                reason: `cell ${cellId} lacked two distinct independent reset/observation tokens`,
            };
        }
        seenResetTokens.add(r1.resetToken);
        seenResetTokens.add(r2.resetToken);
        seenObsIds.add(r1.observationId);
        seenObsIds.add(r2.observationId);

        // PL-3 R-4: Require a non-blank witnessSourceDigest matching BOTH repeats; missing/blank witnessSourceDigest
        // NEVER skips source binding and forces requiresWitnessRebind=true (returning unresolved with observed bits)!
        if (input.nomination.witnessSourceDigest === undefined || input.nomination.witnessSourceDigest.trim() === '') {
            requiresWitnessRebind = true;
        } else if (r1.sourceDigest !== input.nomination.witnessSourceDigest || r2.sourceDigest !== input.nomination.witnessSourceDigest) {
            requiresWitnessRebind = true;
        }

        const stable = r1.defectPresent === r2.defectPresent
            && r1.neighborPassed === r2.neighborPassed
            && r1.preservedSiblingsPassed === r2.preservedSiblingsPassed;

        cellRecords.push({
            cellId,
            treeOid: mat.treeOid,
            defectPresent: r1.defectPresent,
            neighborPassed: r1.neighborPassed && r2.neighborPassed,
            preservedSiblingsPassed: r1.preservedSiblingsPassed && r2.preservedSiblingsPassed,
            stableAcrossTwoResets: stable,
            repeatResetTokens: [r1.resetToken, r2.resetToken],
            repeatObservationIds: [r1.observationId, r2.observationId],
        });

        if (!stable) {
            return {
                nominationKey: input.nomination.nominationKey,
                attribution: 'unresolved',
                bitPattern: null,
                cells: cellRecords,
                requiresWitnessRebind,
                neighborRejected,
                siblingRegressed,
                reason: `cell ${cellId} was unstable across two independent resets (repeat1=${String(r1.defectPresent)}, repeat2=${String(r2.defectPresent)})`,
            };
        }

        if (!r1.neighborPassed) neighborRejected = true;
        if (!r1.preservedSiblingsPassed) siblingRegressed = true;
    }

    const bitPattern = cellRecords.map((c) => (c.defectPresent ? '1' : '0')).join('');

    // Preserve observed bitPattern, and return `unresolved` whenever controls failed or witness needs rebinding!
    if (neighborRejected || siblingRegressed || requiresWitnessRebind) {
        const blocks = [
            neighborRejected ? 'neighbor control failed' : null,
            siblingRegressed ? 'preserved sibling case regressed' : null,
            requiresWitnessRebind ? 'witness source binding missing or changed (rebind required)' : null,
        ].filter(Boolean).join('; ');

        return {
            nominationKey: input.nomination.nominationKey,
            attribution: 'unresolved',
            bitPattern,
            cells: cellRecords,
            requiresWitnessRebind,
            neighborRejected,
            siblingRegressed,
            reason: `observed ${bitPattern} held unresolved: ${blocks}`,
        };
    }

    const attribution = interpretFourCellBits(bitPattern);

    return {
        nominationKey: input.nomination.nominationKey,
        attribution,
        bitPattern,
        cells: cellRecords,
        requiresWitnessRebind,
        neighborRejected,
        siblingRegressed,
        reason: attribution === 'conditional_unresolved'
            ? `observed conditional pattern ${bitPattern} retained without definitive attribution`
            : `four-cell replay yielded ${bitPattern} -> ${attribution}`,
    };
}

export interface ProjectLocalRuleSpec {
    readonly ruleId: string;
    readonly kind: 'phpstan' | 'pest_arch';
    readonly ruleDigest: string;
    readonly equivalentGuidanceId: string | null;
}

export type RuleTrialStatus =
    | 'unqualified'
    | 'shadowing'
    | 'ready_for_approval'
    | 'adopted'
    | 'withdrawn'
    | 'rejected';

/**
 * Project-local rule trial controller (PL-3 R-4):
 * - Deep-freezes the immutable `spec` at construction so caller mutation can NEVER alter `ruleDigest`.
 * - Qualifies baseline once from `unqualified`; withdrawal and rejection are strictly terminal.
 * - Counts ONLY distinct eligible `changeId`s toward the >= 10 shadow threshold; withdraws
 *   immediately on the first verified good-case rejection.
 * - Requires zero good-case rejections, matching immutable `ruleDigest`, and explicit owner approval
 *   for adoption; trials equivalent guidance removal separately with valid non-negative evidence!
 */
export class ProjectRuleTrial {
    readonly spec: Readonly<ProjectLocalRuleSpec>;
    status: RuleTrialStatus = 'unqualified';
    shadowedChanges = 0;
    goodCaseRejections = 0;
    approvedByOwner: string | null = null;
    guidanceRemovalTrialStatus: 'not_started' | 'passed' | 'rejected' = 'not_started';
    withdrawalReason: string | null = null;
    private readonly seenChangeIds = new Set<string>();

    constructor(spec: ProjectLocalRuleSpec) {
        if (spec.ruleId.trim() === '' || spec.ruleDigest.trim() === '') {
            throw new Error('ProjectRuleTrial requires non-blank ruleId and immutable ruleDigest');
        }
        this.spec = Object.freeze({
            ruleId: spec.ruleId,
            kind: spec.kind,
            ruleDigest: spec.ruleDigest,
            equivalentGuidanceId: spec.equivalentGuidanceId,
        });
    }

    /** Qualifies the immutable rule on defective version, corrected version, and a valid near miss (ONLY from `unqualified`). */
    qualifyBaseline(input: {
        flaggedDefectiveVersion: boolean;
        passedCorrectedVersion: boolean;
        passedValidNearMiss: boolean;
    }): { ok: boolean; reason: string } {
        if (this.status !== 'unqualified') {
            return { ok: false, reason: `cannot qualify baseline from status="${this.status}" (withdrawn/rejected/active trials cannot be requalified)` };
        }
        if (!input.flaggedDefectiveVersion || !input.passedCorrectedVersion || !input.passedValidNearMiss) {
            this.status = 'rejected';
            const detail = [
                !input.flaggedDefectiveVersion ? 'did not catch defective version' : null,
                !input.passedCorrectedVersion ? 'rejected corrected version' : null,
                !input.passedValidNearMiss ? 'rejected valid near miss' : null,
            ].filter(Boolean).join('; ');

            this.withdrawalReason = detail;

            return { ok: false, reason: `rule baseline qualification failed: ${detail}` };
        }

        this.status = 'shadowing';

        return { ok: true, reason: 'rule passed defective, corrected, and valid near-miss baseline checks; shadowing started' };
    }

    /** Records one distinct shadowed eligible change; withdraws terminally on the FIRST verified good-case rejection! */
    recordShadowChange(input: {
        changeId: string;
        isVerifiedGoodCase: boolean;
        ruleTriggered: boolean;
    }): { status: RuleTrialStatus; reason: string } {
        if (this.status !== 'shadowing' && this.status !== 'ready_for_approval') {
            return { status: this.status, reason: `cannot record shadow change while status=${this.status}` };
        }

        const cid = input.changeId.trim();

        if (cid === '') {
            return { status: this.status, reason: 'shadow change requires non-blank changeId' };
        }

        if (input.isVerifiedGoodCase && input.ruleTriggered) {
            this.goodCaseRejections += 1;
            this.status = 'withdrawn';
            this.withdrawalReason = `withdrawn on first verified good-case rejection (${cid})`;

            return { status: 'withdrawn', reason: this.withdrawalReason };
        }

        if (this.seenChangeIds.has(cid)) {
            return { status: this.status, reason: `duplicate changeId "${cid}" already counted` };
        }
        this.seenChangeIds.add(cid);
        this.shadowedChanges += 1;

        if (this.shadowedChanges >= MIN_RULE_SHADOW_CHANGES) {
            this.status = 'ready_for_approval';

            return { status: 'ready_for_approval', reason: `shadowed ${this.shadowedChanges} distinct eligible changes with 0 good-case rejections; ready for owner approval` };
        }

        return { status: 'shadowing', reason: `shadowed ${this.shadowedChanges}/${MIN_RULE_SHADOW_CHANGES} distinct eligible changes` };
    }

    /** Adopts the rule ONLY after >= 10 distinct clean shadow changes, 0 rejections, matching digest, and explicit owner approval. */
    approveAdoption(ownerId: string, ownerApproved: boolean, expectedRuleDigest?: string): { ok: boolean; reason: string } {
        if (this.status !== 'ready_for_approval' || this.goodCaseRejections > 0 || this.shadowedChanges < MIN_RULE_SHADOW_CHANGES) {
            return { ok: false, reason: `rule cannot be adopted in status=${this.status} (shadowed=${this.shadowedChanges}/${MIN_RULE_SHADOW_CHANGES}, goodCaseRejections=${this.goodCaseRejections})` };
        }
        if (expectedRuleDigest !== undefined && expectedRuleDigest !== this.spec.ruleDigest) {
            return { ok: false, reason: `rule digest mismatch: expected ${expectedRuleDigest}, trial holds ${this.spec.ruleDigest}` };
        }
        if (!ownerApproved || ownerId.trim() === '') {
            return { ok: false, reason: 'explicit owner approval with non-blank ownerId is required for adoption' };
        }

        this.approvedByOwner = ownerId.trim();
        this.status = 'adopted';

        return { ok: true, reason: `rule ${this.spec.ruleId} adopted by owner ${this.approvedByOwner}` };
    }

    /** Trials removal of equivalent guidance SEPARATELY after rule adoption with valid non-negative evidence! */
    trialEquivalentGuidanceRemoval(input: {
        separateTrialRun: boolean;
        regressionsObserved: number;
        ownerApprovedRemoval: boolean;
        independentEvidenceRef: string;
    }): { ok: boolean; reason: string } {
        if (this.status !== 'adopted') {
            return { ok: false, reason: 'equivalent guidance removal must be trialed separately AFTER rule adoption' };
        }
        if (!input.separateTrialRun) {
            return { ok: false, reason: 'equivalent guidance removal cannot be bundled with rule adoption' };
        }
        if (typeof input.independentEvidenceRef !== 'string' || input.independentEvidenceRef.trim() === '') {
            this.guidanceRemovalTrialStatus = 'rejected';

            return { ok: false, reason: 'guidance removal requires non-blank independentEvidenceRef' };
        }
        if (!Number.isInteger(input.regressionsObserved) || input.regressionsObserved < 0) {
            this.guidanceRemovalTrialStatus = 'rejected';

            return { ok: false, reason: `regressionsObserved must be a non-negative integer (got ${String(input.regressionsObserved)})` };
        }
        if (input.regressionsObserved > 0 || !input.ownerApprovedRemoval) {
            this.guidanceRemovalTrialStatus = 'rejected';

            return { ok: false, reason: `guidance removal rejected (regressions=${input.regressionsObserved}, approved=${String(input.ownerApprovedRemoval)})` };
        }

        this.guidanceRemovalTrialStatus = 'passed';

        return { ok: true, reason: `separate removal trial for guidance "${this.spec.equivalentGuidanceId ?? 'none'}" succeeded (${input.independentEvidenceRef})` };
    }
}
