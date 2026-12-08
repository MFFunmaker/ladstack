import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { readBenchFile, renderBench, runBenchCase } from './bench.ts';
import type { CaseScore } from './bench.ts';
import { hasRepositoryConfig, loadRepositoryConfig, loadRepositoryQualifications } from './config.ts';
import { agyHookProblem } from './drivers/agy.ts';
import { createDefaultEndpointScopeFactory } from './drivers/endpoint.ts';
import { addedTasks, extendRun, extensionAuthorityProblem, hasBegun, runningText, savePunchListCopy, stagePunchListCopy } from './extend.ts';
import type { RepositoryConfig } from './config.ts';
import { programPath, systemdScopesWork } from './exec.ts';
import { Git } from './git.ts';
import { acquireRepositoryLease, LockBusyError, requireRepositoryLease } from './ownership.ts';
import type { RepositoryLease } from './ownership.ts';
import { cleanupUnpublishedArtifacts, reconcile, reconcileSync } from './publisher.ts';
import { allProfiles, findProfile, resolveEndpointProfile, resolveSettings, roleEligibilityProblem, runtimeAbilities, runtimeCommand, settingsProblems, subagentProfileIds, unrunnableReason } from './profiles.ts';
import type { AgentSettings, CliRuntime, OpenWeightsConfig, QualificationRecord, Runtime, SettingsLayer } from './profiles.ts';
import { guidanceFiles } from './guidance.ts';
import { answerMessage, repairMessage, resumeMessage } from './prompt.ts';
import { buildScorecard, renderScorecard, repeatedFailureKinds } from './report.ts';
import { branchName, changesNothing, effectiveAfter, effectiveVendorGraphProblem, isRunnable, taskSettings, validatePunchListText } from './punch-list.ts';
import type { After, PunchList } from './punch-list.ts';
import { drive, handleInbox, mergeHeldBranch, mergeHeldBranchDetailed, settingsOf } from './run.ts';
import type { RunContext } from './run.ts';
import type { GroupReply } from './kernel.ts';
import {
    createActiveV1ContinuationOverlay,
    flushPendingEvents,
    isTerminalPunchListStatus,
    isTerminalRunStatus,
    newRunId,
    queuePendingEvents,
    repositoryStateDirectory,
    RunStore,
} from './state.ts';
import type { InboxRequest, PunchListRun, RunState, TaskRun } from './state.ts';
import { watch } from './watch.ts';

export const runUsage = `  lad run <punch-list.json>... [--repo <dir>] [--after merge|pause|hold] [settings]
  lad status [--repo <dir>]
  lad watch [--repo <dir>] [--port <number>]
  lad answer <text> [--repo <dir>]
  lad steer <text> [--now] [--repo <dir>]
  lad set [--task <id>] <settings> [--repo <dir>]
  lad stop [--repo <dir>]
  lad abandon [--reason <text>] [--keep-branch] [--run <id>] [--repo <dir>]
  lad resume [--message <text>] [--merge [--delete-branch] [--skip-rest] [--dispositions <file>]] [--repo <dir>]
  lad extend <punch-list.json> [--repo <dir>]
  lad report [--run <id>] [--json] [--repo <dir>]
  lad bench <bench.json> [--case <id>]... [--profile <id>] [--effort <level>] [--repo <dir>]
  lad profiles`;

export const settingsUsage = `Settings, for run and set (lad profiles lists the values):
  --profile <id>            the main agent's model profile
  --effort <level>          the main agent's effort
  --subagent-profile <id>   the model its subagents use, or "default" for the runtime's choice
  --subagent-effort <level> the subagents' effort, or "default" for the main agent's effort`;

export const runCommands = ['run', 'status', 'watch', 'answer', 'steer', 'set', 'stop', 'abandon', 'resume', 'extend', 'report', 'bench', 'profiles'];

interface Options {
    positional: string[];
    repo: string;
    after?: After;
    message?: string;
    reason?: string;
    runId?: string;
    json: boolean;
    /** The settings the command line names. */
    settings: SettingsLayer;
    task?: string;
    now: boolean;
    port?: number;
    /** For lad bench: the cases to run; empty runs every case. */
    cases: string[];
    /** For lad resume: merge the held branch into its base first, and delete the branch after. */
    merge: boolean;
    deleteBranch: boolean;
    /** For lad abandon: keep unfinished topic branches as local branches instead of deleting empty ones or archiving unmerged commits. */
    keepBranch: boolean;
    /** For lad resume --merge on a stopped run: skip the tasks that have not started. */
    skipRest: boolean;
    /** Path to a JSON GroupReply file answering a pending Critical decision screen. */
    dispositions?: string;
    /** Explicit zero-based queue occurrence for lad extend when multiple occurrences share one punch list id. */
    occurrence?: number;
}

function parseOptions(args: string[]): Options | string {
    const options: Options = { positional: [], repo: process.cwd(), json: false, settings: {}, now: false, cases: [], merge: false, deleteBranch: false, keepBranch: false, skipRest: false };
    const settingFlags: Record<string, keyof AgentSettings> = { '--profile': 'profile', '--effort': 'effort', '--subagent-profile': 'subagentProfile', '--subagent-effort': 'subagentEffort' };

    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!;
        const value = (): string | undefined => args[++index];

        if (arg === '--repo') {
            const repo = value();

            if (repo === undefined) return '--repo needs a directory.';
            options.repo = repo;
        } else if (arg === '--after') {
            const after = value();

            if (after !== 'merge' && after !== 'pause' && after !== 'hold') return '--after takes merge, pause, or hold.';
            options.after = after;
        } else if (arg === '--message') {
            const message = value();

            if (message === undefined) return '--message needs text.';
            options.message = message;
        } else if (arg === '--reason') {
            const reason = value();

            if (reason === undefined) return '--reason needs text.';
            options.reason = reason;
        } else if (arg === '--run') {
            const runId = value();

            if (runId === undefined) return '--run needs a run ID.';
            options.runId = runId;
        } else if (settingFlags[arg] !== undefined) {
            const key = settingFlags[arg];
            const setting = value();

            if (setting === undefined) return `${arg} needs a value; lad profiles lists them.`;
            if (setting === 'default' && (key === 'profile' || key === 'effort')) return `${arg} needs a profile or an effort; "default" is for the subagent settings.`;
            if (key === 'profile' || key === 'effort') options.settings[key] = setting;
            else options.settings[key] = setting === 'default' ? null : setting;
        } else if (arg === '--task') {
            const task = value();

            if (task === undefined) return '--task needs a task ID.';
            options.task = task;
        } else if (arg === '--port') {
            const port = Number(value());

            if (!Number.isInteger(port) || port < 1 || port > 65535) return '--port needs a number from 1 to 65535.';
            options.port = port;
        } else if (arg === '--case') {
            const id = value();

            if (id === undefined) return '--case needs a case ID.';
            options.cases.push(id);
        } else if (arg === '--merge') {
            options.merge = true;
        } else if (arg === '--delete-branch') {
            options.deleteBranch = true;
        } else if (arg === '--keep-branch') {
            options.keepBranch = true;
        } else if (arg === '--skip-rest') {
            options.skipRest = true;
        } else if (arg === '--dispositions') {
            const file = value();

            if (file === undefined) return '--dispositions needs a JSON file path.';
            options.dispositions = file;
        } else if (arg === '--occurrence') {
            const occ = Number(value());

            if (!Number.isInteger(occ) || occ < 0) return '--occurrence needs a non-negative integer.';
            options.occurrence = occ;
        } else if (arg === '--now') {
            options.now = true;
        } else if (arg === '--json') {
            options.json = true;
        } else if (arg.startsWith('--')) {
            return `Unknown option ${arg}.`;
        } else {
            options.positional.push(arg);
        }
    }

    options.repo = resolve(options.repo);

    return options;
}

/** The dcg doctor lines that show a hook registered for each CLI runtime. dcg doctor doesn't check agy; agyHookProblem does. */
const dcgRegistration: Record<Exclude<CliRuntime, 'agy'>, RegExp[]> = {
    claude: [/Checking Claude Code settings\.\.\. OK/, /Checking hook wiring\.\.\. OK/],
    codex: [/Checking Codex hook registration\.\.\. OK/],
    grok: [/Checking Grok hook registration\.\.\. OK/],
};

/** Why DCG doesn't guard a CLI runtime, or null when it does. */
function hookProblem(runtime: CliRuntime, doctor: ReturnType<typeof spawnSync> | null, report: string): string | null {
    if (runtime === 'agy') {
        const problem = agyHookProblem();

        return problem === null ? null : `${problem}; LAD Stack never launches a runtime DCG doesn't guard`;
    }

    return doctor === null || doctor.error !== undefined || !dcgRegistration[runtime].every((line) => line.test(report))
        ? `dcg doctor doesn't report a registered hook for ${runtime}; LAD Stack never launches a runtime DCG doesn't guard`
        : null;
}

/**
 * Machine checks before any agent turn. DCG is required: a runtime it doesn't guard never launches.
 * Returns the problems and the full path of each program it checked, for the run state.
 */
