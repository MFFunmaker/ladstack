import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRepositoryConfig } from './config.ts';
import type { RepositoryConfig } from './config.ts';
import { Git } from './git.ts';
import { guidanceDirectory } from './guidance.ts';
import { allProfiles, findProfile, roleEligibilityProblem } from './profiles.ts';
import type { Profile } from './profiles.ts';
import { branchName, changesNothing, validatePunchListText } from './punch-list.ts';
import type { After, Allowed, Domain, Kind, Lens, Mode, PunchList, Task } from './punch-list.ts';
import { repositoryStateDirectory } from './state.ts';

/**
 * Work that starts from a few words of the operator, with no punch list written by hand. For each kind of work the
 * runner writes a punch list from the operator's request and runs it. The punch list and the request go in the
 * repository's state directory, so the working tree stays clean.
 *
 * Nine of the playbooks in guidance/modes start work. Seven have a kind here; the two that read the notes ledger
 * start from the ledger. The other five (the audit brief, the closing audit, the remediation, the closing review, and
 * the post-review) check work that a run has made, so they never start a run. The runner adds a closing audit and a
 * remediation to each run that changes code.
 */

const cliPath = fileURLToPath(new URL('./cli.ts', import.meta.url));

export type WorkKindId = 'spec' | 'punch-list' | 'feature' | 'bug-fix' | 'hardening' | 'schema-change' | 'audit';

/** A step of the operator's work: decide what to build, build it, or check what exists. */
export type WorkGroup = 'plan' | 'build' | 'check';

export type FieldId = 'subject' | 'brief' | 'spec' | 'paths' | 'lenses' | 'domains' | 'output';

/**
 * One input of a kind of work. The ID says which control the page shows: subject is one line, brief is a text of any
 * length, spec is one file of the spec directory, paths is one path on each line, lenses and domains are sets of
 * fixed values, and output is one of the kind's choices.
 */
export interface StartField {
    id: FieldId;
    label: string;
    hint: string;
    required: boolean;
    /** For output: the values, the first one the default. */
    choices?: { value: string; label: string }[];
}

interface KindSpec {
    id: WorkKindId;
    mode: Mode;
    group: WorkGroup;
    name: string;
    /** What the operator gives, in one sentence. */
    give: string;
    /** What the run leaves, in one sentence. */
    get: string;
    /** When another kind fits better, or null. */
    instead: string | null;
    kind: Kind;
    fields: StartField[];
    /** The profiles for the main task, the first that can run here. Empty: the repository's default profile. */
    prefer: string[];
}

/** What the operator asked for. Each kind reads the fields that it lists. */
export interface StartInput {
    kind: string;
    subject?: string;
    brief?: string;
    spec?: string;
    paths?: string[];
    lenses?: string[];
    domains?: string[];
    output?: string;
    after?: string;
    profile?: string;
    effort?: string;
    auditProfile?: string;
    remediationProfile?: string;
}

export interface PlannedTask {
    id: string;
    title: string;
    mode: Mode;
    allowed: Allowed;
    profile: string;
    effort: string;
    /** main: the work the operator asked for. audit and remediation: the checks that the runner adds. */
    role: 'main' | 'audit' | 'remediation';
}

export interface StartPlan {
    kind: WorkKindId;
    id: string;
    title: string;
    /** The branch that the run makes, or null when the run changes no file and works on the base branch. */
    branch: string | null;
    base: string;
    /** The file that the run writes for the operator, from the repository root, or null. */
    output: string | null;
    after: After | null;
    tasks: PlannedTask[];
    punchList: PunchList;
    /** The operator's request as the agent reads it. */
    request: string;
    directory: string;
    file: string;
    requestFile: string;
}

// The models for planning, for an audit, and for a remediation, as guidance/modes/SPEC_TO_PUNCHLIST.md names them in
// steps 7 and 9. Each list is a preference: the first profile that can run here is used.
const planners = ['anthropic-fable-5.2'];
const auditors = ['openai-gpt-6.2-astra'];
const remediators = ['google-gemini-4-neon', 'anthropic-opus-5.5'];

const subject = (label: string, hint: string): StartField => ({ id: 'subject', label, hint, required: true });
const brief = (label: string, hint: string, required = false): StartField => ({ id: 'brief', label, hint, required });
const paths = (label: string, hint: string): StartField => ({ id: 'paths', label, hint, required: false });
const domains: StartField = { id: 'domains', label: 'Domains', hint: 'Choose each one that the work touches. The run then gets a second audit.', required: false };

