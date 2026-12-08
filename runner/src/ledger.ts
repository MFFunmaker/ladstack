import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRepositoryConfig } from './config.ts';
import { readDigestMatchedPunchList } from './extend.ts';
import { settledFindings } from './findings.ts';
import { legacyNotesFile, notesFile, readNotes } from './notes.ts';
import { locationRefs } from './origins.ts';
import { detectGitCommonDir, lockedAppendJsonl, readJsonlSafe } from './ownership.ts';
import { defaultRiskBar, effectiveFindingRoute } from './risk.ts';
import type { Likelihood, RiskBar, Severity } from './risk.ts';
import type { Note, NoteClosing, NoteType } from './notes.ts';
import { closingReviewId } from './punch-list.ts';
import { findProfile, resolveSettings, settingsProblems, unrunnableReason } from './profiles.ts';
import type { AgentSettings, SettingsLayer } from './profiles.ts';
import type { PunchList } from './punch-list.ts';
import { discoverStateDirectories, readRepositoryActivePointer, readRepositoryKnownRoots, repositoryStateDirectory, runTimestamp } from './state.ts';
import type { RunState } from './state.ts';

/**
 * The notes ledger of one repository: every note that agents wrote in its runs, and what happened to each one since.
 * The notes themselves stay in each run's notes files; the ledger file holds only the decisions about them, so a
 * run never writes it twice and an older run's notes join the ledger when it is read.
 */

/**
 * Where a ledger note came from: a note an agent wrote with lad note, a follow-up in the result of a task that kept no
 * notes, or a finding of a review that the risk bar sends to a person or records as a known limit.
 */
export type LedgerSource = 'note' | 'follow-up' | 'finding';

/**
 * How a ledger note stands:
 * - offered: it may still need work, so it is offered for a punch list. A note closed as moved, a note left open, and a follow-up start here.
 * - closed: its task closed it as fixed, finding, or retracted.
 * - dismissed: the operator dismissed it, with a reason.
 * - planned: it went into a punch list made from notes.
 * - resolved: a later review found that it no longer holds, with the evidence.
 * - judge: a finding, or a note, that holds only in a case the risk bar sends to a person; the person decides whether to fix it.
 * - limit: a finding below the risk bar, recorded as a known limit; a person may still choose to fix it.
 */
export type LedgerStatus = 'offered' | 'closed' | 'dismissed' | 'planned' | 'resolved' | 'judge' | 'limit';

export type LedgerDecision = { at: string; keys: string[] } & (
    /** The operator dismissed the note, or a notes review found that it needs no action; then run and task name the review. */
    | { kind: 'dismissed'; reason: string; run?: string; task?: string }
    | { kind: 'restored' }
    | { kind: 'planned'; plan: string; file: string }
    /** The note went into a notes review. Its status stays as it was until the review gives its verdict. */
    | { kind: 'reviewing'; plan: string; file: string }
    /** A review found that the note no longer holds. */
    | { kind: 'resolved'; run: string; task: string; evidence: string }
    /** A review found that the note still holds. */
    | { kind: 'confirmed'; run: string; task: string; evidence: string }
    /** A notes review found that the note holds only in a case that the risk bar sends to a person. */
    | { kind: 'judging'; run: string; task: string; evidence: string }
    /** A person chose to fix a finding or a note that waited for a judgment or was a known limit; it is offered for a punch list. */
    | { kind: 'promoted' }
);

export interface LedgerNote {
    /** Eight hex digits from the key, used in commands and on the page. */
    handle: string;
    /** run/punch list/task/note id (or run/occurrence/punch list/task/note id for repeated occurrences): unique in the repository. */
    key: string;
    runId: string;
    /** Zero-based occurrence of the punch list in the run queue (absent when a legacy flat file was ambiguous across repeated occurrences). */
    occurrence?: number;
    /** 1-based task attempt that originated this finding (AU-38). */
    attempt?: number;
    /** True when two or more ledger notes share the same 8-character short display handle. */
    ambiguousHandle?: boolean;
    /** True when this note came from a legacy flat file shared by multiple occurrences and could not be uniquely attributed (AU-37). */
    ambiguousLegacy?: boolean;
    punchList: string;
    task: string;
    id: string;
    source: LedgerSource;
    agent: string;
    type: NoteType | 'follow-up' | 'finding';
    text: string;
    file: string | null;
    line: number | null;
    at: string;
    /** How the task closed it, or null when it stayed open or is a follow-up. */
    closing: { how: NoteClosing; reason: string } | null;
    status: LedgerStatus;
    /** The decisions about this note, oldest first. */
    history: LedgerDecision[];
    /** For a finding: how a person reads it, and where it is. */
    finding?: { severity: Severity; likelihood: Likelihood | null; affects: string | null; trigger: string | null; conditions: string | null; location: string; policyProvenance?: 'pinned' | 'unknown' };
}

type LedgerEntry = Omit<LedgerNote, 'status' | 'history' | 'handle' | 'ambiguousHandle'> & { start?: LedgerStatus };

/**
 * Occurrence- and attempt-scoped canonical key guaranteeing distinct canonical keys across nonzero
 * occurrences and ALL attempts (`#a1`, `#a2`, ...) of finding subjects so historic unqualified flat
 * decisions can NEVER silently bind to attempt 1 when multiple attempts exist (AU-38).
 */
export function ledgerNoteKey(
    runId: string,
    punchList: string,
    task: string,
    id: string,
    occurrence = 0,
    attempt?: number,
): string {
    const base = occurrence > 0 ? `${runId}/${occurrence}/${punchList}/${task}/${id}` : `${runId}/${punchList}/${task}/${id}`;

    return attempt !== undefined && attempt >= 1 ? `${base}#a${attempt}` : base;
}

/**
 * The findings of a run that a person still has to see: those the risk bar sends to a person, and those it records as
 * known limits, when nobody fixed them. For a pinned run (`bar !== null`), a finding the pinned bar sent to a fix is
 * omitted because remediation answers for it. For an unpinned legacy archive (`bar === null`, `policyProvenance: 'unknown'`),
 * NEVER filter open findings through today's live `ladstack.json` risk bar (AU-27): preserve every open finding visibly
 * using the immutable default limit distinction so editing today's risk bar can never hide an archived finding.
 */