function preflight(runtimes: Set<Runtime>, stored: Record<string, string> = {}): { problems: string[]; programs: Record<string, string> } {
    const problems: string[] = [];
    const programs: Record<string, string> = {};
    const dcg = programPath('dcg', stored);
    const doctor = dcg === null ? null : spawnSync(dcg, ['doctor'], { encoding: 'utf8' });
    const report = `${doctor?.stdout ?? ''}${doctor?.stderr ?? ''}`;

    if (dcg !== null) programs['dcg'] = dcg;

    for (const runtime of runtimes) {
        if (runtime === 'endpoint') {
            if (dcg === null) {
                problems.push('dcg isn\'t installed, or isn\'t on this process\'s PATH (required for endpoint action mediation)');
            }
            continue;
        }

        const name = runtimeCommand[runtime];
        const program = programPath(name, stored);

        const hook = hookProblem(runtime, doctor, report);

        if (hook !== null) problems.push(hook);

        if (program === null) {
            problems.push(`${name} isn't installed, or isn't on this process's PATH`);
        } else if (spawnSync(program, ['--version']).status !== 0) {
            problems.push(`${program} doesn't start`);
        } else {
            programs[name] = program;
        }
    }

    if (!systemdScopesWork()) {
        problems.push("systemd user scopes don't work here, so the resource caps can't be applied");
    }

    return { problems, programs };
}

/**
 * Why this process can't drive the latest run's next turn, one sentence for each problem: a runtime that isn't
 * installed, a missing DCG hook, or missing resource caps. A runtime is found by the full path that lad run
 * stored, so a process with a shorter PATH can still continue the run. lad answer, lad resume, and the lad watch
 * page check this before they start a turn, so a process with the wrong environment changes nothing.
 */
export function turnProblems(
    state: RunState,
    endpointContext?: {
        openWeights?: OpenWeightsConfig | null;
        qualifications?: Readonly<Record<string, QualificationRecord>>;
    },
): string[] {
    const active = current(state);
    const task = active?.task;

    if (active === undefined || task === undefined) return [];

    const effectiveEndpointContext = endpointContext ?? (() => {
        if (!hasRepositoryConfig(state.repository)) return undefined;

        try {
            const cfg = loadRepositoryConfig(state.repository);
            const quals = loadRepositoryQualifications(state.repository);

            return {
                ...(cfg.openWeights === undefined ? {} : { openWeights: cfg.openWeights }),
                ...(Object.keys(quals).length === 0 ? {} : { qualifications: quals }),
            };
        } catch {
            return undefined;
        }
    })();

    const rawProfile = findProfile(task.profile);

    if (rawProfile === undefined) return [`profile "${task.profile}" is unknown`];

    let profile = rawProfile;

    if (rawProfile.runtime === 'endpoint') {
        const resolved = resolveEndpointProfile(rawProfile, effectiveEndpointContext?.openWeights, effectiveEndpointContext?.qualifications);

        if (!resolved.ok) return [resolved.reason];
        profile = resolved.profile;
    } else {
        const unrunnable = unrunnableReason(profile);

        if (unrunnable !== null) return [unrunnable];
    }

    const effectiveSettings = settingsOf(task);
    const settingErrors = settingsProblems(
        effectiveSettings.effort === '' ? { ...effectiveSettings, effort: profile.effort } : effectiveSettings,
        effectiveEndpointContext,
    );

    if (settingErrors.length > 0) return settingErrors;

    if (existsSync(active.run.file)) {
        try {
            const list = JSON.parse(readFileSync(active.run.file, 'utf8')) as PunchList;
            const def = list.tasks.find((entry) => entry.id === task.id);

            if (def !== undefined) {
                const roleErr = roleEligibilityProblem(profile, def.allowed);

                if (roleErr !== null) return [roleErr];
                if (def.allowed !== 'read-only' && active.run.branch === active.run.base) {
                    return [`${task.id}: writable task (${def.allowed}) cannot execute directly on base branch ${active.run.base}`];
                }
            }
        } catch {
            // Unreadable list is caught by loadPunchList during resume/drive.
        }
    }

    return preflight(new Set([profile.runtime]), state.programs ?? {}).problems;
}

function newTaskRun(id: string, settings: AgentSettings): TaskRun {
    return {
        id, ...settings, status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null,
        questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false,
    };
}

function context(root: string, config: RepositoryConfig, store: RunStore, lease?: RepositoryLease): RunContext {
    const endpointQualifications = loadRepositoryQualifications(root);
    const endpointScopeFactory = config.openWeights == null
        ? undefined
        : createDefaultEndpointScopeFactory({
            runId: store.runId,
            openWeights: config.openWeights,
            storeDirectory: store.directory,
            workspaceRoot: root,
        });
    const runContext: RunContext = {
        root,
        config,
        store,
        git: new Git(root),
        print: (line) => process.stdout.write(`${line}\n`),
        interrupted: false,
        ...(Object.keys(endpointQualifications).length === 0 ? {} : { endpointQualifications }),
        ...(endpointScopeFactory === undefined ? {} : { endpointScopeFactory }),
        ...(lease === undefined ? {} : { lease }),
    };

    process.once('SIGINT', () => {
        runContext.interrupted = true;
        process.stdout.write('\nStopping after the current turn. Press Ctrl-C again to quit now; lad resume continues either way.\n');
        process.once('SIGINT', () => process.exit(130));
    });

    return runContext;
}

function exitCode(state: RunState): number {
    if (state.status === 'done') return 0;

    return state.status === 'needs_input' || state.status === 'paused' || state.status === 'held' ? 2 : 1;
}

/** What lad run would start, with each problem that stops it. */
export interface RunPlan {
    /** Why the run can't start, one line each. Empty when it can start. */
    problems: string[];
    punchLists: PunchListRun[];
    programs: Record<string, string>;
}

/** The paths with changes that are not committed, for a message: the first few, then how many more. */
export function dirtyPathsText(dirty: string[]): string {
    const paths = dirty.map((line) => line.slice(3));
    const shown = paths.slice(0, 4).join(', ');

    return paths.length > 4 ? `${shown}, and ${paths.length - 4} more` : shown;
}

/**
 * Makes every check that lad run makes before its first task, and starts nothing: the repository, the run before
 * this one, each punch list, its branches, the working tree, and the programs that the tasks need. lad run and the
 * lad watch page both use it, so the page refuses a start that lad run would refuse, with the same reasons.
 *
 * @param files The punch lists, as absolute paths.
 * @param after What happens after each punch list, when the operator chose it. Absent: each punch list's own value.
 */
export function planRun(root: string, files: string[], settings: SettingsLayer = {}, after?: After): RunPlan {
    const git = new Git(root);
    const stop = (problem: string): RunPlan => ({ problems: [problem], punchLists: [], programs: {} });

    if (!git.isRepository()) return stop(`${root} isn't a git repository`);

    const config = loadRepositoryConfig(root);
    const unfinished = RunStore.unfinished(root);

    if (unfinished.length > 0) {
        const blocking = unfinished[0]!;

        if (!existsSync(join(blocking.store.directory, 'state.json'))) {
            return stop(`the last run, ${blocking.state.runId}, is ${blocking.state.status}, but its state directory (${blocking.store.directory}) is offline or unavailable; reconnect it to continue with lad resume, or retire it with lad abandon --run ${blocking.state.runId}`);
        }

        return stop(`the last run, ${blocking.state.runId}, is ${blocking.state.status}; continue it with lad resume, or abandon it with lad abandon to start over`);
    }

    if (files.length === 0) return stop('no punch list is named');

    const problems: string[] = [];
    const runtimes = new Set<Runtime>();
    const punchLists: PunchListRun[] = [];

    const claimedBranches = new Set<string>();

    for (const file of files) {
        if (!existsSync(file)) {
            problems.push(`${file} doesn't exist`);
            continue;
        }

        const repoQualifications = loadRepositoryQualifications(root);
        const report = validatePunchListText(readFileSync(file, 'utf8'), {
            repositoryRoot: root,
            defaultProfile: config.defaultProfile,
            repository: config.settings,
            commandLine: settings,
            ...(config.openWeights === undefined ? {} : { openWeights: config.openWeights }),
            ...(Object.keys(repoQualifications).length === 0 ? {} : { qualifications: repoQualifications }),
        });

        if (report.punchList === null || !isRunnable(report)) {
            problems.push(`${file} isn't ready to run:`, ...report.findings.map((finding) => `  ${finding.severity} ${finding.where}: ${finding.message}`));
            continue;
        }

        const punchList = report.punchList;
        const occurrence = punchLists.length;
        const base = punchList.kind === 'hotfix' ? 'main' : config.base;
        // AU-35: A punch list whose every task is read-only runs on its base; repeated writable
        // occurrences in the same queue receive distinct topic branches validated together against Git.
        let branch = changesNothing(punchList) ? base : branchName(punchList);

        if (branch !== base && claimedBranches.has(branch)) {
            let suffix = occurrence;

            branch = `${branchName(punchList)}-occ-${suffix}`;

            while (claimedBranches.has(branch)) {
                suffix += 1;
                branch = `${branchName(punchList)}-occ-${suffix}`;
            }
        }

        if (branch !== base) claimedBranches.add(branch);

        const endpointCtx = {
            ...(config.openWeights === undefined ? {} : { openWeights: config.openWeights }),
            ...(Object.keys(repoQualifications).length === 0 ? {} : { qualifications: repoQualifications }),
        };
        const tasks = punchList.tasks.map((task) => newTaskRun(task.id, taskSettings(punchList, task, settings, config.settings, endpointCtx)));

        for (const taskRun of tasks) {
            const rawProfile = findProfile(taskRun.profile);
            let reason: string | null = null;
            let effectiveProfile = rawProfile;

            if (rawProfile === undefined) {
                reason = `profile "${taskRun.profile}" is unknown`;
            } else if (rawProfile.runtime === 'endpoint') {
                const bound = resolveEndpointProfile(rawProfile, config.openWeights, repoQualifications);

                if (!bound.ok) {
                    reason = bound.reason;
                } else {
                    effectiveProfile = bound.profile;
                    reason = unrunnableReason(bound.profile);
                }
            } else {
                reason = unrunnableReason(rawProfile);
            }

            if (reason !== null) problems.push(`${punchList.id} / ${taskRun.id}: ${reason}`);
            if (effectiveProfile !== undefined) runtimes.add(effectiveProfile.runtime);
        }

        if (!git.branchExists(base)) problems.push(`${base} doesn't exist; create it from main first`);
        if (branch !== base && git.branchExists(branch)) problems.push(`${branch} already exists; the punch list's branch must be new`);

        punchLists.push({
            file, digest: report.digest, id: punchList.id, occurrence, branch, base, status: 'pending', tasks,
            after: punchList.kind === 'hotfix' ? 'hold' : (after ?? effectiveAfter(punchList)),
        });
    }

    const dirty = git.dirtyPaths();

    if (dirty.length > 0) problems.push(`the working tree in ${root} isn't clean; commit or discard these changes first: ${dirtyPathsText(dirty)}`);

    const checked = preflight(runtimes);

    problems.push(...checked.problems);

    return { problems, punchLists, programs: checked.programs };
}

