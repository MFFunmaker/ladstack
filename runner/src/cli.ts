#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runCommand, runCommands, runUsage, settingsUsage } from './commands.ts';
import { hasRepositoryConfig, loadRepositoryConfig, loadRepositoryQualifications } from './config.ts';
import { branchName, effectiveAfter, isRunnable, validatePunchListText } from './punch-list.ts';
import type { ValidationOptions, ValidationReport } from './punch-list.ts';
import { notesCommand, notesUsage } from './ledger-command.ts';
import { noteCommand } from './notes.ts';
import { startCommand, startUsage } from './start-command.ts';
import { renderPunchList } from './show.ts';

const usage = `Usage:
  lad validate <punch-list.json> [--repo <dir>] [--json]
  lad show <punch-list.json>
${startUsage}
${runUsage}
  lad note <text> [--type <type>] [--file <path>[:<line>]] [--agent <name>]
  lad note --close <id> --how fixed|finding|moved|retracted --reason <text>
  lad note --list [--open]
${notesUsage}
  lad help

${settingsUsage}

validate checks a punch list against the schema and its cross-references.
With --repo, it also checks that every path the punch list names exists there,
and uses the repository's ladstack.json for the default profile.

start needs no punch list: it writes one from a few words for one kind of work
(a spec, a punch list from a spec, a feature, a bug fix, a hardening, a schema
change, or an audit) and runs it. With no kind, it lists the kinds and what
each one needs. --no-run writes the punch list and starts nothing.

run executes punch lists in order, one agent session per task, and decides
completion from its own checks. The other commands act on the latest run.
watch serves a page on this machine that shows the run and can change it.
answer replies to a question that stopped the run. steer sends the running
agent a message; --now stops its turn to deliver it. set changes the settings
of one task, or of every task that has not started. stop stops the run before
its next turn. abandon retires an unfinished run without merging its remaining
work so a fresh run can start, archiving any unmerged branch commits safely.
report builds the scorecard and saves it beside the run's
state. bench runs one closing audit on each commit range of a bench file and
reports which of the range's known defects the audit found. profiles lists the values each setting takes. note adds, closes, or
lists the notes of the task that runs; an agent uses it, and the runner gives
it the notes file in LAD_NOTES. notes lists the repository's notes ledger: the
notes of every run, and what happened to each. It dismisses or restores notes,
and plan writes a punch list whose task turns the chosen notes into a punch list.

Exit codes:
  0  valid and ready to run; for run, the queue finished
  1  invalid, unreadable, or a usage error; for run, it failed or stopped
  2  valid, but an open question blocks a task; for run, it waits for you`;

export function main(argv: string[]): number | Promise<number> {
    const [command, ...rest] = argv;

    if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
        process.stdout.write(`${usage}\n`);

        return command === undefined ? 1 : 0;
    }

    if (runCommands.includes(command)) {
        return runCommand(command, rest);
    }

    if (command === 'start') {
        return startCommand(rest);
    }

    if (command === 'note') {
        return noteCommand(rest);
    }

    if (command === 'notes') {
        return notesCommand(rest);
    }

    if (command !== 'validate' && command !== 'show') {
        process.stderr.write(`Unknown command "${command}".\n\n${usage}\n`);

        return 1;
    }

    const parsed = parseArguments(rest);

    if (typeof parsed === 'string') {
        process.stderr.write(`${parsed}\n\n${usage}\n`);

        return 1;
    }

    let text: string;

    try {
        text = readFileSync(parsed.file, 'utf8');
    } catch (error) {
        process.stderr.write(`Cannot read ${parsed.file}: ${(error as Error).message}\n`);

        return 1;
    }

    const report = validatePunchListText(text, validationOptions(parsed.repo));

    if (command === 'show') {
        if (report.punchList === null) {
            writeFindings(report, parsed.file);

            return 1;
        }

        process.stdout.write(renderPunchList(report.punchList));

        return 0;
    }

    if (parsed.json) {
        process.stdout.write(`${JSON.stringify({ file: parsed.file, ...summary(report), findings: report.findings }, null, 2)}\n`);
    } else {
        writeFindings(report, parsed.file);
    }

    return exitCode(report);
}