function findingsOfRun(
    runDirectory: string,
    state: RunState,
    run: RunState['punchLists'][number],
    occurrence: number,
    bar: RiskBar | null,
    policyProvenance: 'pinned' | 'unknown',
): { entries: LedgerEntry[]; allSettledAttempts: { task: string; id: string; attempt: number }[] } {
    const punchList = readDigestMatchedPunchList(run, runDirectory);

    if (punchList === null) return { entries: [], allSettledAttempts: [] };

    const settled = settledFindings(punchList, run);
    const allSettledAttempts = settled.flatMap((finding) => (
        finding.id === undefined ? [] : [{ task: finding.task, id: finding.id, attempt: finding.attempt ?? 1 }]
    ));
    const entries = settled.flatMap((finding): LedgerEntry[] => {
        if (finding.status !== 'open' || finding.id === undefined) return [];

        let start: LedgerStatus;

        if (bar !== null) {
            const route = effectiveFindingRoute(finding, bar);

            if (route === 'fix') return [];
            start = route === 'person' ? 'judge' : 'limit';
        } else {
            const immutableDefaultRoute = effectiveFindingRoute(finding, defaultRiskBar);

            start = immutableDefaultRoute === 'record' ? 'limit' : 'judge';
        }

        const ref = locationRefs(finding.location)[0];

        return [{
            runId: state.runId, occurrence, ...(finding.attempt === undefined ? {} : { attempt: finding.attempt }), punchList: run.id, task: finding.task,
            key: ledgerNoteKey(state.runId, run.id, finding.task, finding.id, occurrence, finding.attempt), id: finding.id,
            source: 'finding', agent: 'main', type: 'finding', text: finding.title, file: ref?.path ?? null, line: ref?.line ?? null, at: state.createdAt, closing: null,
            start,
            finding: {
                severity: finding.severity, likelihood: finding.likelihood ?? null, affects: finding.affects ?? null, trigger: finding.trigger ?? null,
                conditions: finding.conditions ?? null, location: finding.location, policyProvenance,
            },
        }];
    });

    return { entries, allSettledAttempts };
}

/** Repository-scoped, XDG-independent ledger decision stream anchored in `<git-common-dir>/lad/ledger.jsonl` (AU-63). */
function repositoryLedgerFile(repository: string): string | null {
    const info = detectGitCommonDir(repository);

    return info.isGit ? join(info.commonDir, 'lad', 'ledger.jsonl') : null;
}

export function ledgerFile(repository: string): string {
    return repositoryLedgerFile(repository) ?? join(repositoryStateDirectory(repository), 'ledger.jsonl');
}

export function noteHandle(key: string): string {
    return createHash('sha256').update(key).digest('hex').slice(0, 8);
}

interface ParsedDecisionInstant {
    valid: boolean;
    ms: number;
    subMsNanos: number;
}

/**
 * Parses an ISO-8601 timestamp into an exact UTC instant (epoch ms + sub-ms nanoseconds) so
 * equivalent UTC representations (`12:00:00Z`, `12:00:00.000Z`, `14:00:00+02:00`) tie strictly
 * on stream/append order rather than lexical string order (AU-63).
 */
function parseDecisionInstant(at: string): ParsedDecisionInstant {
    const ms = Date.parse(at);

    if (Number.isNaN(ms)) {
        return { valid: false, ms: Number.MIN_SAFE_INTEGER, subMsNanos: 0 };
    }

    const fracMatch = /:\d\d\.(\d+)/.exec(at);
    const subMsDigits = fracMatch === null ? '' : fracMatch[1]!.slice(3, 9).padEnd(6, '0');

    return { valid: true, ms, subMsNanos: subMsDigits === '' ? 0 : Number(subMsDigits) };
}

function readDecisionsWithSource(repository: string): { decision: LedgerDecision; sourceBaseDir: string | null }[] {
    const indexed: { decision: LedgerDecision; sourceBaseDir: string | null; instant: ParsedDecisionInstant; order: number; fileIndex: number }[] = [];
    const seenFiles = new Set<string>();
    const repoFile = repositoryLedgerFile(repository);
    const repoFileResolved = repoFile === null ? null : resolve(repoFile);
    // AU-63: Read historical legacy per-XDG streams (sorted deterministically so order is invariant
    // across XDG_STATE_HOME switches) BEFORE the newer repository-scoped `<git-common-dir>/lad/ledger.jsonl`
    // stream so equal-instant cross-version events always order legacy-before-repo (`[dismissed, restored]`).
    const legacyFiles = [...new Set(discoverStateDirectories(repository).map((baseDirectory) => resolve(join(baseDirectory, 'ledger.jsonl'))))]
        .filter((file) => file !== repoFileResolved)
        .sort();
    const candidateFiles: { file: string; isRepoWide: boolean }[] = [
        ...legacyFiles.map((file) => ({ file, isRepoWide: false })),
        ...(repoFileResolved === null ? [] : [{ file: repoFileResolved, isRepoWide: true }]),
    ];

    let order = 0;
    let contributingFiles = 0;

    for (const { file, isRepoWide } of candidateFiles) {
        if (!existsSync(file)) continue;

        const physicalFile = (() => { try { return realpathSync(file); } catch { return resolve(file); } })();

        if (seenFiles.has(physicalFile)) continue;
        seenFiles.add(physicalFile);

        const items = readJsonlSafe<LedgerDecision>(file).items;

        if (items.length === 0) continue;

        const fileIndex = contributingFiles;
        const sourceBaseDir = isRepoWide ? null : dirname(physicalFile);

        contributingFiles += 1;

        // AU-63: Preserve EVERY appended record in append order — never deduplicate identical
        // equal-time events such as `[dismiss, restore, dismiss]` at the same timestamp!
        for (const item of items) {
            indexed.push({ decision: item, sourceBaseDir, instant: parseDecisionInstant(item.at), order, fileIndex });
            order += 1;
        }
    }

    // AU-63: Preserve strict append order within a single repository-scoped ledger stream; when merging
    // multiple legacy per-XDG streams, sort deterministically by exact UTC instant (skipping lexical
    // string tie-breaks when two valid timestamps name the same UTC instant so legacy precedes repo!).
    if (contributingFiles > 1) {
        indexed.sort((a, b) => {
            if (a.fileIndex === b.fileIndex) return a.order - b.order;

            if (a.instant.valid && b.instant.valid) {
                if (a.instant.ms !== b.instant.ms) return a.instant.ms - b.instant.ms;
                if (a.instant.subMsNanos !== b.instant.subMsNanos) return a.instant.subMsNanos - b.instant.subMsNanos;

                return a.order - b.order;
            }

            if (a.instant.valid !== b.instant.valid) return a.instant.valid ? 1 : -1;
            if (a.decision.at !== b.decision.at) return a.decision.at.localeCompare(b.decision.at);

            return a.order - b.order;
        });
    }

    return indexed.map(({ decision, sourceBaseDir }) => ({ decision, sourceBaseDir }));
}

export function recordDecision(repository: string, decision: LedgerDecision): void {
    const file = ledgerFile(repository);

    mkdirSync(dirname(file), { recursive: true });
    lockedAppendJsonl(file, decision);
}

/**
 * The state of each physical run archive of the repository across ALL discovered state directories
 * (canonical common-dir root, XDG-independent active-pointer roots, and legacy per-worktree
 * directories), deduplicated by canonical physical directory (preserving distinct archives that
 * share a legacy timestamp runId!) and sorted oldest first (AU-37).
 */