async function run(options: Options): Promise<number> {
    const root = options.repo;
    let lease: RepositoryLease;

    try {
        lease = requireRepositoryLease(root);
    } catch (error) {
        process.stderr.write(`lad run can't start:\n- ${(error as Error).message}\n`);

        return 1;
    }

    try {
        // AU-54: Recover any complete pending-activation snapshot and register discovered roots under lease BEFORE planning!
        RunStore.recoverPendingActivations(root);

        const { problems, punchLists, programs } = planRun(root, options.positional.map((entry) => resolve(entry)), options.settings, options.after);

        if (problems.length > 0) {
            process.stderr.write(`lad run can't start:\n${problems.map((problem) => `- ${problem}`).join('\n')}\n`);

            return 1;
        }

        const config = loadRepositoryConfig(root);
        const store = RunStore.reserve(root);
        const runId = store.runId;
        const indexed = punchLists.map((entry, occurrence) => ({ ...entry, occurrence }));
        const state: RunState = {
            runId, repository: root, createdAt: new Date().toISOString(), status: 'running', reason: null,
            revision: 1, riskBar: config.risk, punchLists: indexed, programs,
        };

        store.save(state);

        for (const entry of indexed) savePunchListCopy(store.directory, entry.id, readFileSync(entry.file, 'utf8'), entry.occurrence);

        store.event({ type: 'run.started', punchLists: indexed.map((entry) => entry.file) });
        process.stdout.write(`Run ${runId}: ${indexed.map((entry) => entry.id).join(', ')}. State is in ${store.directory}\n`);

        return exitCode(await drive(state, context(root, config, store, lease)));
    } finally {
        lease.release();
    }
}

/**
 * Takes the tasks that a punch list's file now adds, for a punch list that is pending, held, or
 * that the run stopped in: tasks at the end of a held one, and tasks after every task that has
 * started. Validates EVERY candidate extension (including read-only base-branch authority and
 * runtime eligibility) atomically before changing any run state, punch-list copy, or digest.
 */
export function extendRuns(state: RunState, store: RunStore, root: string, config: RepositoryConfig): string | null {
    const git = new Git(root);
    const extensions: { run: PunchListRun; occurrence: number; running: PunchList; runningText: string; changed: PunchList; text: string; added: TaskRun[]; before: (string | null)[] }[] = [];

    for (const [index, run] of state.punchLists.entries()) {
        if (run.status !== 'pending' && run.status !== 'held' && run.status !== 'running') continue;
        if (!existsSync(run.file)) continue;

        const text = readFileSync(run.file, 'utf8');

        if (createHash('sha256').update(text).digest('hex') === run.digest) continue;

        const refuse = (why: string): string => `${run.file} changed since the run started, and lad resume changed nothing: ${why}. The runner takes only new tasks that come after every task that has started.`;
        const running = runningText(run, store.directory, git, root);

        if (running === null) return refuse('the punch list as the run started is not in the run\'s state or in git, so the change can\'t be compared with it');

        const repoQualifications = loadRepositoryQualifications(root);
        const endpointCtx = {
            ...(config.openWeights === undefined ? {} : { openWeights: config.openWeights }),
            ...(Object.keys(repoQualifications).length === 0 ? {} : { qualifications: repoQualifications }),
        };
        const report = validatePunchListText(text, { repositoryRoot: root, defaultProfile: config.defaultProfile, repository: config.settings, ...endpointCtx });

        if (report.punchList === null || !isRunnable(report)) {
            return refuse(`it isn't ready to run:\n${report.findings.map((finding) => `  ${finding.severity} ${finding.where}: ${finding.message}`).join('\n')}`);
        }

        const runningList = JSON.parse(running) as PunchList;
        const authorityError = extensionAuthorityProblem(run, runningList, report.punchList);

        if (authorityError !== null) return refuse(authorityError);

        const started = new Set(run.tasks.filter(hasBegun).map((task) => task.id));
        const added = addedTasks(runningList, report.punchList, started);

        if ('problem' in added) return refuse(added.problem);

        const addedRuns = added.tasks.map((task) => newTaskRun(task.id, taskSettings(report.punchList!, task, {}, config.settings, endpointCtx)));

        for (const [taskIndex, taskRun] of addedRuns.entries()) {
            const rawProfile = findProfile(taskRun.profile);
            const taskDef = added.tasks[taskIndex]!;
            let problem: string | null = null;

            if (rawProfile === undefined) {
                problem = `profile "${taskRun.profile}" is unknown`;
            } else if (rawProfile.runtime === 'endpoint') {
                const bound = resolveEndpointProfile(rawProfile, config.openWeights, repoQualifications);

                problem = bound.ok ? roleEligibilityProblem(bound.profile, taskDef.allowed) : bound.reason;
            } else {
                problem = roleEligibilityProblem(rawProfile, taskDef.allowed);
            }

            if (problem !== null) return refuse(`${taskRun.id}: ${problem}`);
        }

        // AU-33: Validate the full effective vendor graph against live task profiles BEFORE mutating anything.
        const vendorProblem = effectiveVendorGraphProblem(report.punchList, [...run.tasks, ...addedRuns], { defaultProfile: config.defaultProfile, repository: config.settings });

        if (vendorProblem !== null) return refuse(vendorProblem);

        // AU-34: Do NOT mutate live `run.occurrence` during the validation loop.
        extensions.push({ run, occurrence: run.occurrence ?? index, running: runningList, runningText: running, changed: report.punchList, text, before: added.before, added: addedRuns });
    }

    // AU-34: Stage immutable digest-addressed copies first, persist complete `state.json` atomically,
    // and only update mutable convenience copies + emit events AFTER state is durable on disk.
    for (const entry of extensions) {
        stagePunchListCopy(store.directory, entry.run.id, entry.text, entry.occurrence);
    }

    for (const { run, occurrence, running, runningText: priorText, changed, text, added, before } of extensions) {
        run.occurrence = occurrence;
        extendRun(run, text, added, before, { running, runningText: priorText, changed, storeDirectory: store.directory });
    }

    if (extensions.length > 0) {
        if (extensions.some((entry) => entry.run.status === 'running')) {
            state.status = 'running';
            state.reason = null;
        }
        store.save(state);

        for (const { run, occurrence, text, added } of extensions) {
            savePunchListCopy(store.directory, run.id, text, occurrence);
            store.event({ type: 'punchList.extended', occurrence, punchList: run.id, tasks: added.map((task) => task.id) });
            process.stdout.write(`${run.id}: added ${added.map((task) => task.id).join(', ')}; the run continues on ${run.branch}.\n`);
        }
    }

    return null;
}

/**
 * lad extend: gives the latest run the tasks that a file adds to one of its punch lists, and starts nothing. The file
 * is a new version of the punch list, anywhere on disk: the run takes it as its own copy and reads that copy from
 * then on, so the repository does not change.
 *
 * Validates the complete extension atomically (including read-only base-branch authority, runtime eligibility,
 * and occurrence uniqueness) before mutating run state, copies, or digests.
 */
