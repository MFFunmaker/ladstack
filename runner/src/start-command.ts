import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { planRun, runCommand } from './commands.ts';
import { discardStart, kindLines, kindsWith, outputChoices, planStart, workKindIds, writeStart } from './start.ts';
import type { StartInput, StartPlan } from './start.ts';

export const startUsage = `  lad start
  lad start <kind> [<subject>] [--brief <text> | --brief-file <file>] [--spec <path>] [--path <path>]... [--lens <LENS>]... [--domain <DOMAIN>]...
            [--output <choice>] [--after merge|pause|hold] [--audit-profile <id>] [--remediation-profile <id>] [--no-run] [settings] [--repo <dir>]`;

/** Starts lad run on a punch list. A test gives its own, so that no agent starts. */
export type RunStarter = (args: string[]) => number | Promise<number>;

const afterWords: Record<string, string> = { merge: 'merged when the run passes', pause: 'merged when the run passes, then the run pauses', hold: 'held for your review after the run' };

/** The plan in a few lines: its title, where its work goes, and each task with its model. */
export function planLines(plan: StartPlan): string[] {
    const width = Math.max(...plan.tasks.map((task) => task.title.length));

    return [
        plan.title,
        plan.branch === null ? `  No branch: the run changes no file, so it works on ${plan.base}.` : `  Branch ${plan.branch} from ${plan.base}, ${afterWords[plan.after ?? 'hold']}.`,
        ...(plan.output === null ? [] : [`  Writes ${plan.output}.`]),
        ...plan.tasks.map((task, index) => `  ${index + 1}. ${task.title.padEnd(width)}  ${task.mode}, ${task.profile} at ${task.effort}`),
    ];
}

/**
 * lad start: with no kind, lists the kinds of work. With a kind, writes a punch list from the operator's words and
 * runs it as lad run does. A request with a problem changes nothing. Returns the exit code.
 */
export async function startCommand(
    args: string[],
    write: (text: string) => void = (text) => process.stdout.write(text),
    run: RunStarter = (runArgs) => runCommand('run', runArgs),
    refuse: (text: string) => void = (text) => process.stderr.write(text),
): Promise<number> {
    const fail = (message: string): number => {
        refuse(`${message}\n\nUsage:\n${startUsage}\n`);

        return 1;
    };
    const input: StartInput = { kind: '' };
    const positional: string[] = [];
    const lists = { paths: [] as string[], lenses: [] as string[], domains: [] as string[] };
    let repo = process.cwd();
    let briefFile: string | undefined;
    let noRun = false;
    const texts: Record<string, keyof StartInput> = {
        '--brief': 'brief', '--spec': 'spec', '--output': 'output', '--after': 'after', '--profile': 'profile', '--effort': 'effort',
        '--audit-profile': 'auditProfile', '--remediation-profile': 'remediationProfile',
    };
    const repeated: Record<string, keyof typeof lists> = { '--path': 'paths', '--lens': 'lenses', '--domain': 'domains' };

    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        const value = (): string | undefined => args[++index];

        if (arg === '--no-run') {
            noRun = true;
        } else if (arg === '--repo' || arg === '--brief-file' || texts[arg] !== undefined || repeated[arg] !== undefined) {
            const given = value();

            if (given === undefined) return fail(`${arg} needs a value.`);
            if (arg === '--repo') repo = given;
            else if (arg === '--brief-file') briefFile = given;
            else if (texts[arg] !== undefined) (input as unknown as Record<string, string>)[texts[arg]] = given;
            else lists[repeated[arg]!].push(arg === '--path' ? given : given.toUpperCase().replaceAll('-', '_'));
        } else if (arg.startsWith('--')) {
            return fail(`Unknown option ${arg}.`);
        } else {
            positional.push(arg);
        }
    }

    const repository = resolve(repo);

    if (positional.length === 0) {
        write([
            'The kinds of work that lad start writes a punch list for:',
            ...kindLines(),
            '',
            'Each run that changes code ends with an audit and a remediation on models from other vendors.',
            `--spec is for ${kindsWith('spec').join(', ')}; --lens is for ${kindsWith('lenses').join(', ')}; --domain is for ${kindsWith('domains').join(', ')}; --path is for ${kindsWith('paths').join(', ')}.`,
            `--output takes ${kindsWith('output').map((kind) => `${outputChoices(kind).join(' or ')} for ${kind}`).join(', and ')}; the first one is the default.`,
            'The notes ledger starts the other kinds: lad notes plan, and lad notes review. lad run runs a punch list that exists.',
            '',
        ].join('\n'));

        return 0;
    }

    input.kind = positional[0]!;

    if (!workKindIds().includes(input.kind)) return fail(`Unknown kind of work "${input.kind}"; the kinds are ${workKindIds().join(', ')}.`);
    if (positional.length > 1) input.subject = positional.slice(1).join(' ');
    if (briefFile !== undefined && input.brief !== undefined) return fail('Give --brief or --brief-file, not both.');

    if (briefFile !== undefined) {
        try {
            input.brief = readFileSync(resolve(briefFile), 'utf8');
        } catch (error) {
            return fail(`Cannot read ${briefFile}: ${(error as Error).message}`);
        }
    }

    if (lists.paths.length > 0) input.paths = lists.paths;
    if (lists.lenses.length > 0) input.lenses = lists.lenses;
    if (lists.domains.length > 0) input.domains = lists.domains;

    let planned: ReturnType<typeof planStart>;

    try {
        planned = planStart(repository, input);
    } catch (error) {
        refuse(`lad start: ${(error as Error).message}\n`);

        return 1;
    }

    if (planned.plan === null) {
        refuse(`lad start can't write the punch list, and nothing changed:\n${planned.problems.map((problem) => `- ${problem}`).join('\n')}\n`);

        return 1;
    }

    const plan = planned.plan;
    const file = writeStart(plan);

    write(`${planLines(plan).join('\n')}\n`);

    if (noRun) {
        write(`Wrote ${file}.\nRun it with: lad run ${file} --repo ${repository}\n`);

        return 0;
    }

    const refused = planRun(repository, [file]).problems;

    if (refused.length > 0) {
        discardStart(plan);
        refuse(`The run can't start, and nothing changed:\n${refused.map((problem) => `- ${problem}`).join('\n')}\n`);

        return 1;
    }

    return run([file, '--repo', repository]);
}