export function runStates(repository: string): { state: RunState; directory: string }[] {
    const byPhysicalDir = new Map<string, { state: RunState; directory: string }>();

    for (const directory of discoverStateDirectories(repository)) {
        if (!existsSync(directory)) continue;

        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;

            const runDirectory = join(directory, entry.name);
            const statePath = join(runDirectory, 'state.json');

            if (!existsSync(statePath)) continue;

            const physicalDir = (() => { try { return realpathSync(runDirectory); } catch { return resolve(runDirectory); } })();

            if (byPhysicalDir.has(physicalDir)) continue;

            try {
                byPhysicalDir.set(physicalDir, {
                    state: JSON.parse(readFileSync(statePath, 'utf8')) as RunState,
                    directory: runDirectory,
                });
            } catch {
                // Skip unreadable state files while continuing to surface healthy archived runs.
            }
        }
    }

    return [...byPhysicalDir.entries()]
        .sort(([dirA, valA], [dirB, valB]) => {
            const byRun = valA.state.runId.localeCompare(valB.state.runId);

            return byRun !== 0 ? byRun : dirA.localeCompare(dirB);
        })
        .map(([, value]) => value);
}

interface ResolvedTaskNotesSource {
    /** Canonical physical file path when backed by an on-disk notes file, or null for inline follow-ups. */
    file: string | null;
    /** True when the file is a legacy (non-occ-<n>) path that must be checked for multi-occurrence collisions. */
    legacy: boolean;
}

/**
 * Resolves the physical notes file a task would read without reading or attributing it yet (AU-37).
 * Prefers the unambiguous occurrence-scoped `occ-<n>/` layout, then intermediate prefixed legacy
 * files, then legacy flat files.
 */
function resolveTaskNotesSource(runDirectory: string, punchList: string, occurrence: number, taskId: string): ResolvedTaskNotesSource {
    const occFile = notesFile(runDirectory, punchList, taskId, occurrence);

    if (existsSync(occFile)) {
        return { file: resolve(occFile), legacy: false };
    }

    const legacy = legacyNotesFile(runDirectory, punchList, taskId, occurrence);

    if (legacy.prefixed !== null && existsSync(legacy.prefixed)) {
        return { file: resolve(legacy.prefixed), legacy: true };
    }

    if (existsSync(legacy.flat)) {
        return { file: resolve(legacy.flat), legacy: true };
    }

    return { file: null, legacy: false };
}

function notesFromResolvedFile(
    state: RunState,
    punchList: string,
    occurrence: number,
    task: { id: string; result: { notes?: string[] } | null; endCommit: string | null },
    file: string | null,
    skipInlineFallback: boolean,
): Omit<LedgerNote, 'status' | 'history' | 'handle' | 'ambiguousHandle'>[] {
    const notes: Note[] = file !== null ? readNotes(file) : [];
    const base = { runId: state.runId, occurrence, punchList, task: task.id };

    if (notes.length > 0) {
        return notes.map((note) => ({
            ...base, key: ledgerNoteKey(state.runId, punchList, task.id, note.id, occurrence), id: note.id, source: 'note' as const, agent: note.agent, type: note.type,
            text: note.text, file: note.file, line: note.line, at: note.at,
            closing: note.status === 'open' ? null : { how: note.status, reason: note.reason ?? '' },
        }));
    }

    if (skipInlineFallback) return [];

    return (task.result?.notes ?? []).map((text, index) => ({
        ...base, key: ledgerNoteKey(state.runId, punchList, task.id, `R-${index + 1}`, occurrence), id: `R-${index + 1}`, source: 'follow-up' as const, agent: 'main', type: 'follow-up' as const,
        text, file: null, line: null, at: state.createdAt, closing: null,
    }));
}

interface LegacyArchiveClaims {
    bareKeys: Record<string, string[]>;
    canonicalRuns: Record<string, string[]>;
    ambiguousBareKeys?: string[];
}

function canonicalDirPath(dir: string): string {
    try {
        return realpathSync(dir);
    } catch {
        return resolve(dir);
    }
}

/**
 * Returns every state base directory that either currently exists on disk for this repository
 * or was historically registered in `<git-common-dir>` active-run/known-roots metadata (even if
 * currently unmounted/offline). Used to fail closed on cold upgrades when an unrecorded bare key
 * in the shared repository ledger cannot be uniquely attributed to the sole online archive (AU-37).
 */
function existingOrRegisteredStateRoots(repository: string): Set<string> {
    const roots = new Set<string>();
    const add = (dir: string): void => {
        if (dir !== '') roots.add(canonicalDirPath(dir));
    };

    for (const dir of discoverStateDirectories(repository)) {
        if (existsSync(dir)) add(dir);
    }

    const pointer = readRepositoryActivePointer(repository);

    if (pointer !== null) {
        add(pointer.baseDirectory);
        for (const known of pointer.knownBaseDirectories) add(known);
        for (const entry of pointer.unfinishedRuns ?? []) add(entry.baseDirectory);
    }

    // Include ALL three registered known-root tiers (`lad/known-roots.json`, `info/lad-known-roots.json`,
    // AND `git config --local --get-all lad.knownStateRoot`) even when the registered volume is offline (AU-37).
    for (const knownRoot of readRepositoryKnownRoots(repository)) {
        add(knownRoot);
    }

    return roots;
}

/**
 * Durable repository-scoped registry of observed physical archive hashes (`dirHash8`) per bare legacy key,
 * per canonical-directory runId, and permanently ambiguous bare keys (AU-37). Ensures that taking an
 * original archive offline — either before or after the first candidate read — NEVER drops ambiguity
 * or transfers bare-key history onto a colliding sibling archive!
 */
function legacyArchiveClaimsPaths(repository: string): string[] {
    const info = detectGitCommonDir(repository);

    if (info.isGit) {
        return [
            join(info.commonDir, 'lad', 'legacy-archive-claims.json'),
            join(info.commonDir, 'info', 'lad-legacy-archive-claims.json'),
        ];
    }

    return [join(repositoryStateDirectory(repository), 'legacy-archive-claims.json')];
}

function readLegacyArchiveClaims(repository: string): {
    bareKeys: Map<string, Set<string>>;
    canonicalRuns: Map<string, Set<string>>;
    ambiguousBareKeys: Set<string>;
} {
    const bareKeys = new Map<string, Set<string>>();
    const canonicalRuns = new Map<string, Set<string>>();
    const ambiguousBareKeys = new Set<string>();

    for (const file of legacyArchiveClaimsPaths(repository)) {
        if (!existsSync(file)) continue;

        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<LegacyArchiveClaims>;

            if (parsed.bareKeys !== undefined && typeof parsed.bareKeys === 'object' && parsed.bareKeys !== null) {
                for (const [key, hashes] of Object.entries(parsed.bareKeys)) {
                    if (!Array.isArray(hashes)) continue;

                    const set = bareKeys.get(key) ?? new Set<string>();

                    for (const h of hashes) {
                        if (typeof h === 'string' && h.length > 0) set.add(h);
                    }

                    if (set.size > 0) bareKeys.set(key, set);
                }
            }

            if (parsed.canonicalRuns !== undefined && typeof parsed.canonicalRuns === 'object' && parsed.canonicalRuns !== null) {
                for (const [runId, hashes] of Object.entries(parsed.canonicalRuns)) {
                    if (!Array.isArray(hashes)) continue;

                    const set = canonicalRuns.get(runId) ?? new Set<string>();

                    for (const h of hashes) {
                        if (typeof h === 'string' && h.length > 0) set.add(h);
                    }

                    if (set.size > 0) canonicalRuns.set(runId, set);
                }
            }

            if (Array.isArray(parsed.ambiguousBareKeys)) {
                for (const key of parsed.ambiguousBareKeys) {
                    if (typeof key === 'string' && key.length > 0) ambiguousBareKeys.add(key);
                }
            }
        } catch {
            // Ignore corrupted/unreadable claim registries; fail safe via mounted archives.
        }
    }

    return { bareKeys, canonicalRuns, ambiguousBareKeys };
}