export function extendFromFile(root: string, path: string, options: { occurrence?: number } = {}): { exitCode: number; lines: string[] } {
    const refuse = (line: string): { exitCode: number; lines: string[] } => ({ exitCode: 1, lines: [`${line} Nothing changed.`] });

    if (path === '') return refuse('Name the file with the new version of the punch list: lad extend <punch-list.json>.');

    const lease = acquireRepositoryLease(root);

    if (lease === null) {
        const latest = RunStore.latest(root);
        const pid = latest?.runnerPid();

        return refuse(pid == null
            ? 'Another LAD process owns this repository now. Stop it first and wait until it has stopped.'
            : `Process ${pid} drives the run now. Stop the run first, with lad stop or the page's Stop button, and wait until it has stopped.`);
    }

    try {
        RunStore.recoverPendingActivations(root);
        const store = RunStore.latest(root);

        if (store === null) return refuse(`No runs for ${root}.`);

        const state = store.load();
        // PL-1 R-2: Persist lossless active-v1 continuation overlay under exclusive lease before resuming active sessions.
        state.punchLists.forEach((plRun, occ) => {
            for (const t of plRun.tasks) {
                if (t.status !== 'done' && t.sessionId !== null && (t.wireContract ?? 'v1') === 'v1') {
                    const overlay = createActiveV1ContinuationOverlay({
                        state,
                        occurrence: occ,
                        taskId: t.id,
                        store,
                        authorityVerified: plRun.authoritySnapshot !== undefined,
                        containmentVerified: true,
                    });

                    writeFileSync(join(store.directory, `v1-overlay.${occ}.${t.id}.json`), `${JSON.stringify(overlay, null, 2)}\n`);
                }
            }
        });
        const file = resolve(path);

        // Reconcile any interrupted publication under lease BEFORE checking done/held or admitting an extension (AU-15).
        if (state.punchLists.some((entry) => entry.publication != null)) {
            const configForReconcile = loadRepositoryConfig(root);
            const rec = reconcileSync(lease, { root, config: configForReconcile, store, git: new Git(root), print: () => undefined, interrupted: false, lease }, state);

            if (rec.recoveryHold !== null) return refuse(`Publication recovery hold: ${rec.recoveryHold}`);
        }

        if (isTerminalRunStatus(state.status)) return refuse(`Run ${state.runId} is ${state.status}.`);
        if (!existsSync(file)) return refuse(`${file} doesn't exist.`);

        const config = loadRepositoryConfig(root);
        const text = readFileSync(file, 'utf8');
        const report = validatePunchListText(text, { repositoryRoot: root, defaultProfile: config.defaultProfile, repository: config.settings });

        if (report.punchList === null || !isRunnable(report)) {
            return { exitCode: 1, lines: [`${file} isn't ready to run, and nothing changed:`, ...report.findings.map((finding) => `  ${finding.severity} ${finding.where}: ${finding.message}`)] };
        }

        const punchList = report.punchList;
        const indexedMatches = state.punchLists
            .map((entry, idx) => ({ entry, occ: entry.occurrence ?? idx }))
            .filter(({ entry }) => entry.id === punchList.id && !isTerminalPunchListStatus(entry.status));

        if (indexedMatches.length === 0) return refuse(`Run ${state.runId} has no punch list ${punchList.id} that is not finished.`);

        let chosen: { entry: PunchListRun; occ: number } | undefined;

        if (options.occurrence !== undefined) {
            chosen = indexedMatches.find((match) => match.occ === options.occurrence);

            if (chosen === undefined) {
                return refuse(`Run ${state.runId} has no unfinished occurrence ${options.occurrence} for punch list ${punchList.id}.`);
            }
        } else if (indexedMatches.length > 1) {
            return refuse(`Run ${state.runId} has ${indexedMatches.length} unfinished occurrences of ${punchList.id} (${indexedMatches.map((m) => m.occ).join(', ')}); pass --occurrence <index> to disambiguate.`);
        } else {
            chosen = indexedMatches[0]!;
        }

        const run = chosen.entry;
        const occurrence = chosen.occ;
        const running = runningText(run, store.directory, new Git(root), root);

        if (running === null) return refuse(`The punch list ${run.id} as the run started is not in the run's state or in git, so the new version can't be compared with it.`);

        const runningList = JSON.parse(running) as PunchList;
        const authorityError = extensionAuthorityProblem(run, runningList, punchList);

        if (authorityError !== null) return refuse(authorityError);

        const started = new Set(run.tasks.filter(hasBegun).map((task) => task.id));
        const added = addedTasks(runningList, punchList, started);

        if ('problem' in added) return refuse(`${file} is not the run's punch list with new tasks: ${added.problem}.`);

        const repoQualifications = loadRepositoryQualifications(root);
        const endpointCtx = {
            ...(config.openWeights === undefined ? {} : { openWeights: config.openWeights }),
            ...(Object.keys(repoQualifications).length === 0 ? {} : { qualifications: repoQualifications }),
        };
        const addedRuns = added.tasks.map((task) => newTaskRun(task.id, taskSettings(punchList, task, {}, config.settings, endpointCtx)));

        for (const [taskIndex, taskRun] of addedRuns.entries()) {
            const rawProfile = findProfile(taskRun.profile);
            const taskDef = added.tasks[taskIndex]!;
            let problem: string | null = null;

            if (rawProfile === undefined) {
                problem = `profile "${taskRun.profile}" is unknown`;
            } else if (rawProfile.runtime === 'endpoint') {
                const bound = resolveEndpointProfile(rawProfile, config.openWeights, repoQualifications);

                problem = bound.ok ? roleEligibilityProblem(bound.profile, taskDef.allowed) : bound.reason;
            } else {
                problem = roleEligibilityProblem(rawProfile, taskDef.allowed);
            }

            if (problem !== null) return refuse(`${taskRun.id}: ${problem}.`);
        }

        // AU-33: Validate the full effective vendor graph against live task profiles BEFORE mutating anything.
        const vendorProblem = effectiveVendorGraphProblem(punchList, [...run.tasks, ...addedRuns], { defaultProfile: config.defaultProfile, repository: config.settings });

        if (vendorProblem !== null) return refuse(`${vendorProblem}.`);

        const held = run.status === 'held';

        // AU-34: Stage immutable digest-addressed copy BEFORE saving state so prior copy is never overwritten before state commits.
        const stagedCopy = stagePunchListCopy(store.directory, run.id, text, occurrence);

        run.occurrence = occurrence;
        extendRun(run, text, addedRuns, added.before, { running: runningList, runningText: running, changed: punchList, storeDirectory: store.directory });
        run.file = stagedCopy;

        // A held run has work again, so it is no longer held: it waits for lad resume, as a stopped run does.
        if (held && state.status === 'held') {
            state.status = 'stopped';
            state.reason = `${run.id} took new tasks; lad resume continues the run on ${run.branch}`;
        }

        store.save(state);
        savePunchListCopy(store.directory, run.id, text, occurrence);
        store.event({ type: 'punchList.extended', occurrence, punchList: run.id, tasks: added.tasks.map((task) => task.id), file: run.file });

        return {
            exitCode: 0,
            lines: [
                `${run.id}: added ${added.tasks.map((task, index) => `${task.id}${added.before[index] == null ? ' at the end' : ` before ${added.before[index]}`}`).join(', ')}.`,
                `The run now reads its own copy of the punch list: ${run.file}. The file in the repository is unchanged.`,
                'Continue the run with lad resume, or with the page.',
            ],
        };
    } finally {
        lease.release();
    }
}

/**
 * Resolves the active occurrence and task awaiting work or operator input, never letting an earlier
 * parked `held` occurrence (whose tasks are already `done`) shadow a later occurrence waiting in
 * `needs_input` or still executing tasks (AU-52).
 */
function current(state: RunState): { run: PunchListRun; task: TaskRun | undefined } | undefined {
    for (const run of state.punchLists) {
        if (isTerminalPunchListStatus(run.status)) continue;

        const waiting = run.tasks.find((entry) => entry.status === 'needs_input');

        if (waiting !== undefined) return { run, task: waiting };
    }

    for (const run of state.punchLists) {
        if (isTerminalPunchListStatus(run.status)) continue;

        const activeTask = run.tasks.find((entry) => entry.status !== 'done');

        if (activeTask !== undefined) return { run, task: activeTask };
    }

    const fallback = state.punchLists.find((entry) => !isTerminalPunchListStatus(entry.status));

    return fallback === undefined ? undefined : { run: fallback, task: fallback.tasks.find((entry) => entry.status !== 'done') };
}

function status(options: Options): number {
    const store = RunStore.latest(options.repo);

    if (store === null) {
        process.stdout.write(`No runs for ${options.repo}.\n`);

        return 0;
    }

    const state = store.load();
    const lines = [`Run ${state.runId}: ${state.status}`];
    const marks: Record<string, string> = { pending: '·', running: '▶', needs_input: '?', blocked: '■', failed: '✗', done: '✓' };

    if (state.reason !== null) lines.push(`  ${state.reason}`);

    for (const run of state.punchLists) {
        lines.push('', `● ${run.id}: ${run.status}, ${run.branch} from ${run.base}, after ${run.after}`);

        for (const task of run.tasks) {
            lines.push(`  ${marks[task.status] ?? '·'} ${task.id} on ${describeSettings(settingsOf(task))}: ${task.status}${task.turns > 0 ? `, ${task.turns} turns, ${task.rounds} repair rounds` : ''}`);

            for (const steer of task.steers ?? []) {
                lines.push(`      ✉ waits for the agent: ${steer.trim().split('\n').at(-1)}`);
            }

            for (const [index, question] of task.questions.entries()) {
                lines.push(`      ${index + 1}. ${question.question}`);
                if (question.options.length > 0) lines.push(`         options: ${question.options.map((option, choice) => (choice === question.recommended ? `${option} (recommended)` : option)).join(' | ')}`);
                if (question.recommendation !== null) lines.push(`         recommended: ${question.recommendation}`);
            }

            if (task.status !== 'done') {
                for (const failure of task.failures) lines.push(`      ✗ ${failure.split('\n').join('\n        ')}`);
            }
        }
    }

    lines.push('', `State: ${store.directory}`);
    process.stdout.write(`${lines.join('\n')}\n`);

    return 0;
}

/** A task's settings in one phrase, such as "anthropic-fable-5.2 at xhigh, subagents on anthropic-opus-5.5". */
export function describeSettings(settings: AgentSettings): string {
    const subagents = [
        ...(settings.subagentProfile === null ? [] : [`on ${settings.subagentProfile}`]),
        ...(settings.subagentEffort === null ? [] : [`at ${settings.subagentEffort}`]),
    ];

    return `${settings.profile} at ${settings.effort}${subagents.length === 0 ? '' : `, subagents ${subagents.join(' ')}`}`;
}

/**
 * Sends a request to the latest run. The process that drives the run handles it within two seconds.
 * When no process drives the run, the request is handled here, so lad status shows its effect at once;
 * a message for an agent then waits in its task until lad resume or lad answer starts a turn.
 */