const kindSpecs: KindSpec[] = [
    {
        id: 'spec', mode: 'SPEC_WRITING', group: 'plan', name: 'Write a spec', kind: 'chore', prefer: planners,
        give: 'The feature in one sentence, and what you know about it.',
        get: 'A spec file with an ID for each requirement and a list of the decisions that are open. The agent asks you questions as it writes.',
        instead: null,
        fields: [
            subject('The feature', 'One sentence: the outcome for a user or an operator, not the mechanism.'),
            brief('What you know', 'The people who use it, the steps of their work, the rules that are settled, and what is out.'),
            paths('Read first', 'Specs, documents, or code that the agent reads before it writes. One path on each line.'),
        ],
    },
    {
        id: 'punch-list', mode: 'SPEC_TO_PUNCHLIST', group: 'plan', name: 'Make a punch list from a spec', kind: 'chore', prefer: planners,
        give: 'The spec.',
        get: 'A punch list file that lad run accepts, with its tasks, requirements, decisions, and open questions. Merge its branch, and it shows under "Punch lists".',
        instead: null,
        fields: [
            { id: 'spec', label: 'The spec', hint: 'A file of the spec directory.', required: true },
            brief('Limits', 'What to plan first, what to defer, and what to leave out.'),
        ],
    },
    {
        id: 'feature', mode: 'FEATURE_IMPLEMENTATION', group: 'build', name: 'Build a feature', kind: 'feature', prefer: [],
        give: 'The behavior in one sentence, and its rules.',
        get: 'The behavior with tests that prove it, on a branch.',
        instead: 'This kind is for one outcome that one agent session can finish. For more, write a spec and make a punch list from it.',
        fields: [
            subject('The behavior', 'One sentence that is true when the work is done.'),
            brief('The rules', 'Who uses it, the rules it keeps, and what stays out.'),
            paths('Paths it may change', 'One path on each line. The runner refuses a change outside them. Empty: no limit.'),
            domains,
        ],
    },
    {
        id: 'bug-fix', mode: 'BUG_FIX', group: 'build', name: 'Fix a bug', kind: 'bugfix', prefer: [],
        give: 'What should happen, and what happens now.',
        get: 'The fix on a branch, with a test that fails without it.',
        instead: null,
        fields: [
            subject('What should happen', 'One sentence. The fix must make it true, and a test must prove it.'),
            brief('What happens now', 'What fails, for whom, and how to make it fail.', true),
            paths('Paths it may change', 'One path on each line. The runner refuses a change outside them. Empty: no limit.'),
            domains,
        ],
    },
    {
        id: 'hardening', mode: 'FEATURE_HARDENING', group: 'build', name: 'Harden a feature', kind: 'chore', prefer: [],
        give: 'The feature, and where it lives.',
        get: 'A fix for each gap that matters in its failure paths, logic, interface, and tests, each with a test that fails without it.',
        instead: 'The feature must work on its main path. When it does not, fix the bug first.',
        fields: [
            subject('The feature', 'Its name, as the repository\'s documents use it.'),
            brief('What you know', 'Where it lives, and the weak points that you know.'),
            paths('Paths it may change', 'One path on each line. The runner refuses a change outside them. Empty: no limit.'),
            domains,
        ],
    },
    {
        id: 'schema-change', mode: 'MIGRATION_SCHEMA_CHANGE', group: 'build', name: 'Change the schema', kind: 'chore', prefer: [],
        give: 'The change, and the requirement that needs it.',
        get: 'The migration with the models, factories, and tests that depend on it, or a plan of the change with its risks.',
        instead: null,
        fields: [
            subject('The change', 'The tables, columns, indexes, or constraints that change.'),
            brief('The reason', 'The requirement that needs the change.', true),
            { id: 'output', label: 'The run', hint: 'A plan changes no code: it gives the rollout, the risks, and the way back.', required: true, choices: [{ value: 'change', label: 'Makes the change' }, { value: 'plan', label: 'Writes a plan only' }] },
            domains,
        ],
    },
    {
        id: 'audit', mode: 'AUDIT', group: 'check', name: 'Audit the code', kind: 'chore', prefer: auditors,
        give: 'The surface to audit, and the lenses to audit it through.',
        get: 'Findings, each with its place, its evidence, and the smallest fix. The audit changes no code. A finding that needs you shows in the notes ledger.',
        instead: null,
        fields: [
            subject('The surface', 'The feature, the flow, or the set of changes to audit.'),
            { id: 'lenses', label: 'Lenses', hint: 'Each lens is one concern. The agent makes one pass for each.', required: true },
            brief('The rules', 'The rules that a finding cites, and what you expect to be wrong.'),
            paths('Paths to audit', 'One path on each line. Empty: the agent finds the entry points of the surface.'),
            { id: 'output', label: 'The report', hint: 'A report file goes on a branch, which you merge.', required: true, choices: [{ value: 'findings', label: 'Findings only' }, { value: 'report', label: 'Findings and a report file' }] },
        ],
    },
];

/** The kinds of work that start from another place of the page or from another command, because they need a choice made there. */
const elsewhere: { id: string; mode: Mode | null; group: WorkGroup; name: string; where: 'ledger' | 'punchlists'; command: string; give: string; get: string }[] = [
    {
        id: 'notes-plan', mode: 'NOTES_TO_PUNCHLIST', group: 'plan', name: 'Make a punch list from notes', where: 'ledger', command: 'lad notes plan <handle>...',
        give: 'The notes that you choose in the notes ledger.',
        get: 'A punch list file for the notes that still hold. A note that no longer holds leaves the ledger.',
    },
    {
        id: 'run', mode: null, group: 'build', name: 'Run a punch list', where: 'punchlists', command: 'lad run <punch-list.json>',
        give: 'A punch list that is ready.',
        get: 'Each task of the punch list, in order, on the punch list\'s branch.',
    },
    {
        id: 'notes-review', mode: 'NOTES_REVIEW', group: 'check', name: 'Review notes', where: 'ledger', command: 'lad notes review <handle>... | --all',
        give: 'The notes that you choose in the notes ledger.',
        get: 'A verdict for each note: act on it, no action, or outdated. The review changes no file.',
    },
];