function persistLegacyArchiveClaims(
    repository: string,
    bareKeys: Map<string, Set<string>>,
    canonicalRuns: Map<string, Set<string>>,
    ambiguousBareKeys: Set<string>,
): void {
    const payload: LegacyArchiveClaims = {
        bareKeys: Object.fromEntries(
            [...bareKeys.entries()]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([key, hashes]) => [key, [...hashes].sort()]),
        ),
        canonicalRuns: Object.fromEntries(
            [...canonicalRuns.entries()]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([runId, hashes]) => [runId, [...hashes].sort()]),
        ),
        ambiguousBareKeys: [...ambiguousBareKeys].sort(),
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;

    for (const file of legacyArchiveClaimsPaths(repository)) {
        const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;

        try {
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(tmp, serialized);
            renameSync(tmp, file);

            return;
        } catch {
            try {
                if (existsSync(tmp)) renameSync(tmp, file);
            } catch {
                // Best effort; try next fallback path.
            }
        }
    }
}

/** Every note of the repository's runs, oldest run first, each with its status after the decisions. */
export function readLedger(repository: string): LedgerNote[] {
    const decisionsWithSource = readDecisionsWithSource(repository);
    const notes: LedgerNote[] = [];
    const archives = runStates(repository);
    const canonicalRepoBaseDir = canonicalDirPath(repositoryStateDirectory(repository));
    const canonicalRepoDirName = basename(repositoryStateDirectory(repository));
    const persistedClaims = readLegacyArchiveClaims(repository);
    const priorPersistedBareKeys = new Set<string>(persistedClaims.bareKeys.keys());
    const knownStateRoots = existingOrRegisteredStateRoots(repository);
    const sharedBareDecisionKeys = new Set<string>();

    for (const { decision, sourceBaseDir } of decisionsWithSource) {
        if (sourceBaseDir !== null && sourceBaseDir !== canonicalRepoBaseDir) continue;

        for (const k of decision.keys) {
            if (!k.includes('@')) sharedBareDecisionKeys.add(k);
        }
    }

    let claimsDirty = false;
    const recordClaim = (map: Map<string, Set<string>>, key: string, hash: string): void => {
        let set = map.get(key);

        if (set === undefined) {
            set = new Set<string>();
            map.set(key, set);
        }

        if (!set.has(hash)) {
            set.add(hash);
            claimsDirty = true;
        }
    };
    const runIdArchiveCounts = new Map<string, number>();
    const archiveMeta = archives.map(({ state, directory }) => {
        const physicalDir = canonicalDirPath(directory);
        const archiveBaseDir = canonicalDirPath(dirname(physicalDir));
        const dirHash8 = createHash('sha256').update(physicalDir).digest('hex').slice(0, 8);
        const isCanonicalRepoArchive = basename(dirname(physicalDir)) === canonicalRepoDirName;

        runIdArchiveCounts.set(state.runId, (runIdArchiveCounts.get(state.runId) ?? 0) + 1);

        if (isCanonicalRepoArchive) {
            recordClaim(persistedClaims.canonicalRuns, state.runId, dirHash8);
        }

        return { state, directory, physicalDir, archiveBaseDir, dirHash8, isCanonicalRepoArchive };
    });

    interface CollectedArchive {
        state: RunState;
        archiveBaseDir: string;
        dirHash8: string;
        qualifyRunKey: boolean;
        collidingRunArchive: boolean;
        qualifyKey: (key: string) => string;
        physicalQualifyKey: (key: string) => string;
        pendingEntries: { entry: LedgerEntry; legacyAliasKeys: string[]; qualifiedPreAttemptAlias: string | null }[];
        aliasClaimants: Map<string, number>;
        firstAttemptAliasClaimants: Map<string, number>;
        firstAttemptOwnKeyClaimants: Map<string, number>;
    }

    const collectedArchives: CollectedArchive[] = [];
    // AU-37: Count bare/legacy key claimants across ALL discovered archives AND durable historical archive
    // claims so a linked-worktree archive keeps its permanent `@<dirHash8>` key while NEVER inheriting an
    // offline original archive's bare-key dismissal!
    const globalAliasClaimants = new Map<string, number>();

    for (const { state, directory, archiveBaseDir, dirHash8, isCanonicalRepoArchive } of archiveMeta) {
        const collidingRunArchive = (runIdArchiveCounts.get(state.runId) ?? 0) > 1;
        const canonicalRunClaimants = persistedClaims.canonicalRuns.get(state.runId)?.size ?? 0;
        // AU-37: Legacy per-worktree archives (outside the canonical repository-keyed directory) and any
        // colliding canonical archives receive a permanent, availability-independent `@<dirHash8>` key!
        const qualifyRunKey = !isCanonicalRepoArchive || canonicalRunClaimants > 1;
        const hasOtherStateRoot = [...knownStateRoots].some((rootDir) => rootDir !== archiveBaseDir);
        const physicalQualifyKey = (key: string): string => (
            key.startsWith(`${state.runId}/`)
                ? `${state.runId}@${dirHash8}${key.slice(state.runId.length)}`
                : key
        );
        const qualifyKey = (key: string): string => (qualifyRunKey ? physicalQualifyKey(key) : key);
        const bar = state.riskBar ?? null;
        const policyProvenance: 'pinned' | 'unknown' = state.riskBar !== undefined ? 'pinned' : 'unknown';
        // Count how many occurrences in this run share each (punchList, task) pair AND resolve EVERY physical
        // legacy notes file identity across all occurrences BEFORE attributing any note (AU-37).
        const pairCounts = new Map<string, number>();
        const legacyFileClaimants = new Map<string, { occurrence: number; punchList: string; task: string }[]>();
        const taskSources = new Map<string, ResolvedTaskNotesSource>();

        state.punchLists.forEach((run, index) => {
            if (run.status === 'abandoned') return;

            const occurrence = run.occurrence ?? index;

            for (const task of run.tasks) {
                const pair = `${run.id}\0${task.id}`;

                pairCounts.set(pair, (pairCounts.get(pair) ?? 0) + 1);

                const resolved = resolveTaskNotesSource(directory, run.id, occurrence, task.id);
                const taskKey = `${occurrence}\0${run.id}\0${task.id}`;

                taskSources.set(taskKey, resolved);

                if (resolved.legacy && resolved.file !== null) {
                    const list = legacyFileClaimants.get(resolved.file) ?? [];

                    list.push({ occurrence, punchList: run.id, task: task.id });
                    legacyFileClaimants.set(resolved.file, list);
                }
            }
        });

        const emittedAmbiguousFile = new Set<string>();
        const pendingEntries: { entry: LedgerEntry; legacyAliasKeys: string[]; qualifiedPreAttemptAlias: string | null }[] = [];
        // AU-38: Track ALL finding attempts (including fixed, disputed, and risk-bar-routed attempts)
        // so filtering out an earlier/later attempt can NEVER drop an unqualified bare alias count to 1,
        // while separately tracking occurrence-scoped attempt-1 keys because archive-qualified `@<dirHash8>`
        // keys were introduced after BOTH occurrence scoping and `#a2+` attempt suffixes!
        const nonOpenFindingAliasClaims: string[] = [];
        const firstAttemptNonOpenAliasClaims: string[] = [];
        const firstAttemptOwnKeyClaimants = new Map<string, number>();

        state.punchLists.forEach((run, index) => {
            if (run.status === 'abandoned') return;

            const occurrence = run.occurrence ?? index;

            for (const task of run.tasks) {
                const pair = `${run.id}\0${task.id}`;
                const uniquePair = (pairCounts.get(pair) ?? 0) === 1;
                const resolved = taskSources.get(`${occurrence}\0${run.id}\0${task.id}`) ?? { file: null, legacy: false };
                const claimants = resolved.legacy && resolved.file !== null
                    ? (legacyFileClaimants.get(resolved.file) ?? [])
                    : [];
                const isAmbiguousLegacyFile = resolved.legacy && resolved.file !== null && claimants.length > 1;

                if (isAmbiguousLegacyFile) {
                    // AU-37: A single physical legacy file matched by >=2 occurrences (whether repeated IDs or a
                    // dotted-ID/prefix collision like `1.pay.v2/audit` vs `pay.v2/audit`) is surfaced EXACTLY ONCE
                    // as visibly unattributed (`ambiguousLegacy: true`, `occurrence: undefined`) and NEVER duplicated!
                    if (!emittedAmbiguousFile.has(resolved.file!)) {
                        emittedAmbiguousFile.add(resolved.file!);

                        for (const flatNote of readNotes(resolved.file!)) {
                            pendingEntries.push({
                                entry: {
                                    runId: state.runId,
                                    punchList: run.id,
                                    task: task.id,
                                    key: ledgerNoteKey(state.runId, run.id, task.id, flatNote.id, 0),
                                    id: flatNote.id,
                                    source: 'note',
                                    agent: flatNote.agent,
                                    type: flatNote.type,
                                    text: flatNote.text,
                                    file: flatNote.file,
                                    line: flatNote.line,
                                    at: flatNote.at,
                                    closing: flatNote.status === 'open' ? null : { how: flatNote.status, reason: flatNote.reason ?? '' },
                                    ambiguousLegacy: true,
                                },
                                legacyAliasKeys: [],
                                qualifiedPreAttemptAlias: null,
                            });
                        }
                    }

                    continue;
                }

                for (const entry of notesFromResolvedFile(state, run.id, occurrence, task, resolved.file, false)) {
                    const legacyKeys = occurrence > 0 && uniquePair
                        ? [ledgerNoteKey(state.runId, run.id, task.id, entry.id, 0)]
                        : [];

                    pendingEntries.push({ entry, legacyAliasKeys: legacyKeys, qualifiedPreAttemptAlias: null });
                }
            }

            const { entries: openFindings, allSettledAttempts } = findingsOfRun(directory, state, run, occurrence, bar, policyProvenance);
            const openKeys = new Set(openFindings.map((entry) => entry.key));

            for (const settledAttempt of allSettledAttempts) {
                const canonical = ledgerNoteKey(state.runId, run.id, settledAttempt.task, settledAttempt.id, occurrence, settledAttempt.attempt);
                const ownPreAttemptKey = ledgerNoteKey(state.runId, run.id, settledAttempt.task, settledAttempt.id, occurrence);

                if (settledAttempt.attempt <= 1) {
                    firstAttemptOwnKeyClaimants.set(ownPreAttemptKey, (firstAttemptOwnKeyClaimants.get(ownPreAttemptKey) ?? 0) + 1);
                }

                // Count every settled attempt that won't itself register a legacy flat alias (both closed/disputed
                // attempts AND open attempts with attempt > 1) so multi-attempt flat keys ALWAYS have count >= 2!
                if (openKeys.has(canonical) && settledAttempt.attempt <= 1) continue;

                const pair = `${run.id}\0${settledAttempt.task}`;
                const uniquePair = (pairCounts.get(pair) ?? 0) === 1;

                if (uniquePair) {
                    const flatAlias = ledgerNoteKey(state.runId, run.id, settledAttempt.task, settledAttempt.id, 0);

                    nonOpenFindingAliasClaims.push(flatAlias);
                    if (settledAttempt.attempt <= 1) firstAttemptNonOpenAliasClaims.push(flatAlias);
                }

                if (occurrence > 0) {
                    const occAlias = ledgerNoteKey(state.runId, run.id, settledAttempt.task, settledAttempt.id, occurrence);

                    nonOpenFindingAliasClaims.push(occAlias);
                    if (settledAttempt.attempt <= 1) firstAttemptNonOpenAliasClaims.push(occAlias);
                }
            }

            for (const findingEntry of openFindings) {
                const pair = `${run.id}\0${findingEntry.task}`;
                const uniquePair = (pairCounts.get(pair) ?? 0) === 1;
                // AU-38: An unqualified pre-attempt-keying legacy flat alias can ONLY ever belong to
                // attempt 1 (NEVER attempt >= 2!) AND ONLY when it uniquely identifies ONE subject across
                // ALL occurrences and ALL recorded attempts (open, fixed, and disputed)!
                const legacyKeys: string[] = [];
                const isFirstAttempt = (findingEntry.attempt ?? 1) === 1;
                const ownPreAttemptKey = isFirstAttempt
                    ? ledgerNoteKey(state.runId, run.id, findingEntry.task, findingEntry.id, occurrence)
                    : null;

                if (isFirstAttempt && uniquePair) {
                    legacyKeys.push(ledgerNoteKey(state.runId, run.id, findingEntry.task, findingEntry.id, 0));
                }

                if (isFirstAttempt && occurrence > 0) {
                    legacyKeys.push(ledgerNoteKey(state.runId, run.id, findingEntry.task, findingEntry.id, occurrence));
                }

                pendingEntries.push({
                    entry: findingEntry,
                    legacyAliasKeys: [...new Set(legacyKeys)],
                    qualifiedPreAttemptAlias: ownPreAttemptKey,
                });
            }
        });

        // AU-38: Count claimants for EVERY candidate compatibility alias across all occurrences and attempts
        // (open AND closed/disputed) in this archive; resolve bare aliases ONLY when unique across all attempts,
        // and archive-qualified `@<dirHash8>` pre-`#a1` aliases whenever unique among attempt-1 entries!
        const aliasClaimants = new Map<string, number>();
        const firstAttemptAliasClaimants = new Map<string, number>();

        const markColdUpgradeAmbiguityIfNeeded = (bareKey: string): void => {
            // AU-37: On a cold upgrade (bareKey never recorded in legacy-archive-claims.json before),
            // if another state directory exists or was registered for this repository AND the shared
            // repository ledger holds a bare decision for bareKey, fail closed permanently so an
            // offline original archive's bare dismissal can NEVER transfer onto a surviving sibling!
            if (
                hasOtherStateRoot
                && !priorPersistedBareKeys.has(bareKey)
                && sharedBareDecisionKeys.has(bareKey)
                && !persistedClaims.ambiguousBareKeys.has(bareKey)
            ) {
                persistedClaims.ambiguousBareKeys.add(bareKey);
                claimsDirty = true;
            }
        };

        for (const alias of nonOpenFindingAliasClaims) {
            aliasClaimants.set(alias, (aliasClaimants.get(alias) ?? 0) + 1);
            globalAliasClaimants.set(alias, (globalAliasClaimants.get(alias) ?? 0) + 1);
            recordClaim(persistedClaims.bareKeys, alias, dirHash8);
            markColdUpgradeAmbiguityIfNeeded(alias);
        }

        for (const alias of firstAttemptNonOpenAliasClaims) {
            firstAttemptAliasClaimants.set(alias, (firstAttemptAliasClaimants.get(alias) ?? 0) + 1);
        }

        for (const { entry, legacyAliasKeys } of pendingEntries) {
            const isFirstAttemptOrNote = entry.source !== 'finding' || (entry.attempt ?? 1) === 1;

            aliasClaimants.set(entry.key, (aliasClaimants.get(entry.key) ?? 0) + 1);
            if (isFirstAttemptOrNote) {
                firstAttemptAliasClaimants.set(entry.key, (firstAttemptAliasClaimants.get(entry.key) ?? 0) + 1);
            }
            globalAliasClaimants.set(entry.key, (globalAliasClaimants.get(entry.key) ?? 0) + 1);
            recordClaim(persistedClaims.bareKeys, entry.key, dirHash8);
            markColdUpgradeAmbiguityIfNeeded(entry.key);

            for (const alias of legacyAliasKeys) {
                if (alias !== entry.key) {
                    aliasClaimants.set(alias, (aliasClaimants.get(alias) ?? 0) + 1);
                    if (isFirstAttemptOrNote) {
                        firstAttemptAliasClaimants.set(alias, (firstAttemptAliasClaimants.get(alias) ?? 0) + 1);
                    }
                    globalAliasClaimants.set(alias, (globalAliasClaimants.get(alias) ?? 0) + 1);
                    recordClaim(persistedClaims.bareKeys, alias, dirHash8);
                    markColdUpgradeAmbiguityIfNeeded(alias);
                }
            }
        }

        collectedArchives.push({ state, archiveBaseDir, dirHash8, qualifyRunKey, collidingRunArchive, qualifyKey, physicalQualifyKey, pendingEntries, aliasClaimants, firstAttemptAliasClaimants, firstAttemptOwnKeyClaimants });
    }

    if (claimsDirty) {
        persistLegacyArchiveClaims(repository, persistedClaims.bareKeys, persistedClaims.canonicalRuns, persistedClaims.ambiguousBareKeys);
    }

    for (const { archiveBaseDir, dirHash8, qualifyRunKey, collidingRunArchive, qualifyKey, physicalQualifyKey, pendingEntries, aliasClaimants, firstAttemptAliasClaimants, firstAttemptOwnKeyClaimants } of collectedArchives) {
        for (const { entry, legacyAliasKeys, qualifiedPreAttemptAlias } of pendingEntries) {
            const { start: given, ...rawNote } = entry;
            const physicalSelfKey = physicalQualifyKey(rawNote.key);
            const rawKeyAmbiguous = (persistedClaims.bareKeys.get(rawNote.key)?.size ?? 0) > 1
                || persistedClaims.ambiguousBareKeys.has(rawNote.key)
                || (globalAliasClaimants.get(rawNote.key) ?? 0) > 1;
            // AU-37: Never allow ANY archive (including a canonical sibling!) to retain an ambiguous bare
            // `note.key` once multiple physical archives or a cold-upgrade multi-root ambiguity claim it!
            const noteKey = qualifyRunKey || rawKeyAmbiguous ? physicalSelfKey : qualifyKey(rawNote.key);
            const bareCandidates = [
                ...(noteKey !== rawNote.key ? [rawNote.key] : []),
                ...legacyAliasKeys,
            ];
            const hasAmbiguousPersistedBareClaim = rawKeyAmbiguous
                || bareCandidates.some((alias) => (
                    (persistedClaims.bareKeys.get(alias)?.size ?? 0) > 1
                    || persistedClaims.ambiguousBareKeys.has(alias)
                ));
            const markAmbiguousLegacy = collidingRunArchive || hasAmbiguousPersistedBareClaim;
            const note = qualifyRunKey || markAmbiguousLegacy
                ? {
                    ...rawNote,
                    key: noteKey,
                    ...(markAmbiguousLegacy ? { ambiguousLegacy: true } : {}),
                }
                : rawNote;
            const uniqueBareAliases = [...new Set(bareCandidates)].filter((alias) => {
                if (alias === note.key) return false;
                if (persistedClaims.ambiguousBareKeys.has(alias)) return false;
                if ((aliasClaimants.get(alias) ?? 0) !== 1) return false;
                if ((globalAliasClaimants.get(alias) ?? 0) !== 1) return false;

                const observedArchives = persistedClaims.bareKeys.get(alias);

                return observedArchives === undefined || (observedArchives.size === 1 && observedArchives.has(dirHash8));
            });
            // AU-37: Every physical archive (including canonical repo archives) ALWAYS recognizes its own
            // immutable physical-directory-qualified `@<dirHash8>` key so historic qualified decisions
            // recorded under earlier colliding layouts never disappear!
            const archiveScopedAliases = physicalSelfKey !== note.key ? [physicalSelfKey] : [];

            // AU-38: Also recognize archive-qualified `@<dirHash8>` forms of occurrence-scoped attempt-1
            // pre-`#a1` keys (even when a repeated occurrence or attempt 2 also exists in the same archive,
            // because `@<dirHash8>` qualification was introduced after BOTH occurrence scoping `/1/` and
            // `#a2+` attempt suffixes!). Unqualified bare aliases remain strictly unique-pair & single-attempt.
            if (
                qualifiedPreAttemptAlias !== null
                && entry.source === 'finding'
                && (entry.attempt ?? 1) === 1
                && (firstAttemptOwnKeyClaimants.get(qualifiedPreAttemptAlias) ?? 0) === 1
            ) {
                const qualifiedOwn = physicalQualifyKey(qualifiedPreAttemptAlias);

                if (qualifiedOwn !== note.key) {
                    archiveScopedAliases.push(qualifiedOwn);
                }
            }

            for (const alias of legacyAliasKeys) {
                const isFirstAttemptFinding = entry.source === 'finding' && (entry.attempt ?? 1) === 1;
                const claimants = isFirstAttemptFinding
                    ? (firstAttemptAliasClaimants.get(alias) ?? 0)
                    : (aliasClaimants.get(alias) ?? 0);

                if (claimants !== 1) continue;

                const qualifiedAlias = physicalQualifyKey(alias);

                if (qualifiedAlias !== note.key) {
                    archiveScopedAliases.push(qualifiedAlias);
                }
            }

            const explicitMatchKeys = new Set<string>([
                ...(note.key.includes('@') ? [note.key] : []),
                ...archiveScopedAliases,
            ]);
            const bareMatchKeys = new Set<string>([
                ...(note.key.includes('@') ? [] : [note.key]),
                ...uniqueBareAliases,
            ]);
            const history = decisionsWithSource
                .filter(({ decision, sourceBaseDir }) => {
                    if (decision.keys.some((k) => explicitMatchKeys.has(k))) return true;
                    if (!decision.keys.some((k) => bareMatchKeys.has(k))) return false;
                    // Never bind a bare-key decision originating in another linked worktree's per-checkout ledger!
                    if (sourceBaseDir !== null && sourceBaseDir !== archiveBaseDir && sourceBaseDir !== canonicalRepoBaseDir) {
                        return false;
                    }

                    return true;
                })
                .map(({ decision }) => decision);
            const start: LedgerStatus = given ?? (note.closing === null || note.closing.how === 'moved' ? 'offered' : 'closed');
            let status: LedgerStatus = start;

            for (const decision of history) {
                if (decision.kind === 'dismissed') status = 'dismissed';
                else if (decision.kind === 'restored') status = start;
                else if (decision.kind === 'planned') status = 'planned';
                else if (decision.kind === 'resolved') status = 'resolved';
                else if (decision.kind === 'judging') status = 'judge';
                else if (decision.kind === 'promoted') status = 'offered';
            }

            notes.push({ ...note, handle: noteHandle(note.key), status, history });
        }
    }

    // Surface colliding short display handles visibly so ambiguous archived handles are never silently collapsed.
    const handleCounts = new Map<string, number>();

    for (const note of notes) handleCounts.set(note.handle, (handleCounts.get(note.handle) ?? 0) + 1);
    for (const note of notes) {
        if ((handleCounts.get(note.handle) ?? 0) > 1) note.ambiguousHandle = true;
    }

    return notes;
}