export function submit(repo: string, request: InboxRequest): { exitCode: number; lines: string[] } {
    const store = RunStore.latest(repo);

    if (store === null) {
        return { exitCode: 1, lines: [`No runs for ${repo}.`] };
    }

    const before = store.load();

    if (isTerminalRunStatus(before.status)) {
        return { exitCode: 1, lines: [`Run ${before.runId} is ${before.status}.`] };
    }

    store.send(request);

    if (store.isDriven(repo)) {
        return { exitCode: 0, lines: ['Sent to the run. lad status and lad watch show what it did with the request.'] };
    }

    if (before.status === 'running') {
        // A runner from before the inbox existed records no process, and a crashed runner leaves this status behind.
        // In both cases this process must not change the state: a live runner would write its own copy over the change.
        return { exitCode: 0, lines: ['The run is marked as running, but no process is recorded for it. The request is saved. A runner that reads requests handles it; if the run crashed, lad resume continues the run and handles it.'] };
    }

    const lease = acquireRepositoryLease(repo);

    if (lease === null) {
        return { exitCode: 0, lines: ['Sent to the run. lad status and lad watch show what it did with the request.'] };
    }

    try {
        const lines: string[] = [];

        handleInbox(store.load(), { root: repo, config: loadRepositoryConfig(repo), store, git: new Git(repo), print: (line) => lines.push(line.trim()), interrupted: false, lease });

        if (request.kind !== 'set') {
            lines.push(request.kind === 'steer' ? 'No process drives the run now. lad resume sends the message to the agent.' : 'No process drives the run now, so there is nothing to stop.');
        }

        return { exitCode: lines.some((line) => line.startsWith('✗')) ? 1 : 0, lines };
    } finally {
        lease.release();
    }
}

function send(options: Options, request: InboxRequest): number {
    const outcome = submit(options.repo, request);

    (outcome.exitCode === 0 ? process.stdout : process.stderr).write(`${outcome.lines.join('\n')}\n`);

    return outcome.exitCode;
}

function steer(options: Options): number {
    const text = options.positional.join(' ').trim();

    if (text === '') {
        process.stderr.write('Give the message as text, as in lad steer "Keep the old column; add the new one beside it."\n');

        return 1;
    }

    return send(options, { kind: 'steer', text, now: options.now });
}

function set(options: Options): number {
    if (Object.keys(options.settings).length === 0) {
        process.stderr.write(`Name at least one setting.\n\n${settingsUsage}\n`);

        return 1;
    }

    return send(options, { kind: 'set', task: options.task ?? null, settings: options.settings });
}

/** The choices for each setting, so nobody has to remember an ID or a level. */
function profiles(): number {
    const lines = ['Profile                  Runs on   Efforts (first is the default)   Subagents can use'];

    for (const profile of allProfiles()) {
        const reason = unrunnableReason(profile);
        const abilities = runtimeAbilities[profile.runtime];

        lines.push([
            profile.id.padEnd(24),
            profile.runtime.padEnd(9),
            [profile.effort, ...profile.efforts.filter((effort) => effort !== profile.effort)].join(', ').padEnd(32),
            reason !== null ? `cannot run: ${reason}` : abilities.subagentModel ? subagentProfileIds(profile).join(', ') : 'the runtime chooses',
        ].join(' '));
    }

    lines.push('', 'A subagent effort of its own is possible on: ' + (Object.entries(runtimeAbilities).filter(([, abilities]) => abilities.subagentEffort).map(([runtime]) => runtime).join(', ') || 'no runtime; subagents take the main agent\'s effort'));
    process.stdout.write(`${lines.join('\n')}\n`);

    return 0;
}

async function answer(options: Options): Promise<number> {
    const lease = acquireRepositoryLease(options.repo);

    if (lease === null) {
        const pid = RunStore.latest(options.repo)?.runnerPid();

        process.stderr.write(pid == null ? 'Another LAD process holds this repository now.\n' : `Process ${pid} drives the run now.\n`);

        return 1;
    }

    try {
        RunStore.recoverPendingActivations(options.repo);
        const store = RunStore.latest(options.repo);
        const state = store?.load();
        const active = state === undefined ? undefined : current(state);
        const activeRun = active?.run;
        const task = active?.task;
        const text = options.positional.join(' ').trim();

        if (store === null || state === undefined || state.status !== 'needs_input' || activeRun === undefined || task === undefined || task.status !== 'needs_input') {
            process.stderr.write('Nothing is waiting for an answer.\n');

            return 1;
        }

        if (turnProblems(state).length > 0) {
            process.stderr.write(`lad answer can't continue the run from here, and it changed nothing:\n${turnProblems(state).map((problem) => `- ${problem}`).join('\n')}\n`);

            return 1;
        }

        if (text === '') {
            process.stderr.write('Give your answer as text, as in lad answer "Editors publish; authors only draft."\n');

            return 1;
        }

        if (task.runnerQuestion && /^approve\b/i.test(text)) {
            task.approvedPackages.push(...task.pendingApproval);
            task.reverify = true;
        } else {
            task.nextMessage = answerMessage(task.questions.map((question) => question.question), text, task.runnerQuestion);

            if (!task.runnerQuestion) {
                task.answers = [...(task.answers ?? []), { questions: task.questions.map((question) => question.question), answer: text }];
            }
        }

        const occurrence = activeRun.occurrence ?? Math.max(0, state.punchLists.indexOf(activeRun));

        store.event({ type: 'answered', occurrence, punchList: activeRun.id, task: task.id, answer: text, approved: task.reverify ? task.pendingApproval : [] });
        task.pendingApproval = [];
        task.questions = [];
        task.status = 'running';
        store.save(state);

        return exitCode(await drive(state, context(options.repo, loadRepositoryConfig(options.repo), store, lease)));
    } finally {
        lease.release();
    }
}

async function resume(options: Options): Promise<number> {
    const lease = acquireRepositoryLease(options.repo);

    if (lease === null) {
        const pid = RunStore.latest(options.repo)?.runnerPid();

        process.stderr.write(pid == null
            ? 'Another LAD process holds this repository now, so there is nothing to resume.\n'
            : `Process ${pid} drives the run now, so there is nothing to resume. lad steer sends its agent a message, and lad stop stops it before its next turn.\n`);

        return 1;
    }

    try {
        RunStore.recoverPendingActivations(options.repo);
        const store = RunStore.latest(options.repo);

        if (store === null) {
            process.stderr.write(`No runs for ${options.repo}.\n`);

            return 1;
        }

        const state = store.load();
        // PL-1 R-2: Persist lossless active-v1 continuation overlay under exclusive lease before resuming active sessions.
        state.punchLists.forEach((plRun, occ) => {
            for (const t of plRun.tasks) {
                if (t.status !== 'done' && t.sessionId !== null && (t.wireContract ?? 'v1') === 'v1') {
                    const overlay = createActiveV1ContinuationOverlay({
                        state,
                        occurrence: occ,
                        taskId: t.id,
                        store,
                        authorityVerified: plRun.authoritySnapshot !== undefined,
                        containmentVerified: true,
                    });

                    writeFileSync(join(store.directory, `v1-overlay.${occ}.${t.id}.json`), `${JSON.stringify(overlay, null, 2)}\n`);
                }
            }
        });
        const wasAlreadyPaused = state.status === 'paused';
        const pendingFinalizationBeforeReconcile = new Set(
            state.punchLists
                .map((entry, idx) => (
                    entry.status !== 'merged' && entry.status !== 'done'
                        ? idx
                        : (entry.status === 'merged' && entry.publication?.phase === 'published' && entry.publication.cleanupDone !== true ? idx : -1)
                ))
                .filter((idx) => idx >= 0),
        );
        const config = loadRepositoryConfig(options.repo);
        const runContext = context(options.repo, config, store, lease);

        // Always reconcile under lease BEFORE done checks, extensions, or held-branch selection (AU-15).
        const recovery = await reconcile(lease, runContext, state);

        if (recovery.recoveryHold !== null) {
            process.stderr.write(`Publication recovery hold: ${recovery.recoveryHold}\n`);

            return 2;
        }

        const finalizedDuringReconcile = state.punchLists.some(
            (entry, idx) => pendingFinalizationBeforeReconcile.has(idx) && entry.status === 'merged' && entry.publication?.phase === 'published',
        );

        // Preserve a newly recovered `after: pause` until the operator explicitly invokes lad resume again (AU-22).
        if (!wasAlreadyPaused && state.status === 'paused' && state.punchLists.some((entry) => entry.status === 'merged' && entry.after === 'pause' && entry.pausePending === true)) {
            process.stdout.write(`${state.reason ?? 'Paused after recovered publication; run lad resume to continue.'}\n`);

            return 2;
        }

        if (state.status === 'abandoned') {
            process.stderr.write(`Run ${state.runId} was abandoned; start a new run with lad run.\n`);

            return 1;
        }

        if (state.status === 'done') {
            // AU-23: Resolve submitted disposition requestIds BEFORE early `done` return so CLI replays
            // return recorded receipts and conflicting requestIds fail with conflict!
            if (options.merge && options.dispositions !== undefined) {
                const file = resolve(options.dispositions);

                if (!existsSync(file)) {
                    process.stderr.write(`${file} doesn't exist.\n`);

                    return 1;
                }

                let reply: GroupReply;

                try {
                    reply = JSON.parse(readFileSync(file, 'utf8')) as GroupReply;
                } catch (error) {
                    process.stderr.write(`Could not parse ${file}: ${(error as Error).message}\n`);

                    return 1;
                }

                const replay = await mergeHeldBranchDetailed(state, runContext, options.deleteBranch, options.skipRest, { reply });

                if (replay.outcome === 'published' || replay.outcome === 'external') {
                    process.stdout.write(`Disposition ${replay.replyReceipt?.requestId ?? reply.requestId} already applied (run ${state.runId} is done).\n`);

                    return 0;
                }

                process.stderr.write(`${replay.message ?? `Run ${state.runId} is already done.`}\n`);

                return 1;
            }

            process.stdout.write(`Run ${state.runId} is done.\n`);

            return 0;
        }

        if (state.status === 'needs_input') {
            process.stderr.write('The run is waiting for an answer: see lad status, then lad answer.\n');

            return 1;
        }

        if (turnProblems(state).length > 0) {
            process.stderr.write(`lad resume can't continue the run from here, and it changed nothing:\n${turnProblems(state).map((problem) => `- ${problem}`).join('\n')}\n`);

            return 1;
        }

        const extension = extendRuns(state, store, options.repo, config);

        if (extension !== null) {
            process.stderr.write(`${extension}\n`);

            return 1;
        }

        if ((options.deleteBranch || options.skipRest || options.dispositions !== undefined) && !options.merge) {
            process.stderr.write('--delete-branch, --skip-rest, and --dispositions go with --merge.\n');

            return 1;
        }

        if (options.merge) {
            const hasRemainingMergeTarget = options.skipRest
                ? state.punchLists.some((entry) => entry.status === 'running' || (entry.status === 'held' && entry.pendingCritical != null && (entry.publication?.skip?.length ?? 0) > 0))
                : state.punchLists.some((entry) => entry.status === 'held');
            const alreadyPublishedAwaitingQueueAdvance = state.status === 'held'
                && !hasRemainingMergeTarget
                && state.punchLists.some((entry) => entry.status === 'merged' && entry.publication?.phase === 'published');

            if (!((finalizedDuringReconcile || alreadyPublishedAwaitingQueueAdvance) && options.dispositions === undefined && !hasRemainingMergeTarget)) {
                let reply: GroupReply | null = null;

                if (options.dispositions !== undefined) {
                    const file = resolve(options.dispositions);

                    if (!existsSync(file)) {
                        process.stderr.write(`${file} doesn't exist.\n`);

                        return 1;
                    }

                    try {
                        reply = JSON.parse(readFileSync(file, 'utf8')) as GroupReply;
                    } catch (error) {
                        process.stderr.write(`Could not parse ${file}: ${(error as Error).message}\n`);

                        return 1;
                    }
                }

                const merged = await mergeHeldBranchDetailed(state, runContext, options.deleteBranch, options.skipRest, { reply });

                if (merged.outcome === 'repair-requested') {
                    process.stdout.write(`${merged.message ?? 'Queued bounded repair for Fix selections.'}\n`);

                    return 2;
                }

                if (merged.outcome !== 'published' && merged.outcome !== 'external') {
                    process.stderr.write(`${merged.message ?? 'Could not merge branch.'}\n`);

                    return 1;
                }
            }

            store.event({ type: 'resumed', note: null });

            return exitCode(await drive(state, runContext));
        }

        // Explicit `lad resume` consumes an already-observed `after: pause` so subsequent queued punch lists run (AU-22).
        if (wasAlreadyPaused && state.status === 'paused') {
            for (const entry of state.punchLists) {
                if (entry.status === 'merged' && entry.after === 'pause') {
                    entry.pausePending = false;
                }
            }

            state.status = 'running';
            state.reason = null;
        }

        const task = current(state)?.task;

        if (task !== undefined && task.status !== 'pending') {
            if (task.sessionId === null && new Git(options.repo).dirtyPaths().length > 0) {
                process.stderr.write(`The tree has uncommitted changes and ${task.id} has no session to resume. Keep or discard them yourself, then run lad resume; the runner never discards changes.\n`);

                return 1;
            }

            if (task.status === 'failed' && task.nextMessage === null && task.failures.length > 0) {
                task.rounds = 1;
                // The task used up its rounds on these failures, so each kind of check here failed more than once.
                task.nextMessage = repairMessage(task.failures, task.rounds, repeatedFailureKinds(task.failures, task.failures, config.gate));
            }

            if (task.sessionId !== null && task.nextMessage === null && !task.reverify) task.nextMessage = resumeMessage(options.message ?? null);
            else if (options.message !== undefined) task.nextMessage = `${task.nextMessage ?? ''}\n${resumeMessage(options.message)}`;

            task.status = 'running';
        }

        store.event({ type: 'resumed', note: options.message ?? null });
        store.save(state);

        return exitCode(await drive(state, runContext));
    } finally {
        lease.release();
    }
}

