import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isValidQualificationRecord } from './profiles.ts';
import type { OpenWeightsConfig, QualificationRecord, SettingsLayer } from './profiles.ts';
import { parseRiskBar } from './risk.ts';
import type { RiskBar } from './risk.ts';
import { describeSchemaErrors, endpointShape } from './schemas.ts';
import { parseVerifierConfig } from './verifier.ts';
import type { VerifierConfig } from './verifier.ts';

export interface Caps {
    memoryMax: string;
    cpuQuota: string;
}

/** How a repository proves a requirement: where its tagged tests live, and how to run them. */
export interface RequirementTests {
    /** Directories searched for tags, relative to the repository. */
    paths: string[];
    /** A regular expression with `{id}` where the requirement ID goes. */
    tag: string;
    /**
     * A command with `{ids}` (comma-separated), `{idsPattern}` (a regex alternation), or `{ids:<prefix>}`, which repeats
     * the prefix once for each ID, as in `{ids:--group=}`.
     */
    run: string;
    /**
     * A path, which git ignores, where `run` and `runOne` write a JUnit XML report. With it the runner can tell
     * a test that fails by assertion from a test that stops with an error.
     */
    report?: string;
    /** A command with `{test}`: runs the one test with that name. The runner uses it to rerun the test of a fixed finding. */
    runOne?: string;
}

export interface RepositoryConfig {
    /** The command wrapper agents use for project commands, such as lando. */
    wrapper: string | null;
    /**
     * Directories outside the repository that a sandboxed runtime may write,
     * such as ~/.lando, which Lando writes on every command.
     */
    writableRoots: string[];
    /** The done gate: shell commands that must all pass at a task's final commit. */
    gate: string[];
    defaultProfile: string;
    /**
     * The repository's default settings as the least specific source of a task's settings: defaultProfile,
     * and the optional defaultEffort and subagents (profile, effort) of ladstack.json.
     */
    settings: SettingsLayer;
    base: string;
    requirementTests: RequirementTests | null;
    /** Path patterns no task may change, such as the test configuration and the static-analysis baseline. ladstack.json is always one. */
    frozen: string[];
    caps: Caps;
    /** Audit commands run after a lockfile changes. */
    audits: { composer: string | null; npm: string | null };
    /** Where the repository keeps its punch lists, relative to it. A punch list made from notes or from a spec goes here. */
    punchListDirectory: string;
    /** Where the repository keeps its specs, relative to it. A spec or a plan of a schema change that lad start writes goes here. */
    specDirectory: string;
    /** Where the repository keeps its audit reports, relative to it. An audit that lad start runs with a report file writes it here. */
    auditDirectory: string;
    /** The file, relative to the repository, where the owners answer domain questions. An answered question is not asked again. */
    ownerAnswers: string;
    /** What the application runs on, the conditions that can't occur there, and which findings are fixed, judged, or recorded. */
    risk: RiskBar;
    /** Optional closed Wave 1 trusted verifier registry configuration (PL-1 R-4). */
    verifier?: VerifierConfig | null;
    /** Optional closed Wave 2 open-weights endpoint bindings and budget configuration (PL-2 R-1). */
    openWeights?: OpenWeightsConfig | null;
}

export const configFileName = 'ladstack.json';

export function hasRepositoryConfig(root: string): boolean {
    return existsSync(join(root, configFileName));
}

/**
 * Reads ladstack.json. Throws with every problem when it is missing or wrong,
 * since a run cannot start without its gate.
 */