/**
 * The ledger notes that the handles name, plus handles that matched none (`unknown`) or more than one (`ambiguous`).
 * Short handles resolve ONLY when unambiguous; full canonical keys always resolve unambiguously.
 */
export function notesByHandle(notes: LedgerNote[], handles: string[]): { found: LedgerNote[]; unknown: string[]; ambiguous: string[] } {
    const found: LedgerNote[] = [];
    const unknown: string[] = [];
    const ambiguous: string[] = [];

    for (const handle of handles) {
        const exactKey = notes.filter((note) => note.key === handle);

        if (exactKey.length === 1) {
            found.push(exactKey[0]!);
            continue;
        }

        const matches = notes.filter((note) => note.handle === handle);

        if (matches.length === 1) found.push(matches[0]!);
        else if (matches.length > 1) {
            ambiguous.push(handle);
            unknown.push(handle);
        } else {
            unknown.push(handle);
        }
    }

    return { found, unknown, ambiguous };
}

/**
 * The notes a task must check, each one still holding or resolved:
 * - the closing review, or the first closing audit, checks the offered notes that the run's other tasks wrote, so the
 *   ones a later task already fixed drop out;
 * - a NOTES_TO_PUNCHLIST task checks the notes chosen for its punch list.
 */
export function notesToCheck(repository: string, runId: string, punchList: PunchList, task: { id: string; mode: string }, occurrence?: number): LedgerNote[] {
    if (task.mode === 'NOTES_TO_PUNCHLIST') {
        return readLedger(repository).filter((note) => note.history.some((decision) => decision.kind === 'planned' && decision.plan === punchList.id));
    }

    if (task.mode === 'NOTES_REVIEW') {
        return readLedger(repository).filter((note) => note.history.some((decision) => decision.kind === 'reviewing' && decision.plan === punchList.id));
    }

    if ((task.mode === 'REVIEW_AND_FIX' || task.mode === 'CLOSING_AUDIT') && closingReviewId(punchList) === task.id) {
        return readLedger(repository).filter((note) => note.runId === runId
            && (occurrence === undefined || note.occurrence === undefined || note.occurrence === occurrence)
            && note.task !== task.id
            && note.status === 'offered');
    }

    return [];
}