/**
 * Runs a closing audit on each case of a bench file and reports which known defects it found. The repository moves to
 * each case's last commit for its audit, so no run may be running, and the tree must be clean.
 */
async function bench(options: Options): Promise<number> {
    const root = options.repo;
    let lease: RepositoryLease;

    try {
        lease = requireRepositoryLease(root);
    } catch (error) {
        process.stderr.write(`lad bench can't start:\n- ${(error as Error).message}\n`);

        return 1;
    }

    try {
        const git = new Git(root);
        const [file] = options.positional;

        if (!git.isRepository()) {
            process.stderr.write(`${root} isn't a git repository.\n`);

            return 1;
        }

        if (file === undefined) {
            process.stderr.write('Name a bench file.\n');

            return 1;
        }

        const { bench: document, problems } = readBenchFile(resolve(file));

        if (document === null || problems.length > 0) {
            process.stderr.write(`lad bench can't read ${file}:\n${problems.map((problem) => `- ${problem}`).join('\n')}\n`);

            return 1;
        }

        const unknown = options.cases.filter((id) => !document.cases.some((entry) => entry.id === id));
        const cases = options.cases.length === 0 ? document.cases : document.cases.filter((entry) => options.cases.includes(entry.id));
        const config = loadRepositoryConfig(root);
        const repoQualifications = loadRepositoryQualifications(root);
        const settings = resolveSettings([options.settings, config.settings, { profile: config.defaultProfile }], {
            ...(config.openWeights === undefined ? {} : { openWeights: config.openWeights }),
            ...(Object.keys(repoQualifications).length === 0 ? {} : { qualifications: repoQualifications }),
        });
        const rawProfile = findProfile(settings.profile);
        let profile = rawProfile;
        let profileReason: string | null = null;

        if (rawProfile !== undefined && rawProfile.runtime === 'endpoint') {
            const bound = resolveEndpointProfile(rawProfile, config.openWeights, repoQualifications);

            if (!bound.ok) {
                profileReason = bound.reason;
            } else {
                profile = bound.profile;
                profileReason = unrunnableReason(bound.profile);
            }
        } else if (rawProfile !== undefined) {
            profileReason = unrunnableReason(rawProfile);
        }

        const issues = [
            ...unknown.map((id) => `the bench file has no case ${id}`),
            ...settingsProblems(settings, {
                ...(config.openWeights === undefined ? {} : { openWeights: config.openWeights }),
                ...(Object.keys(repoQualifications).length === 0 ? {} : { qualifications: repoQualifications }),
            }),
            ...(profileReason === null ? [] : [profileReason]),
        ];
        if (git.currentBranch() === '') issues.push(`${root} has no branch checked out; lad bench returns to the branch after each case`);
        if (git.dirtyPaths().length > 0) issues.push(`the working tree in ${root} isn't clean`);

        const checked = profile === undefined ? { problems: [], programs: {} } : preflight(new Set([profile.runtime]));

        issues.push(...checked.problems);

        if (issues.length > 0) {
            process.stderr.write(`lad bench can't start:\n${issues.map((issue) => `- ${issue}`).join('\n')}\n`);

            return 1;
        }

        const endpointScopeFactory = config.openWeights == null
            ? undefined
            : createDefaultEndpointScopeFactory({
                runId: 'bench',
                openWeights: config.openWeights,
                workspaceRoot: root,
            });
        const base: Omit<RunContext, 'store' | 'git'> = {
            root,
            config,
            print: (line) => process.stdout.write(`${line}\n`),
            interrupted: false,
            ...(Object.keys(repoQualifications).length === 0 ? {} : { endpointQualifications: repoQualifications }),
            ...(endpointScopeFactory === undefined ? {} : { endpointScopeFactory }),
            lease,
        };
        const scores: CaseScore[] = [];

        process.once('SIGINT', () => {
            base.interrupted = true;
            process.stdout.write('\nStopping after the current turn. Press Ctrl-C again to quit now.\n');
            process.once('SIGINT', () => process.exit(130));
        });

        for (const entry of cases) {
            scores.push(await runBenchCase(entry, settings, base, checked.programs));

            if (base.interrupted) break;
        }

        const report = renderBench(scores);
        const folder = join(repositoryStateDirectory(root), 'bench');
        const path = join(folder, `${newRunId()}-report.md`);

        mkdirSync(folder, { recursive: true });
        writeFileSync(path, report);
        process.stdout.write(`\n${report}\nSaved to ${path}\n`);

        return scores.length === cases.length && scores.every((score) => score.outcome === 'done') ? 0 : 1;
    } finally {
        lease.release();
    }
}

function report(options: Options): number {
    const store = options.runId === undefined ? RunStore.latest(options.repo) : RunStore.find(options.repo, options.runId);

    if (store === null) {
        process.stderr.write(options.runId === undefined ? `No runs for ${options.repo}.\n` : `No run ${options.runId} for ${options.repo}.\n`);

        return 1;
    }

    const config = loadRepositoryConfig(options.repo);
    // Four earlier runs and this one: a file no task read in five runs is a candidate for removal.
    const git = new Git(options.repo);
    const card = buildScorecard(store.load(), store.events(), config.gate, config.requirementTests !== null, { files: guidanceFiles(), earlier: store.earlier(4) }, {
        storeDirectory: store.directory,
        repositoryRoot: options.repo,
        commits: (start, end) => {
            try {
                return git.commitsSince(start, end);
            } catch {
                return [];
            }
        },
    });
    const path = store.writeScorecard(card);

    process.stdout.write(options.json ? `${JSON.stringify(card, null, 2)}\n` : `${renderScorecard(card)}\nSaved to ${path}\n`);

    return 0;
}

export interface AbandonableBranchInfo {
    occurrence: number;
    punchListId: string;
    branch: string;
    base: string;
    tipOid: string;
    unmergedCommits: number;
}