/** The playbooks that check work a run has made. A run never starts with one. */
const checkingModes: Mode[] = ['AUDIT_BRIEF', 'CLOSING_AUDIT', 'REMEDIATION', 'REVIEW_AND_FIX', 'POST_REVIEW'];

/** The name and the applies line of a guidance file's frontmatter. */
function frontmatter(folder: 'modes' | 'lenses' | 'domains', name: string): { id: string; applies: string } {
    const text = readFileSync(`${guidanceDirectory}${folder}/${name}.md`, 'utf8');

    return { id: name, applies: /^applies:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? '' };
}

function guidanceNames(folder: 'lenses' | 'domains'): string[] {
    return readdirSync(`${guidanceDirectory}${folder}`).filter((name) => name.endsWith('.md') && name !== 'INDEX.md').map((name) => name.replace(/\.md$/, '')).sort();
}

/** A lens or a domain name as words, such as "Test proof" for TEST_PROOF. An initialism of three letters or fewer stays as it is. */
export function guidanceWords(name: string): string {
    return name.length <= 3 ? name : `${name.charAt(0)}${name.slice(1).toLowerCase().replaceAll('_', ' ')}`;
}

/**
 * A text as a branch description: its words in lower case with hyphens between them, cut at a word. An article at
 * the start is left out, so "The invoice void flow" gives invoice-void-flow.
 *
 * @param limit The most characters. A punch list's ID has at most 60, and a prefix and a suffix need room.
 */
export function slug(text: string, limit = 44): string {
    const all = text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((word) => word !== '');
    const words = all.length > 1 && ['a', 'an', 'the'].includes(all[0]!) ? all.slice(1) : all;
    let made = '';

    for (const word of words) {
        if (made === '') made = word.slice(0, limit);
        else if (made.length + 1 + word.length <= limit) made = `${made}-${word}`;
        else break;
    }

    return made;
}

/** The profiles that can run a task with this permission here. */
function usableProfiles(allowed: Allowed): Profile[] {
    return allProfiles().filter((profile) => roleEligibilityProblem(profile, allowed) === null);
}

/** The first profile of a preference that passes, then the first of the others. */
function pick(preference: string[], usable: Profile[], passes: (profile: Profile) => boolean): Profile | undefined {
    const preferred = preference.map((id) => usable.find((profile) => profile.id === id)).filter((profile): profile is Profile => profile !== undefined);

    return [...preferred, ...usable].find(passes);
}

/** The effort for a check that the runner adds: xhigh when the model takes it, as the guidance names it. */
function checkEffort(profile: Profile): string {
    return profile.efforts.includes('xhigh') ? 'xhigh' : profile.effort;
}

interface Settled {
    kind: KindSpec;
    config: RepositoryConfig;
    /** What the main task may change. */
    allowed: Allowed;
    /** True when the run changes code, so it ends with an audit and a remediation. */
    checked: boolean;
    /** True when the operator named a domain, so a second audit and remediation follow the first. */
    twice: boolean;
    tasks: PlannedTask[];
    problems: string[];
}

const mainTask: Record<WorkKindId, { id: string; title: string }> = {
    spec: { id: 'write-spec', title: 'Write the spec' },
    'punch-list': { id: 'plan', title: 'Turn the spec into a punch list' },
    feature: { id: 'build', title: 'Build the behavior' },
    'bug-fix': { id: 'fix', title: 'Fix the defect' },
    hardening: { id: 'harden', title: 'Harden the feature' },
    'schema-change': { id: 'migrate', title: 'Make the schema change' },
    audit: { id: 'audit', title: 'Audit the surface' },
};

function outputOf(kind: KindSpec, input: StartInput): string {
    const field = kind.fields.find((entry) => entry.id === 'output');

    return field?.choices?.some((choice) => choice.value === input.output) ? input.output! : field?.choices?.[0]?.value ?? '';
}

/**
 * The tasks of a run and the model of each, from the kind, the operator's choices, and the profiles that can run here.
 * This needs no subject, so the page can show the tasks before the operator writes a word.
 */