/** Records what a task found about the notes it checked: resolved, or confirmed as still holding. */
export function recordReviews(repository: string, runId: string, task: string, checked: LedgerNote[], reviews: { note: string; status: 'open' | 'resolved' | 'no-action' | 'judge'; evidence: string }[], at = new Date()): void {
    for (const review of reviews) {
        const matches = checked.filter((entry) => entry.key === review.note || entry.handle === review.note);

        if (matches.length !== 1) continue;

        const note = matches[0]!;
        if (review.status === 'no-action') {
            recordDecision(repository, { at: at.toISOString(), keys: [note.key], kind: 'dismissed', reason: review.evidence, run: runId, task });
            continue;
        }

        if (review.status === 'judge') {
            recordDecision(repository, { at: at.toISOString(), keys: [note.key], kind: 'judging', run: runId, task, evidence: review.evidence });
            continue;
        }

        recordDecision(repository, { at: at.toISOString(), keys: [note.key], kind: review.status === 'resolved' ? 'resolved' : 'confirmed', run: runId, task, evidence: review.evidence });
    }
}

/** One line for a ledger note, as the CLI and the prompts show it. */
export function ledgerLine(note: LedgerNote): string {
    const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
    const finding = note.finding === undefined
        ? ''
        : `${note.finding.affects ? ` Affects: ${flat(note.finding.affects)}` : ''}${note.finding.trigger ? ` How it happens: ${flat(note.finding.trigger)}` : note.finding.conditions ? ` Needs: ${flat(note.finding.conditions)}` : ''}`;
    const type = note.finding === undefined
        ? note.type
        : `finding, ${note.finding.severity}${note.finding.likelihood ? `, ${note.finding.likelihood}` : ''}${note.finding.policyProvenance === 'unknown' ? ', policy unknown' : ''}`;
    const idShown = note.ambiguousHandle === true ? `${note.handle} [ambiguous: ${note.key}]` : note.handle;
    const taskShown = note.attempt !== undefined && note.attempt > 1 ? `${note.task}#${note.attempt}` : note.task;

    return `${idShown} [${type}] ${flat(note.text)}${finding}${note.file === null ? '' : ` (${note.file}${note.line === null ? '' : `:${note.line}`})`} — ${taskShown}, run ${note.runId}`;
}