function validationOptions(repo: string | undefined): ValidationOptions {
    if (repo === undefined) {
        return {};
    }

    const repositoryRoot = resolve(repo);

    if (!hasRepositoryConfig(repositoryRoot)) {
        return { repositoryRoot };
    }

    const config = loadRepositoryConfig(repositoryRoot);
    const qualifications = loadRepositoryQualifications(repositoryRoot);

    return {
        repositoryRoot,
        defaultProfile: config.defaultProfile,
        repository: config.settings,
        ...(config.openWeights === undefined ? {} : { openWeights: config.openWeights }),
        ...(Object.keys(qualifications).length === 0 ? {} : { qualifications }),
    };
}

function parseArguments(args: string[]): { file: string; repo?: string; json: boolean } | string {
    let file: string | undefined;
    let repo: string | undefined;
    let json = false;

    for (let index = 0; index < args.length; index++) {
        const arg = args[index];

        if (arg === '--json') {
            json = true;
        } else if (arg === '--repo') {
            repo = args[++index];

            if (repo === undefined) {
                return '--repo needs a directory.';
            }
        } else if (arg !== undefined && arg.startsWith('--')) {
            return `Unknown option ${arg}.`;
        } else if (file === undefined) {
            file = arg;
        } else {
            return `Unexpected argument ${arg}.`;
        }
    }

    if (file === undefined) {
        return 'Name a punch-list file.';
    }

    return repo === undefined ? { file, json } : { file, repo, json };
}

function summary(report: ValidationReport): Record<string, unknown> {
    return {
        valid: report.punchList !== null && !report.findings.some((finding) => finding.severity === 'error'),
        runnable: isRunnable(report),
        sha256: report.digest,
        branch: report.punchList === null ? null : branchName(report.punchList),
        after: report.punchList === null ? null : effectiveAfter(report.punchList),
        tasks: report.punchList?.tasks.length ?? 0,
    };
}

function writeFindings(report: ValidationReport, file: string): void {
    const errors = report.findings.filter((finding) => finding.severity === 'error');
    const blockers = report.findings.filter((finding) => finding.severity === 'blocker');
    const warnings = report.findings.filter((finding) => finding.severity === 'warning');
    const write = (label: string, findings: typeof report.findings): void => {
        for (const finding of findings) {
            process.stdout.write(`  ${label} ${finding.where}: ${finding.message}\n`);
        }
    };

    if (errors.length > 0 || report.punchList === null) {
        process.stdout.write(`${file}: invalid (${errors.length} ${errors.length === 1 ? 'error' : 'errors'})\n`);
    } else if (blockers.length > 0) {
        process.stdout.write(`${file}: valid, but blocked\n`);
    } else {
        process.stdout.write(`${file}: valid and ready\n`);
    }

    write('error  ', errors);
    write('blocker', blockers);
    write('warning', warnings);

    if (report.punchList !== null) {
        const tasks = report.punchList.tasks.length;
        process.stdout.write(`  branch ${branchName(report.punchList)}, after ${effectiveAfter(report.punchList)}, ${tasks} ${tasks === 1 ? 'task' : 'tasks'}, sha256 ${report.digest}\n`);
    }
}

function exitCode(report: ValidationReport): number {
    if (report.punchList === null || report.findings.some((finding) => finding.severity === 'error')) {
        return 1;
    }

    return report.findings.some((finding) => finding.severity === 'blocker') ? 2 : 0;
}

if (import.meta.main) {
    void Promise.resolve(main(process.argv.slice(2))).then((code) => {
        process.exitCode = code;
    });
}