function settle(kind: KindSpec, config: RepositoryConfig, input: StartInput): Settled {
    const problems: string[] = [];
    const output = outputOf(kind, input);
    const allowed: Allowed = kind.id === 'audit'
        ? (output === 'report' ? 'planning' : 'read-only')
        : kind.id === 'schema-change' && output === 'plan' ? 'planning' : kind.group === 'build' ? 'code' : 'planning';
    const checked = allowed === 'code';
    const chosenDomains = (input.domains ?? []).filter((domain) => guidanceNames('domains').includes(domain));
    const twice = checked && chosenDomains.length > 0;
    const usable = usableProfiles(allowed);
    const named = input.profile === undefined || input.profile === '' ? undefined : findProfile(input.profile);
    let main: Profile | undefined;

    if (input.profile !== undefined && input.profile !== '') {
        if (named === undefined) problems.push(`Unknown profile "${input.profile}"; lad profiles lists them.`);
        else if (roleEligibilityProblem(named, allowed) !== null) problems.push(`${roleEligibilityProblem(named, allowed)}.`);
        else main = named;
    } else {
        main = pick([...kind.prefer, config.defaultProfile], usable, () => true);
        if (main === undefined) problems.push('No profile can run here; lad profiles says why.');
    }

    const efforts = main?.efforts ?? [];
    let effort = main?.effort ?? '';

    if (input.effort !== undefined && input.effort !== '') {
        if (main !== undefined && !efforts.includes(input.effort)) problems.push(`${main.id} takes the efforts ${efforts.join(', ')}, not "${input.effort}".`);
        else effort = input.effort;
    } else if (config.settings.effort !== undefined && efforts.includes(config.settings.effort)) {
        effort = config.settings.effort;
    }

    const tasks: PlannedTask[] = [{ ...mainTask[kind.id], mode: kind.mode, allowed, profile: main?.id ?? input.profile ?? '', effort, role: 'main' }];

    if (kind.id === 'schema-change' && output === 'plan') tasks[0]!.title = 'Plan the schema change';

    if (!checked || main === undefined) return { kind, config, allowed, checked, twice, tasks, problems };

    // The vendor that built the work does not audit it, and the vendor that finds a defect does not fix it.
    const readers = usableProfiles('read-only');
    const writers = usableProfiles('code');
    const chosen = (id: string | undefined, what: string, among: Profile[]): Profile | undefined | null => {
        if (id === undefined || id === '') return undefined;

        const profile = among.find((entry) => entry.id === id);

        if (profile === undefined) problems.push(findProfile(id) === undefined ? `Unknown profile "${id}" for ${what}; lad profiles lists them.` : `${id} can't run ${what} here.`);

        return profile ?? null;
    };
    const auditChoice = chosen(input.auditProfile, 'the audit', readers);
    const audit = auditChoice ?? (auditChoice === null ? undefined : pick(auditors, readers, (profile) => profile.vendor !== main.vendor));

    if (audit === undefined) {
        if (auditChoice !== null) problems.push(`A run that changes code ends with an audit on a model from another vendor than ${main.vendor}, and no such profile can run here.`);

        return { kind, config, allowed, checked, twice, tasks, problems };
    }

    const remediationChoice = chosen(input.remediationProfile, 'the remediation', writers);
    const remediation = remediationChoice ?? (remediationChoice === null ? undefined : pick(remediators, writers, (profile) => profile.vendor !== audit.vendor));

    if (remediation === undefined) {
        if (remediationChoice !== null) problems.push(`The remediation runs on a model from another vendor than the audit's, ${audit.vendor}, and no such profile can run here.`);

        return { kind, config, allowed, checked, twice, tasks, problems };
    }

    tasks.push(
        { id: 'closing-audit', title: 'Audit the work', mode: 'CLOSING_AUDIT', allowed: 'read-only', profile: audit.id, effort: checkEffort(audit), role: 'audit' },
        { id: 'remediation', title: 'Fix what the audit found', mode: 'REMEDIATION', allowed: 'code', profile: remediation.id, effort: checkEffort(remediation), role: 'remediation' },
    );

    if (twice) {
        // The second audit checks the first remediation's fixes, so it comes from another vendor than that remediation.
        const second = audit.vendor !== remediation.vendor ? audit : pick(auditors, readers, (profile) => profile.vendor !== remediation.vendor);
        const last = second === undefined ? undefined : pick([...remediators].reverse(), writers, (profile) => profile.vendor !== second.vendor && profile.id !== remediation.id)
            ?? pick(remediators, writers, (profile) => profile.vendor !== second.vendor);

        if (second === undefined || last === undefined) {
            problems.push('The work names a domain, so a second audit and remediation follow the first, and no profile from another vendor can run them here.');
        } else {
            tasks.push(
                { id: 'second-audit', title: 'Audit the fixes', mode: 'CLOSING_AUDIT', allowed: 'read-only', profile: second.id, effort: checkEffort(second), role: 'audit' },
                { id: 'second-remediation', title: 'Fix what the second audit found', mode: 'REMEDIATION', allowed: 'code', profile: last.id, effort: checkEffort(last), role: 'remediation' },
            );
        }
    }

    return { kind, config, allowed, checked, twice, tasks, problems };
}

/** The Markdown files of the repository's spec directory, as paths from the repository root, in name order. */
export function specFiles(repository: string, config: RepositoryConfig): string[] {
    const directory = join(repository, config.specDirectory);

    if (!existsSync(directory)) return [];

    return readdirSync(directory, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => relative(repository, join(entry.parentPath, entry.name)).split(sep).join('/'))
        .sort();
}