const cliPath = fileURLToPath(new URL('./cli.ts', import.meta.url));

/** The time in UTC, in the form of a run timestamp, so plans and runs sort together. */
const stamp = (now: Date): string => runTimestamp(now);

/**
 * Writes a planning punch list for the chosen notes, and records that they went into it. Its one task, in the
 * NOTES_TO_PUNCHLIST mode, checks each note against the code and writes a punch list for the notes that still hold.
 * The notes go in a Markdown file beside the punch list, in the repository's state directory, which the punch list
 * names as its authority. Returns the punch list's path and the path of the punch list its task writes.
 */
export function planFromNotes(repository: string, notes: LedgerNote[], options: { profile?: string; now?: Date } = {}): { file: string; output: string; id: string } {
    const now = options.now ?? new Date();
    const id = `plan-notes-${stamp(now)}`;
    const directory = join(repositoryStateDirectory(repository), 'plans', id);
    const config = loadRepositoryConfig(repository);
    const output = `${config.punchListDirectory}/notes-${stamp(now)}.json`;
    const notesPath = join(directory, 'notes.md');
    const frozen = config.frozen.some((pattern) => output.startsWith(pattern.replace(/\/?\*.*$/, '').replace(/\/$/, '')));

    mkdirSync(directory, { recursive: true });
    writeFileSync(notesPath, [
        `# Notes chosen on ${now.toISOString()}`,
        '',
        'Each line: the handle, the note\'s type, its text, the file it names, and the task and run that wrote it.',
        '',
        ...notes.map((note) => `- ${ledgerLine(note)}`),
        '',
    ].join('\n'));

    const punchList: PunchList = {
        schemaVersion: 1,
        id,
        kind: 'chore',
        after: 'hold',
        title: `Plan the work in ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`,
        goal: `${output} is a valid punch list for the chosen notes that still hold, and each note that no longer holds is resolved with evidence.`,
        authority: [{ path: notesPath, governs: 'the notes to plan' }],
        tasks: [{
            id: 'plan-notes',
            title: 'Turn the chosen notes into a punch list',
            mode: 'NOTES_TO_PUNCHLIST',
            ...(options.profile === undefined ? {} : { profile: options.profile }),
            goal: `${output} plans the work for each chosen note that still holds.`,
            allowed: 'planning',
            inScope: [config.punchListDirectory],
            ...(frozen ? { unfreeze: [config.punchListDirectory] } : {}),
            steps: [
                `Read ${notesPath}.`,
                'Check each note against the code at HEAD, and give each one a status in noteReview.',
                `Write ${output} for the notes that still hold, and run lad validate on it until it passes.`,
            ],
            outcomes: [`${output} passes lad validate.`, 'Each chosen note has a status in noteReview, with evidence.'],
            checks: [`node --disable-warning=ExperimentalWarning ${cliPath} validate ${output} --repo .`],
        }],
    };
    const file = join(directory, `${id}.json`);

    writeFileSync(file, `${JSON.stringify(punchList, null, 2)}\n`);
    recordDecision(repository, { at: now.toISOString(), keys: notes.map((note) => note.key), kind: 'planned', plan: id, file });

    return { file, output, id };
}