export function loadRepositoryConfig(root: string): RepositoryConfig {
    const path = join(root, configFileName);

    if (!existsSync(path)) {
        throw new Error(`${path} is missing; it names the done gate and the default profile`);
    }

    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const problems: string[] = [];
    const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

    if (!strings(raw['gate']) || raw['gate'].length === 0) problems.push('gate must be a non-empty list of commands');
    if (typeof raw['defaultProfile'] !== 'string') problems.push('defaultProfile must name a profile');
    if (raw['wrapper'] !== undefined && raw['wrapper'] !== null && typeof raw['wrapper'] !== 'string') problems.push('wrapper must be a string or null');

    const writableRoots = raw['writableRoots'] === undefined ? [] : raw['writableRoots'];

    if (!strings(writableRoots) || !writableRoots.every((root) => isAbsolute(root) || root.startsWith('~/'))) {
        problems.push('writableRoots must be a list of absolute paths or paths starting with ~/');
    }

    const requirementTests = raw['requirementTests'] as Partial<RequirementTests> | undefined;

    if (requirementTests !== undefined && (!strings(requirementTests.paths) || typeof requirementTests.tag !== 'string' || typeof requirementTests.run !== 'string')) {
        problems.push('requirementTests needs paths, tag, and run');
    }

    for (const key of ['report', 'runOne'] as const) {
        if (requirementTests?.[key] !== undefined && typeof requirementTests[key] !== 'string') problems.push(`requirementTests.${key} must be a string`);
    }

    if (typeof requirementTests?.runOne === 'string' && !requirementTests.runOne.includes('{test}')) problems.push('requirementTests.runOne must contain {test}');

    const subagents = (raw['subagents'] ?? {}) as Record<string, unknown>;

    if (raw['defaultEffort'] !== undefined && typeof raw['defaultEffort'] !== 'string') problems.push('defaultEffort must be an effort, such as high');
    if (typeof subagents !== 'object' || Array.isArray(subagents) || [subagents['profile'], subagents['effort']].some((value) => value !== undefined && typeof value !== 'string')) {
        problems.push('subagents must be an object with an optional profile and an optional effort');
    }

    const frozen = raw['frozen'] === undefined ? [] : raw['frozen'];

    if (!strings(frozen)) problems.push('frozen must be a list of path patterns');

    const punchListDirectory = raw['punchListDirectory'] ?? 'docs/punchlists';

    if (typeof punchListDirectory !== 'string' || isAbsolute(punchListDirectory) || punchListDirectory.includes('..')) {
        problems.push('punchListDirectory must be a path inside the repository, such as docs/punchlists');
    }

    const specDirectory = raw['specDirectory'] ?? 'docs/specs';
    const auditDirectory = raw['auditDirectory'] ?? 'docs/audits';

    for (const [key, value] of [['specDirectory', specDirectory], ['auditDirectory', auditDirectory]] as const) {
        if (typeof value !== 'string' || value.trim() === '' || isAbsolute(value) || value.includes('..')) {
            problems.push(`${key} must be a path inside the repository, such as ${key === 'specDirectory' ? 'docs/specs' : 'docs/audits'}`);
        }
    }

    const ownerAnswers = raw['ownerAnswers'] ?? 'docs/owner-answers.md';

    if (typeof ownerAnswers !== 'string' || isAbsolute(ownerAnswers) || ownerAnswers.includes('..')) {
        problems.push('ownerAnswers must be a path inside the repository, such as docs/owner-answers.md');
    }

    const risk = parseRiskBar(raw['risk']);

    problems.push(...risk.problems);

    let verifier: VerifierConfig | null = null;

    if (raw['verifier'] !== undefined) {
        const parsedVerifier = parseVerifierConfig(raw['verifier']);

        if (parsedVerifier.ok) {
            verifier = parsedVerifier.config;
        } else {
            problems.push(...parsedVerifier.problems);
        }
    }

    let openWeights: OpenWeightsConfig | null = null;

    if (raw['openWeights'] !== undefined) {
        if (!endpointShape(raw['openWeights'])) {
            problems.push(...describeSchemaErrors(endpointShape.errors, (pointer) => `openWeights${pointer}`));
        } else {
            openWeights = raw['openWeights'] as OpenWeightsConfig;
        }
    }

    if (problems.length > 0) {
        throw new Error(`${path}: ${problems.join('; ')}`);
    }

    const wrapper = (raw['wrapper'] as string | null | undefined) ?? null;
    const caps = (raw['caps'] ?? {}) as Partial<Caps>;
    const audits = (raw['audits'] ?? {}) as Partial<RepositoryConfig['audits']>;
    const prefix = wrapper === null ? '' : `${wrapper} `;

    return {
        wrapper,
        writableRoots: (writableRoots as string[]).map((root) => (root.startsWith('~/') ? join(homedir(), root.slice(2)) : root)),
        gate: raw['gate'] as string[],
        defaultProfile: raw['defaultProfile'] as string,
        settings: {
            profile: raw['defaultProfile'] as string,
            effort: raw['defaultEffort'] as string | undefined,
            subagentProfile: subagents['profile'] as string | undefined,
            subagentEffort: subagents['effort'] as string | undefined,
        },
        base: typeof raw['base'] === 'string' ? raw['base'] : 'develop',
        requirementTests: (requirementTests as RequirementTests | undefined) ?? null,
        frozen: [...new Set([configFileName, ...(frozen as string[])])],
        caps: { memoryMax: caps.memoryMax ?? '24G', cpuQuota: caps.cpuQuota ?? '1600%' },
        audits: {
            composer: audits.composer === undefined ? `${prefix}composer audit --format=json --locked` : audits.composer,
            npm: audits.npm === undefined ? `${prefix}npm audit --audit-level=critical` : audits.npm,
        },
        punchListDirectory: (punchListDirectory as string).replace(/\/+$/, ''),
        specDirectory: (specDirectory as string).replace(/\/+$/, ''),
        auditDirectory: (auditDirectory as string).replace(/\/+$/, ''),
        ownerAnswers: ownerAnswers as string,
        risk: risk.bar,
        ...(verifier === null ? {} : { verifier }),
        ...(openWeights === null ? {} : { openWeights }),
    };
}

/**
 * Loads trusted endpoint qualification records from `<repo>/.ladstack/qualifications.json` (or
 * `<repo>/ladstack.qualifications.json`) when present (PL-2 R-1). Returns an empty map when absent.
 */
export function loadRepositoryQualifications(repository: string): Record<string, QualificationRecord> {
    for (const rel of ['.ladstack/qualifications.json', 'ladstack.qualifications.json']) {
        const candidate = join(repository, rel);

        if (!existsSync(candidate)) continue;

        try {
            const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as unknown;

            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const validated: Record<string, QualificationRecord> = {};

                for (const [digest, entry] of Object.entries(parsed as Record<string, unknown>)) {
                    if (isValidQualificationRecord(entry) && entry.deploymentDigest === digest) {
                        validated[digest] = entry;
                    }
                }

                return validated;
            }
        } catch {
            // Invalid qualification file fails closed (empty map).
        }
    }

    return {};
}