export interface AbandonOptions {
    reason?: string;
    /**
     * When true (default), frees unfinished topic branches so the punch list can be re-run cleanly:
     * branches with 0 unmerged commits are deleted, and branches with unmerged commits are atomically
     * archived under `refs/lad/abandoned/<runId>/...` before releasing `refs/heads/<branch>`.
     * When false, local topic branches are left untouched.
     */
    freeBranches?: boolean;
    /** Explicit run ID to abandon (optional; required when retiring a tracked run whose state directory is missing/offline). */
    runId?: string;
    /** Actor recorded in events.jsonl (`cli` or `watch-operator`). */
    actor?: string;
}

export interface AbandonOutcome {
    exitCode: number;
    ok: boolean;
    lines: string[];
    runId?: string;
    archivedRefs?: { branch: string; ref: string; tipOid: string; unmergedCommits: number }[];
    deletedBranches?: string[];
    keptBranches?: string[];
}

function realOrResolvedPath(target: string): string {
    try {
        return realpathSync(target);
    } catch {
        return resolve(target);
    }
}

function safeAbandonedRefSegment(branch: string): string {
    const cleaned = branch
        .replace(/[^A-Za-z0-9._/-]/g, '_')
        .replace(/\/+/g, '/')
        .replace(/\.\.+/g, '.')
        .replace(/^[/.\-]+|[/.\-]+$/g, '')
        .replace(/\.lock(?=\/|$)/g, '_lock');

    return cleaned === '' ? 'branch' : cleaned;
}

/**
 * Inspects local topic branches owned by unfinished punch lists of `state` that still exist in Git,
 * reporting how many commits each branch has ahead of its base branch. Read-only.
 */
export function abandonableBranches(root: string, state: RunState): AbandonableBranchInfo[] {
    const git = new Git(root);

    if (!git.isRepository()) return [];

    const seen = new Set<string>();
    const result: AbandonableBranchInfo[] = [];

    for (let idx = 0; idx < state.punchLists.length; idx += 1) {
        const entry = state.punchLists[idx]!;

        if (isTerminalPunchListStatus(entry.status)) continue;
        if (entry.branch === entry.base || entry.branch === 'main' || entry.branch === 'master') continue;
        if (seen.has(entry.branch)) continue;

        const fullRef = `refs/heads/${entry.branch}`;

        if (!git.isDirectLocalBranch(fullRef)) continue;

        const tipOid = git.resolveExactRef(fullRef);

        if (tipOid === null) continue;

        seen.add(entry.branch);

        let unmergedCommits = 0;

        if (git.branchExists(entry.base)) {
            if (!git.isAncestor(tipOid, entry.base)) {
                try {
                    unmergedCommits = git.commitsSince(entry.base, tipOid).length;
                } catch {
                    unmergedCommits = 1;
                }
            }
        } else {
            unmergedCommits = 1;
        }

        result.push({
            occurrence: entry.occurrence ?? idx,
            punchListId: entry.id,
            branch: entry.branch,
            base: entry.base,
            tipOid,
            unmergedCommits,
        });
    }

    return result;
}

/**
 * Retires an unfinished, non-running LAD Stack run cleanly under the exclusive repository lease.
 * Preserves already-merged punch lists, reconciles any interrupted publication first, cleans up
 * controller-owned worktrees and unpublished artifacts, optionally frees unfinished topic branches
 * losslessly (deleting empty ones and atomically archiving unmerged ones under `refs/lad/abandoned/`),
 * and transitions the run to terminal status `abandoned` across `state.json` and `.git/lad/active-run.json`.
 */