/**
 * The settings of a notes review: what the operator chose, then the repository's settings and default profile. The
 * problems name each value that can't run, with the values that can.
 */
export function reviewSettings(repository: string, chosen: SettingsLayer): { settings: AgentSettings; problems: string[] } {
    const config = loadRepositoryConfig(repository);
    const settings = resolveSettings([chosen, config.settings, { profile: config.defaultProfile }]);
    const profile = findProfile(settings.profile);
    const reason = profile === undefined ? null : unrunnableReason(profile);

    return { settings, problems: [...settingsProblems(settings), ...(reason === null ? [] : [reason])] };
}

/**
 * Writes a notes-review punch list for the chosen notes, and records that they went into it. Its one task, in the
 * NOTES_REVIEW mode, gives each note a verdict (act on it, no action, or outdated) and changes no file, so the run
 * needs no branch of its own. The runner applies the verdicts to the ledger when the task is done.
 *
 * @param settings The model profile, effort, and subagent settings the operator chose for the review.
 * @param record false to write the punch list only. The caller then records the notes with recordReviewing when the
 *   run can start, so a review that can't start leaves no note marked as in review.
 */
export function reviewFromNotes(repository: string, notes: LedgerNote[], settings: Partial<AgentSettings> = {}, now = new Date(), record = true): { file: string; id: string } {
    const id = `review-notes-${stamp(now)}`;
    const directory = join(repositoryStateDirectory(repository), 'plans', id);
    const notesPath = join(directory, 'notes.md');

    mkdirSync(directory, { recursive: true });
    writeFileSync(notesPath, [
        `# Notes chosen for a review on ${now.toISOString()}`,
        '',
        'Each line: the handle, the note\'s type, its text, the file it names, and the task and run that wrote it.',
        '',
        ...notes.map((note) => `- ${ledgerLine(note)}`),
        '',
    ].join('\n'));

    const punchList: PunchList = {
        schemaVersion: 1,
        id,
        kind: 'chore',
        after: 'merge',
        title: `Review ${notes.length} ${notes.length === 1 ? 'note' : 'notes'} for relevance`,
        goal: 'Each chosen note has a verdict with evidence: act on it, no action, or outdated.',
        authority: [{ path: notesPath, governs: 'the notes to review' }],
        tasks: [{
            id: 'review-notes',
            title: 'Give each chosen note a verdict',
            mode: 'NOTES_REVIEW',
            ...(settings.profile === undefined ? {} : { profile: settings.profile }),
            ...(settings.effort === undefined ? {} : { effort: settings.effort }),
            ...(settings.subagentProfile == null && settings.subagentEffort == null
                ? {}
                : { subagents: { ...(settings.subagentProfile == null ? {} : { profile: settings.subagentProfile }), ...(settings.subagentEffort == null ? {} : { effort: settings.subagentEffort }) } }),
            goal: 'Each chosen note has a status in noteReview: open, no-action, or resolved, with evidence.',
            allowed: 'read-only',
            steps: [
                `Read ${notesPath}.`,
                'Check each note against the code at HEAD, and give each one a status in noteReview.',
            ],
            outcomes: ['Each chosen note has a status in noteReview, with evidence.'],
        }],
    };
    const file = join(directory, `${id}.json`);

    writeFileSync(file, `${JSON.stringify(punchList, null, 2)}\n`);
    if (record) recordReviewing(repository, notes, { file, id }, now);

    return { file, id };
}

/** Records that the notes went into a review punch list. The review's task finds its notes by this record. */
export function recordReviewing(repository: string, notes: LedgerNote[], made: { file: string; id: string }, now = new Date()): void {
    recordDecision(repository, { at: now.toISOString(), keys: notes.map((note) => note.key), kind: 'reviewing', plan: made.id, file: made.file });
}

/** The punch list file's path relative to the repository, for messages. */
export function shownPath(repository: string, file: string): string {
    const inside = relative(repository, file);

    return inside.startsWith('..') ? file : inside;
}