/** Why a path that the operator named can't be used, or null. The path is inside the repository and exists. */
function pathProblem(repository: string, path: string): string | null {
    if (isAbsolute(path) || path.split(/[\\/]/).includes('..')) return `"${path}" must be a path inside the repository, from its root.`;

    return existsSync(join(repository, path)) ? null : `"${path}" does not exist in the repository.`;
}

const sentence = (text: string): string => text.trim().replace(/\s+/g, ' ');
const withoutPeriod = (text: string): string => sentence(text).replace(/[.。]+$/, '');
const withPeriod = (text: string): string => `${withoutPeriod(text)}.`;
const list = (items: string[]): string => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')}${items.length > 2 ? ',' : ''} and ${items.at(-1)}`);

/**
 * The run that a request would start: its punch list, its branch, its tasks, and the model of each. It writes nothing,
 * so the page can show the run before the operator starts it, and a request with a problem changes nothing.
 *
 * The problems are the operator's to correct: an empty field, a path that does not exist, or a model that can't run.
 * A request with a problem has no plan.
 */
export function planStart(repository: string, input: StartInput, now = new Date()): { plan: StartPlan | null; problems: string[]; tasks: PlannedTask[] } {
    const kind = kindSpecs.find((entry) => entry.id === input.kind);

    if (kind === undefined) return { plan: null, problems: [`Unknown kind of work "${input.kind}"; the kinds are ${kindSpecs.map((entry) => entry.id).join(', ')}.`], tasks: [] };

    const config = loadRepositoryConfig(repository);
    const settled = settle(kind, config, input);
    const problems = [...settled.problems];
    const has = (id: FieldId): StartField | undefined => kind.fields.find((field) => field.id === id);
    const text = { subject: sentence(input.subject ?? ''), brief: (input.brief ?? '').trim() };

    for (const id of ['subject', 'brief'] as const) {
        const field = has(id);

        if (field?.required && text[id] === '') problems.push(`Fill in "${field.label}".`);
    }

    const named = [...new Set((input.paths ?? []).map((path) => path.trim().replace(/^\.\//, '')).filter((path) => path !== ''))];

    for (const path of has('paths') ? named : []) {
        const problem = pathProblem(repository, path);

        if (problem !== null) problems.push(problem);
    }

    const spec = (input.spec ?? '').trim();

    if (has('spec')) {
        if (spec === '') problems.push('Choose the spec.');
        else if (pathProblem(repository, spec) !== null) problems.push(pathProblem(repository, spec)!);
    }

    const knownLenses = guidanceNames('lenses');
    const lenses = [...new Set(input.lenses ?? [])];

    if (has('lenses')) {
        const unknown = lenses.filter((lens) => !knownLenses.includes(lens));

        if (unknown.length > 0) problems.push(`Unknown lens ${list(unknown)}; the lenses are ${knownLenses.join(', ')}.`);
        if (lenses.length === 0) problems.push('Choose at least one lens.');
    }

    const knownDomains = guidanceNames('domains');
    const chosenDomains = [...new Set(input.domains ?? [])];

    if (has('domains') && chosenDomains.some((domain) => !knownDomains.includes(domain))) {
        problems.push(`Unknown domain ${list(chosenDomains.filter((domain) => !knownDomains.includes(domain)))}; the domains are ${knownDomains.join(', ')}.`);
    }

    if (input.output !== undefined && input.output !== '' && has('output') && !has('output')!.choices!.some((choice) => choice.value === input.output)) {
        problems.push(`"${has('output')!.label}" takes ${has('output')!.choices!.map((choice) => choice.value).join(' or ')}.`);
    }

    if (input.after !== undefined && input.after !== '' && !['merge', 'pause', 'hold'].includes(input.after)) problems.push('"After the run" takes merge, pause, or hold.');

    if (problems.length > 0) return { plan: null, problems, tasks: settled.tasks };

    const output = outputOf(kind, input);
    const git = new Git(repository);
    const plans = join(repositoryStateDirectory(repository), 'plans');
    const prefix = ({ spec: 'spec-', 'punch-list': 'plan-', feature: '', 'bug-fix': '', hardening: 'harden-', 'schema-change': 'schema-', audit: 'audit-' } as const)[kind.id];
    const name = slug(kind.id === 'punch-list' ? basename(spec).replace(/\.md$/, '') : text.subject);

    if (name === '') return { plan: null, problems: [`"${has('subject')?.label ?? 'The spec'}" needs a letter or a digit, because the run's branch is named from it.`], tasks: settled.tasks };

    // The file that the run writes for the operator. Its name follows the request, with no prefix.
    const written = (base: string): string | null => {
        if (kind.id === 'spec') return `${config.specDirectory}/${base}.md`;
        if (kind.id === 'punch-list') return `${config.punchListDirectory}/${base}.json`;
        if (kind.id === 'schema-change' && output === 'plan') return `${config.specDirectory}/schema-${base}.md`;
        if (kind.id === 'audit' && output === 'report') return `${config.auditDirectory}/${base}.md`;

        return null;
    };
    const makesBranch = settled.allowed !== 'read-only';
    const free = (base: string): boolean => {
        const id = `${prefix}${base}`;
        const file = written(base);

        return !existsSync(join(plans, id)) && !(makesBranch && git.isRepository() && git.branchExists(branchName({ kind: kind.kind, id }))) && !(file !== null && existsSync(join(repository, file)));
    };
    let base = name;

    for (let number = 2; !free(base); number += 1) base = `${name}-${number}`;

    const id = `${prefix}${base}`;
    const directory = join(plans, id);
    const requestFile = join(directory, 'request.txt');
    const file = join(directory, `${id}.json`);
    const target = written(base);
    const after: After = input.after === 'merge' || input.after === 'pause' ? input.after : 'hold';
    const frozen = (path: string): boolean => config.frozen.some((pattern) => path.startsWith(pattern.replace(/\/?\*.*$/, '').replace(/\/$/, '')));
    const main = settled.tasks[0]!;
    const settings = (task: PlannedTask): Pick<Task, 'profile' | 'effort'> => ({ profile: task.profile, effort: task.effort as NonNullable<Task['effort']> });
    const readRequest = (what: string): string => `Read ${requestFile}: ${what}.`;
    const scope = named.length > 0 && settled.allowed === 'code' ? { inScope: named } : {};
    const taskDomains = has('domains') ? { domains: chosenDomains as Domain[] } : {};
    const lensNames = lenses.map(guidanceWords);
    let title: string;
    let goal: string;
    let task: Omit<Task, 'id' | 'title' | 'mode' | 'allowed' | 'profile' | 'effort'>;
    let extra: Partial<PunchList> = {};

    if (kind.id === 'spec') {
        title = `Spec: ${withoutPeriod(text.subject)}`;
        goal = `${target} specifies this feature so that a developer can build it without a guess: ${withPeriod(text.subject)}`;
        task = {
            inScope: [target!],
            ...(frozen(target!) ? { unfreeze: [config.specDirectory] } : {}),
            steps: [
                readRequest('the feature, and what the operator knows about it'),
                'Ask the operator each decision that no source settles, with the options and your recommendation.',
                `Write the spec to ${target}.`,
            ],
            outcomes: [`${target} gives each requirement a stable ID.`, 'Each decision that no source settles is an open decision with its default.'],
            checks: [`test -s ${target}`],
        };
        extra = named.length > 0 ? { readFirst: named.map((path) => ({ path, role: 'reference' as const })) } : {};
    } else if (kind.id === 'punch-list') {
        title = `Punch list for ${spec}`;
        goal = `${target} is a valid punch list that builds what ${spec} specifies.`;
        task = {
            inScope: [config.punchListDirectory],
            ...(frozen(target!) ? { unfreeze: [config.punchListDirectory] } : {}),
            steps: [
                `Read ${spec}, and each source that it defers to.`,
                ...(text.brief === '' ? [] : [readRequest('the operator\'s limits for this plan')]),
                `Write ${target}, and run lad validate on it until it passes.`,
            ],
            outcomes: [`${target} passes lad validate.`, 'Each requirement ID of the spec is covered, deferred, or rejected, with a reason.'],
            checks: [`node --disable-warning=ExperimentalWarning ${cliPath} validate ${target} --repo .`],
        };
        // The spec is read first and is not an authority here: lad validate wants each requirement ID of an authority in requirements, and this punch list builds none of them.
        extra = { readFirst: [{ path: spec, role: 'authoritative', note: 'The spec to plan.' }] };
    } else if (kind.id === 'feature') {
        title = withoutPeriod(text.subject);
        goal = withPeriod(text.subject);
        task = {
            ...taskDomains, ...scope,
            steps: [readRequest('the behavior and its rules'), 'Build the smallest complete slice that makes the goal true, with tests that prove it.'],
            outcomes: [goal, 'Each new test proves an outcome that a user or an operator can observe.'],
            checks: config.gate,
        };
    } else if (kind.id === 'bug-fix') {
        // With an adapter for requirement tests, the runner runs the tagged tests on the start commit, where one must fail.
        const proves = config.requirementTests !== null;

        title = withoutPeriod(text.subject);
        goal = withPeriod(text.subject);
        task = {
            ...taskDomains, ...scope,
            ...(proves ? { covers: ['R-1'] } : {}),
            steps: [
                readRequest('what happens now, and what should happen'),
                proves ? 'Make the failure occur in a test that fails on the current code, tagged with R-1 in the repository\'s tag form.' : 'Make the failure occur in a test that fails on the current code.',
                'Correct the cause with the smallest safe change, and check each sibling path.',
            ],
            outcomes: [goal, 'A test that fails without the fix proves it.'],
            checks: config.gate,
        };
        extra = proves ? { requirements: [{ id: 'R-1', status: 'covered', summary: goal }] } : {};
    } else if (kind.id === 'hardening') {
        title = `Harden ${withoutPeriod(text.subject)}`;
        goal = `Each gap of this feature that the risk bar sends to a fix is fixed, with a test that fails without the fix: ${withPeriod(text.subject)}`;
        task = {
            ...taskDomains, ...scope,
            steps: [
                readRequest('the feature, and what the operator knows about it'),
                'Show that the main path works, choose the probes that are worth the most, and fix each gap that the risk bar sends to a fix.',
            ],
            outcomes: ['Each fixed gap has a test that fails without the fix.', 'Each confirmed gap is in the result\'s findings.'],
            checks: config.gate,
        };
    } else if (kind.id === 'schema-change') {
        title = withoutPeriod(text.subject);
        goal = output === 'plan'
            ? `${target} plans this schema change, with its rollout, its risks, and the way back: ${withPeriod(text.subject)}`
            : `The schema has this change, and the code that depends on its shape follows it: ${withPeriod(text.subject)}`;
        task = output === 'plan'
            ? {
                lenses: ['SCHEMA_MIGRATION'], ...taskDomains,
                inScope: [target!],
                ...(frozen(target!) ? { unfreeze: [config.specDirectory] } : {}),
                steps: [readRequest('the change, and the requirement that needs it'), `Fill in the risk table, and write the change, the rollout, the risks, the way back, and the verification plan to ${target}. Change no code.`],
                outcomes: [`${target} has the risk table and names each deploy of the rollout.`],
                checks: [`test -s ${target}`],
            }
            : {
                lenses: ['SCHEMA_MIGRATION'], ...taskDomains,
                askBefore: ['A change to a migration that exists.', 'An operation that deletes or rewrites stored data.'],
                steps: [
                    readRequest('the change, and the requirement that needs it'),
                    'Fill in the risk table. Then make the change with the repository\'s generator, and update the models, the factories, the seeders, and the tests that depend on the shape.',
                ],
                outcomes: [withPeriod(text.subject), 'The test database migrates, and the tests that the change affects pass.'],
                checks: config.gate,
            };
        // The playbook stops a change that nobody approved. The operator's request is the approval.
        extra = { decisions: [{ id: 'D-1', decision: `The operator approved this schema change: ${withPeriod(text.subject)}`, basis: 'owner', date: now.toISOString().slice(0, 10) }] };
    } else {
        const through = `through the ${list(lensNames)} ${lenses.length === 1 ? 'lens' : 'lenses'}`;

        title = `Audit ${withoutPeriod(text.subject)}`;
        goal = target === null
            ? `Each material defect of this surface ${through} is a finding with its evidence: ${withPeriod(text.subject)}`
            : `${target} reports each material defect of this surface ${through}: ${withPeriod(text.subject)}`;
        task = {
            lenses: lenses as Lens[],
            ...(target === null ? {} : { inScope: [target], ...(frozen(target) ? { unfreeze: [config.auditDirectory] } : {}) }),
            steps: [
                readRequest('the surface, and the rules that a finding cites'),
                named.length > 0 ? `Audit these paths, and the code that reaches them: ${named.join(', ')}.` : 'Name the entry points and the flows of the surface, and audit them.',
                target === null ? 'Put the report in the result\'s summary. Change no file.' : `Write the report to ${target}. Change no other file.`,
                'List every finding in the result\'s findings, with fixed false.',
            ],
            outcomes: ['Each finding gives its file and line, its evidence, and the smallest fix.', 'Each clean area says what was checked.'],
            ...(target === null ? {} : { checks: [`test -s ${target}`] }),
        };
    }

    const tail = settled.tasks.slice(1).map((entry, index): Task => (entry.role === 'audit'
        ? {
            id: entry.id, title: entry.title, mode: entry.mode, ...settings(entry), allowed: 'read-only',
            goal: index === 0 ? 'Each defect in the work that the risk bar sends to a fix or to a person is a finding, and no file changes.' : 'Each defect in the fixes of the first remediation is a finding, and no file changes.',
            steps: [index === 0 ? `Audit the commits of ${main.id} against the punch list's goal and the operator's request in ${requestFile}.` : 'Audit the commits of the remediation before you.'],
            outcomes: ['Each finding gives its place, its conditions, and its effect.'],
        }
        : {
            id: entry.id, title: entry.title, mode: entry.mode, ...settings(entry), allowed: 'code',
            goal: 'Each finding of the audit before this task is fixed with its own test and commit, or disputed with evidence.',
            steps: ['Confirm each finding of the audit with a test, and fix each one that holds.'],
            outcomes: ['Each finding of the audit has a status in findingReview.'],
            checks: config.gate,
        }));
    const punchList: PunchList = {
        schemaVersion: 1,
        id,
        kind: kind.kind,
        after,
        title,
        goal,
        authority: [{ path: requestFile, governs: 'what the operator asked for' }],
        ...extra,
        tasks: [{ id: main.id, title: main.title, mode: main.mode, ...settings(main), goal, allowed: settled.allowed, ...task }, ...tail],
    };
    const fields: [string, string][] = [
        ['Kind of work', `${kind.name} (${kind.mode})`],
        ['Asked on', now.toISOString()],
        ...(has('subject') ? [[has('subject')!.label, text.subject] as [string, string]] : []),
        ...(has('spec') ? [['The spec', spec] as [string, string]] : []),
        ...(has('lenses') ? [['Lenses', lenses.join(', ')] as [string, string]] : []),
        ...(has('domains') && chosenDomains.length > 0 ? [['Domains', chosenDomains.join(', ')] as [string, string]] : []),
        ...(has('paths') && named.length > 0 ? [[has('paths')!.label, named.join(', ')] as [string, string]] : []),
        ...(has('output') ? [[has('output')!.label, has('output')!.choices!.find((choice) => choice.value === output)!.label] as [string, string]] : []),
    ];
    const request = [
        ...fields.map(([label, value]) => `${label}: ${value}`),
        ...(text.brief === '' ? [] : ['', `${has('brief')?.label ?? 'The request'}:`, '', text.brief]),
        '',
    ].join('\n');

    // Each problem that lad validate finds without the files, such as two tasks from one vendor. lad run checks the paths when the files exist.
    const report = validatePunchListText(JSON.stringify(punchList), { defaultProfile: config.defaultProfile, repository: config.settings });
    const refused = report.findings.filter((finding) => finding.severity !== 'warning').map((finding) => `${finding.where}: ${finding.message}`);

    if (refused.length > 0) return { plan: null, problems: refused, tasks: settled.tasks };

    return {
        plan: {
            kind: kind.id, id, title, base: config.base, output: target,
            branch: changesNothing(punchList) ? null : branchName(punchList),
            after: changesNothing(punchList) ? null : after,
            tasks: settled.tasks, punchList, request, directory, file, requestFile,
        },
        problems: [],
        tasks: settled.tasks,
    };
}

/** Writes the request and the punch list of a plan to the repository's state directory. Returns the punch list's path. */
export function writeStart(plan: StartPlan): string {
    mkdirSync(plan.directory, { recursive: true });
    writeFileSync(plan.requestFile, plan.request);
    writeFileSync(plan.file, `${JSON.stringify(plan.punchList, null, 2)}\n`);

    return plan.file;
}

/** Removes what writeStart wrote, for a run that could not start, so the same request gets the same branch name again. */
export function discardStart(plan: Pick<StartPlan, 'directory'>): void {
    rmSync(plan.directory, { recursive: true, force: true });
}

/**
 * Everything the page and lad start show before a request exists: each kind of work with what it needs and what it
 * leaves, the tasks its run has with the model of each, the kinds that start from another place, and the playbooks
 * that only check. The words of each playbook, lens, and domain come from its own file in guidance.
 */
export function startView(repository: string): Record<string, unknown> {
    const config = loadRepositoryConfig(repository);
    const modeOf = (mode: Mode): { id: string; applies: string } => frontmatter('modes', mode);

    return {
        base: config.base,
        directories: { specs: config.specDirectory, punchLists: config.punchListDirectory, audits: config.auditDirectory },
        specs: specFiles(repository, config),
        lenses: guidanceNames('lenses').map((name) => ({ ...frontmatter('lenses', name), name: guidanceWords(name) })),
        domains: guidanceNames('domains').map((name) => ({ ...frontmatter('domains', name), name: guidanceWords(name) })),
        kinds: kindSpecs.map((kind) => {
            const settled = settle(kind, config, { kind: kind.id });

            return {
                id: kind.id, mode: kind.mode, group: kind.group, name: kind.name, does: modeOf(kind.mode).applies, give: kind.give, get: kind.get, instead: kind.instead,
                fields: kind.fields, tasks: settled.tasks, problems: settled.problems,
                // A fix that a remediation claims needs the adapter, so a run that changes code can stop at its end without one.
                warning: settled.checked && config.requirementTests === null ? 'ladstack.json has no requirementTests, so the runner can\'t prove a fix that the remediation makes. Add it before a run that changes code.' : null,
            };
        }),
        elsewhere: elsewhere.map((entry) => ({ ...entry, does: entry.mode === null ? 'Run the tasks of a punch list in order, one agent session for each task.' : modeOf(entry.mode).applies })),
        checks: checkingModes.map((mode) => ({ mode, does: modeOf(mode).applies })),
    };
}

/** The kinds of work for lad start, one line each. */
export function kindLines(): string[] {
    const width = Math.max(...kindSpecs.map((kind) => kind.id.length));

    return kindSpecs.map((kind) => `  ${kind.id.padEnd(width)}  ${kind.name}. Give ${kind.give.charAt(0).toLowerCase()}${kind.give.slice(1)}`);
}

export const workKindIds = (): string[] => kindSpecs.map((kind) => kind.id);

/** The kinds that take each option of lad start, for its usage. */
export function kindsWith(field: FieldId): string[] {
    return kindSpecs.filter((kind) => kind.fields.some((entry) => entry.id === field)).map((kind) => kind.id);
}

/** The values of a kind's output option, the default first, or none. */
export function outputChoices(kindId: string): string[] {
    return kindSpecs.find((kind) => kind.id === kindId)?.fields.find((field) => field.id === 'output')?.choices?.map((choice) => choice.value) ?? [];
}