export function abandonRun(root: string, options: AbandonOptions = {}): AbandonOutcome {
    const resolvedRoot = resolve(root);
    const fail = (line: string): AbandonOutcome => ({ exitCode: 1, ok: false, lines: [line] });
    const lease = acquireRepositoryLease(resolvedRoot);

    if (lease === null) {
        const pid = RunStore.latest(resolvedRoot)?.runnerPid();

        return fail(pid == null
            ? 'Another LAD process holds this repository now. Stop it first and wait until it has stopped.'
            : `Process ${pid} drives the run now. Stop it first with lad stop or the page's Stop button, and wait until it has stopped.`);
    }

    try {
        RunStore.recoverPendingActivations(resolvedRoot);

        const unfinished = RunStore.unfinished(resolvedRoot);
        let target: { store: RunStore; state: RunState } | undefined;

        if (options.runId !== undefined) {
            target = unfinished.find((entry) => entry.state.runId === options.runId);

            if (target === undefined) {
                const existing = RunStore.find(resolvedRoot, options.runId);

                if (existing !== null) {
                    const existingState = existing.load();

                    if (isTerminalRunStatus(existingState.status)) {
                        return fail(`Run ${options.runId} is already ${existingState.status}.`);
                    }
                }

                return fail(`No unfinished run ${options.runId} for ${resolvedRoot}.`);
            }
        } else {
            if (unfinished.length === 0) {
                const latest = RunStore.latest(resolvedRoot);

                if (latest === null) return fail(`No runs for ${resolvedRoot}.`);

                const latestState = latest.load();

                return fail(`Run ${latestState.runId} is already ${latestState.status}; nothing to abandon.`);
            }

            target = unfinished[0]!;
        }

        const stateFile = join(target.store.directory, 'state.json');

        if (!existsSync(stateFile)) {
            if (options.runId !== target.state.runId) {
                return fail(
                    `Run ${target.state.runId} is tracked as ${target.state.status}, but its state directory (${target.store.directory}) is missing or offline. Reconnect it, or retire its pointer explicitly with: lad abandon --run ${target.state.runId}`,
                );
            }

            RunStore.retireMissingTrackedRun(resolvedRoot, target.state.runId, target.store.baseDirectory);

            return {
                exitCode: 0,
                ok: true,
                runId: target.state.runId,
                lines: [
                    `Retired missing run ${target.state.runId} from the repository pointer.`,
                    'You can now start a fresh run.',
                ],
            };
        }

        const store = target.store;
        const state = store.load();

        if (isTerminalRunStatus(state.status)) {
            return fail(`Run ${state.runId} is already ${state.status}.`);
        }

        const git = new Git(resolvedRoot);
        const hasRepo = git.isRepository();

        // AU-15: Reconcile any interrupted publication under lease BEFORE retiring the run so an
        // already-installed base update is never misclassified as abandoned!
        if (hasRepo && state.punchLists.some((entry) => entry.publication != null) && hasRepositoryConfig(resolvedRoot)) {
            const config = loadRepositoryConfig(resolvedRoot);
            const rec = reconcileSync(
                lease,
                { root: resolvedRoot, config, store, git, print: () => undefined, interrupted: false, lease },
                state,
            );

            if (rec.recoveryHold !== null) {
                return fail(`Publication recovery hold: ${rec.recoveryHold}. Resolve recovery before abandoning.`);
            }

            if (isTerminalRunStatus(state.status)) {
                return fail(`Run ${state.runId} finished during publication recovery (${state.status}).`);
            }
        }

        const freeBranches = options.freeBranches ?? true;
        const unfinishedLists = state.punchLists
            .map((entry, idx) => ({ entry, occ: entry.occurrence ?? idx }))
            .filter(({ entry }) => !isTerminalPunchListStatus(entry.status));
        const resolvedRootReal = realOrResolvedPath(resolvedRoot);
        const resolvedStoreReal = realOrResolvedPath(store.directory);
        const branchInfos = hasRepo ? abandonableBranches(resolvedRoot, state) : [];
        const branchInfoByName = new Map(branchInfos.map((info) => [info.branch, info]));

        // Pre-flight all working-tree and foreign-worktree checks BEFORE mutating state or git refs.
        if (hasRepo && freeBranches && branchInfos.length > 0) {
            const allWorktrees = git.worktrees();

            for (const info of branchInfos) {
                const fullRef = `refs/heads/${info.branch}`;

                for (const wt of allWorktrees) {
                    if (wt.branch !== fullRef) continue;

                    const wtReal = realOrResolvedPath(wt.path);

                    if (wtReal === resolvedStoreReal || wtReal.startsWith(`${resolvedStoreReal}${sep}`)) {
                        continue;
                    }

                    if (wtReal === resolvedRootReal) {
                        const inProgress = git.inProgressOperation();

                        if (inProgress !== null) {
                            return fail(`Cannot free branch ${info.branch}: ${resolvedRoot} has an in-progress git operation (${inProgress}). Resolve it first, or abandon with --keep-branch.`);
                        }

                        const dirty = git.dirtyPaths();

                        if (dirty.length > 0) {
                            return fail(`Cannot free branch ${info.branch}: the working tree has uncommitted changes (${dirtyPathsText(dirty)}). Commit or stash them, or abandon with --keep-branch.`);
                        }

                        if (!git.branchExists(info.base)) {
                            return fail(`Cannot free branch ${info.branch}: base branch ${info.base} does not exist to switch back to. Abandon with --keep-branch instead.`);
                        }
                    } else {
                        return fail(`Cannot free branch ${info.branch}: it is checked out in another worktree (${wt.path}). Switch that worktree away, or abandon with --keep-branch.`);
                    }
                }
            }
        }

        const savedPatches: string[] = [];

        // Clean up controller-owned temporary artifacts for unfinished punch lists.
        if (hasRepo) {
            const controllerWorktreePaths = new Set<string>();

            for (const { entry, occ } of unfinishedLists) {
                if (entry.publication != null && entry.publication.phase !== 'published' && entry.publication.phase !== 'external') {
                    cleanupUnpublishedArtifacts(git, resolvedRoot, store.directory, entry.publication);
                    entry.publication = null;
                }

                for (const task of entry.tasks) {
                    const wtPath = task.turnWorktree?.path;

                    if (wtPath !== undefined && wtPath !== null && wtPath !== '') {
                        const wtReal = realOrResolvedPath(wtPath);

                        if (wtReal.startsWith(`${resolvedStoreReal}${sep}`)) {
                            controllerWorktreePaths.add(wtPath);

                            if (existsSync(wtPath)) {
                                try {
                                    const wtGit = new Git(wtPath);
                                    const wtDirty = wtGit.dirtyPaths();

                                    if (wtDirty.length > 0) {
                                        const diff = spawnSync('git', ['diff', 'HEAD'], { cwd: wtPath, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
                                        const patchPath = join(store.directory, `abandoned-occ-${occ}-${task.id}.patch`);
                                        const header = `# Uncommitted files in controller turn worktree ${wtPath}:\n${wtDirty.map((line) => `# ${line}`).join('\n')}\n\n`;

                                        writeFileSync(patchPath, `${header}${diff.stdout ?? ''}`);
                                        savedPatches.push(patchPath);
                                    }
                                } catch {
                                    // Best effort forensic capture before releasing locked turn worktree.
                                }
                            }

                            git.removeLockedWorktree(wtPath);
                            rmSync(wtPath, { recursive: true, force: true });
                            task.turnWorktree = null;
                        }
                    }
                }

                entry.pendingCritical = null;
                entry.recoveryHold = null;
            }

            // Sweep any remaining controller-owned worktrees under this run's store directory.
            for (const wt of git.worktrees()) {
                const wtReal = realOrResolvedPath(wt.path);

                if (wtReal.startsWith(`${resolvedStoreReal}${sep}`) && !controllerWorktreePaths.has(wt.path)) {
                    git.removeLockedWorktree(wt.path);
                    rmSync(wt.path, { recursive: true, force: true });
                }
            }
        } else {
            for (const { entry } of unfinishedLists) {
                entry.pendingCritical = null;
                entry.recoveryHold = null;
            }
        }

        const at = new Date().toISOString();
        const archivedRefs: { branch: string; ref: string; tipOid: string; unmergedCommits: number }[] = [];
        const deletedBranches: string[] = [];
        const keptBranches: string[] = [];
        const warnings: string[] = [];
        const handledBranches = new Map<string, NonNullable<PunchListRun['abandoned']>>();

        for (const { entry, occ } of unfinishedLists) {
            const info = branchInfoByName.get(entry.branch);

            if (info === undefined) {
                entry.abandoned = { at, branchAction: 'none', archivedRef: null, tipOid: null, unmergedCommits: 0 };
            } else if (handledBranches.has(entry.branch)) {
                entry.abandoned = handledBranches.get(entry.branch)!;
            } else if (!freeBranches) {
                keptBranches.push(entry.branch);
                const record: NonNullable<PunchListRun['abandoned']> = {
                    at,
                    branchAction: 'kept',
                    archivedRef: null,
                    tipOid: info.tipOid,
                    unmergedCommits: info.unmergedCommits,
                };

                handledBranches.set(entry.branch, record);
                entry.abandoned = record;
            } else {
                if (git.currentBranch() === entry.branch) {
                    git.switchTo(entry.base);
                }

                const fullRef = `refs/heads/${entry.branch}`;

                if (info.unmergedCommits === 0 && git.branchExists(entry.base) && git.isAncestor(info.tipOid, entry.base)) {
                    let removed = false;

                    if (git.isAncestor(info.tipOid, 'HEAD')) {
                        try {
                            git.deleteMergedBranch(entry.branch);
                            removed = true;
                        } catch (error) {
                            warnings.push(`Could not delete empty branch ${entry.branch} (${(error as Error).message}); kept local branch.`);
                        }
                    } else {
                        const tx = git.updateRefsTransaction([`delete ${fullRef} ${info.tipOid}`]);

                        if (tx.ok) {
                            removed = true;
                        } else {
                            warnings.push(`Could not delete empty branch ${entry.branch} (${tx.stderr}); kept local branch.`);
                        }
                    }

                    const record: NonNullable<PunchListRun['abandoned']> = removed
                        ? { at, branchAction: 'deleted', archivedRef: null, tipOid: info.tipOid, unmergedCommits: 0 }
                        : { at, branchAction: 'kept', archivedRef: null, tipOid: info.tipOid, unmergedCommits: 0 };

                    if (removed) deletedBranches.push(entry.branch);
                    else keptBranches.push(entry.branch);
                    handledBranches.set(entry.branch, record);
                    entry.abandoned = record;
                } else {
                    const archiveRef = `refs/lad/abandoned/${state.runId}/${occ}-${safeAbandonedRefSegment(entry.branch)}`;
                    const tx = git.updateRefsTransaction([
                        `update ${archiveRef} ${info.tipOid}`,
                        `delete ${fullRef} ${info.tipOid}`,
                    ]);

                    if (tx.ok) {
                        archivedRefs.push({
                            branch: entry.branch,
                            ref: archiveRef,
                            tipOid: info.tipOid,
                            unmergedCommits: info.unmergedCommits,
                        });
                        const record: NonNullable<PunchListRun['abandoned']> = {
                            at,
                            branchAction: 'archived',
                            archivedRef: archiveRef,
                            tipOid: info.tipOid,
                            unmergedCommits: info.unmergedCommits,
                        };

                        handledBranches.set(entry.branch, record);
                        entry.abandoned = record;
                    } else {
                        warnings.push(`Could not archive and free branch ${entry.branch} (${tx.stderr}); kept local branch.`);
                        keptBranches.push(entry.branch);
                        const record: NonNullable<PunchListRun['abandoned']> = {
                            at,
                            branchAction: 'kept',
                            archivedRef: null,
                            tipOid: info.tipOid,
                            unmergedCommits: info.unmergedCommits,
                        };

                        handledBranches.set(entry.branch, record);
                        entry.abandoned = record;
                    }
                }
            }

            entry.status = 'abandoned';
        }

        const trimmedReason = options.reason?.trim() ?? '';

        state.status = 'abandoned';
        state.reason = trimmedReason === '' ? 'Abandoned by operator.' : `Abandoned by operator: ${trimmedReason}`;
        state.abandonedAt = at;
        state.continuationPending = false;
        state.revision = (state.revision ?? 0) + 1;

        queuePendingEvents(state, [{
            eventId: `run:${state.runId}:abandoned`,
            type: 'run.abandoned',
            actor: options.actor ?? 'cli',
            reason: trimmedReason === '' ? null : trimmedReason,
            abandonedPunchLists: unfinishedLists.map(({ entry, occ }) => ({ occurrence: occ, id: entry.id, branch: entry.branch })),
            deletedBranches,
            archivedRefs,
            keptBranches,
        }]);

        store.save(state);
        flushPendingEvents(store, state);

        const lines: string[] = [
            `Abandoned run ${state.runId}${trimmedReason === '' ? '' : ` (${trimmedReason})`}.`,
        ];

        if (deletedBranches.length > 0) {
            lines.push(`Deleted empty branch${deletedBranches.length === 1 ? '' : 'es'}: ${deletedBranches.join(', ')}.`);
        }

        for (const archived of archivedRefs) {
            lines.push(`Archived ${archived.branch} (${archived.unmergedCommits} unmerged ${archived.unmergedCommits === 1 ? 'commit' : 'commits'}) to ${archived.ref} — restore anytime with: git switch -c ${archived.branch} ${archived.ref}`);
        }

        if (keptBranches.length > 0) {
            lines.push(`Kept local branch${keptBranches.length === 1 ? '' : 'es'}: ${keptBranches.join(', ')}.`);
        }

        for (const patch of savedPatches) {
            lines.push(`Saved uncommitted controller worktree diff to ${patch}.`);
        }

        for (const warning of warnings) {
            lines.push(warning);
        }

        lines.push(`Run history remains in ${store.directory}. You can now start a fresh run.`);

        return {
            exitCode: 0,
            ok: true,
            runId: state.runId,
            archivedRefs,
            deletedBranches,
            keptBranches,
            lines,
        };
    } finally {
        lease.release();
    }
}

export async function runCommand(command: string, args: string[]): Promise<number> {
    const options = parseOptions(args);

    if (typeof options === 'string') {
        process.stderr.write(`${options}\n\nUsage:\n${runUsage}\n`);

        return 1;
    }

    try {
        switch (command) {
            case 'run':
                return await run(options);
            case 'status':
                return status(options);
            case 'answer':
                return await answer(options);
            case 'report':
                return report(options);
            case 'bench':
                return await bench(options);
            case 'steer':
                return steer(options);
            case 'set':
                return set(options);
            case 'stop':
                return send(options, { kind: 'stop' });
            case 'abandon': {
                const reason = options.reason ?? (options.positional.length > 0 ? options.positional.join(' ').trim() : undefined);
                const outcome = abandonRun(options.repo, {
                    ...(reason === undefined || reason === '' ? {} : { reason }),
                    freeBranches: !options.keepBranch,
                    ...(options.runId === undefined ? {} : { runId: options.runId }),
                    actor: 'cli',
                });

                (outcome.exitCode === 0 ? process.stdout : process.stderr).write(`${outcome.lines.join('\n')}\n`);

                return outcome.exitCode;
            }
            case 'extend': {
                const taken = extendFromFile(options.repo, options.positional[0] ?? '', options.occurrence === undefined ? {} : { occurrence: options.occurrence });

                (taken.exitCode === 0 ? process.stdout : process.stderr).write(`${taken.lines.join('\n')}\n`);

                return taken.exitCode;
            }
            case 'profiles':
                return profiles();
            case 'watch':
                return await watch(options.repo, options.port ?? 4170);
            default:
                return await resume(options);
        }
    } catch (error) {
        process.stderr.write(`lad ${command}: ${(error as Error).message}\n`);

        return 1;
    }
}
