import { readFileSync } from 'node:fs';
import type { Allowed } from './punch-list.ts';

export type CliRuntime = 'claude' | 'codex' | 'agy' | 'grok';
export type Runtime = CliRuntime | 'endpoint';

/** The program name of each CLI runtime. Keyed strictly by CliRuntime (endpoint has no CLI binary). */
export const runtimeCommand: Record<CliRuntime, string> = { claude: 'claude', codex: 'codex', agy: 'agy', grok: 'grok' };

export type EndpointTier = '2A' | '2B';
export type EndpointInference = 'fixed' | 'native-effort';

export interface EndpointBinding {
    origin: string;
    credentialEnv: string | null;
    qualification: string | null;
    requestsPerMinute: number;
}

export interface OpenWeightsConfig {
    mode: 'pure' | 'hybrid' | 'offline';
    bindings: Readonly<Record<string, EndpointBinding>>;
    allowedOrigins: readonly string[];
    maxLocalInferenceConcurrency: number;
    maxHostedInferenceConcurrency: number;
    maxVerifierConcurrency: number;
    maxCandidates: number;
    maxCalls: number;
    maxOutputTokensPerCall: number;
    maxElapsedMs: number;
    maxSpendMicroUsd: number;
    gpuReserveMiB: number;
    hostReserveMiB: number;
}

export interface QualificationRecord {
    deploymentDigest: string;
    model: string;
    producer: string;
    hostingProvider: string;
    family: string;
    revision: string;
    quantization: string | null;
    tokenizerDigest: string;
    chatTemplateDigest: string;
    serverBuild: string;
    structuredMode: 'json_schema' | 'tool_call' | 'grammar';
    maxContextTokens: number;
    maxOutputTokensField: 'max_completion_tokens' | 'max_tokens';
    cancellationAdapter: 'http-abort-status' | 'worker-supervision';
    roles: readonly string[];
    priceRevision: string;
    inputMicroUsdPerMillion: number;
    cachedInputMicroUsdPerMillion: number;
    outputMicroUsdPerMillion: number;
    measuredPeakVramBytes: number;
    measuredPeakHostBytes: number;
}

export interface Profile {
    id: string;
    vendor: string;
    runtime: Runtime;
    /** null until the model ID is confirmed (or resolved via a qualified endpoint binding); such a profile can't run. */
    model: string | null;
    /** The reasoning effort a task uses when nothing else names one. Never below high; `fixed` only for qualified fixed endpoints. */
    effort: string;
    /** Every effort level this model accepts, lowest first. A task may use any of them. */
    efforts: string[];
    /** Endpoint binding name in `ladstack.json`'s `openWeights.bindings` (endpoint runtime only). */
    binding?: string;
    /** Endpoint tier (`2A` hosted open weights, `2B` local open weights). */
    tier?: EndpointTier;
    /** Whether the endpoint uses fixed inference (no synthetic reasoning parameter) or native effort. */
    inference?: EndpointInference;
    /** Resolved signed qualification digest once bound to a qualified concrete deployment. */
    deploymentDigest?: string;
}

/** How the agents of one task run. */
export interface AgentSettings {
    /** The main agent: a profile ID. */
    profile: string;
    /** The main agent's effort: one of its profile's efforts. */
    effort: string;
    /** The profile whose model every subagent uses, or null to leave the choice to the runtime. It has the main agent's runtime. */
    subagentProfile: string | null;
    /** The subagents' effort, or null for the main agent's effort. */
    subagentEffort: string | null;
}

/** The fields of AgentSettings that one source names: a task, the command line, a punch list's defaults, or the repository. */
export type SettingsLayer = Partial<AgentSettings>;

/**
 * Effort levels below high. No profile uses one, and no profile leaves the effort to the
 * runtime's default, which can be one of these: the coding work too frequently needs high.
 */
const belowHigh: ReadonlySet<string> = new Set(['none', 'minimal', 'low', 'medium']);

/** Runtimes with a driver. Grok Build's comes after the first real queue. */
export const drivenRuntimes: ReadonlySet<Runtime> = new Set(['claude', 'codex', 'agy', 'endpoint']);

const registry = JSON.parse(readFileSync(new URL('../profiles.json', import.meta.url), 'utf8')) as Record<string, Omit<Profile, 'id'>>;

for (const [id, entry] of Object.entries(registry)) {
    const problem = effortProblem(entry.effort);

    if (problem !== null) {
        throw new Error(`runner/profiles.json: profile "${id}" ${problem}`);
    }

    if (!Array.isArray(entry.efforts) || !entry.efforts.includes(entry.effort) || entry.efforts.some((effort) => effortProblem(effort) !== null)) {
        throw new Error(`runner/profiles.json: profile "${id}" must list its efforts, all at high or above, and its own effort must be one of them`);
    }
}

/** Why an effort value is not allowed in a profile, or null when it is allowed. */
export function effortProblem(effort: unknown): string | null {
    if (typeof effort !== 'string' || effort.trim() === '') {
        return 'must name its effort; the runtime default can be below high';
    }

    return belowHigh.has(effort) ? `has effort "${effort}"; no profile runs below high` : null;
}

export function findProfile(id: string): Profile | undefined {
    const entry = registry[id];

    return entry === undefined ? undefined : { id, ...entry };
}

export function profileIds(): string[] {
    return Object.keys(registry);
}

/** Every profile, in the registry's order. */
export function allProfiles(): Profile[] {
    return Object.keys(registry).map((id) => ({ id, ...registry[id]! }));
}

/**
 * One task's settings from its sources, the most specific first. For each field, the first source
 * that names it wins. When no source names an effort, the main agent uses its profile's own effort.
 * settingsProblems then rejects an effort that the chosen model doesn't take; the runner never
 * replaces a chosen value with another one.
 */
export function resolveSettings(
    layers: SettingsLayer[],
    options?: {
        openWeights?: OpenWeightsConfig | null;
        qualifications?: Readonly<Record<string, QualificationRecord>>;
    },
): AgentSettings {
    const first = <K extends keyof AgentSettings>(key: K): AgentSettings[K] | undefined => layers.find((layer) => layer[key] !== undefined)?.[key];
    const profile = first('profile') ?? '';
    const raw = findProfile(profile);
    let effective = raw;

    if (raw?.runtime === 'endpoint' && options !== undefined) {
        const resolved = resolveEndpointProfile(raw, options.openWeights, options.qualifications);

        if (resolved.ok) {
            effective = resolved.profile;
        }
    }

    return {
        profile,
        effort: first('effort') ?? effective?.effort ?? '',
        subagentProfile: first('subagentProfile') ?? null,
        subagentEffort: first('subagentEffort') ?? null,
    };
}

/** Why a task's settings can't run, one sentence for each problem. Each sentence lists the values that are allowed. */
export function settingsProblems(
    settings: AgentSettings,
    options?: {
        openWeights?: OpenWeightsConfig | null;
        qualifications?: Readonly<Record<string, QualificationRecord>>;
    },
): string[] {
    const rawMain = findProfile(settings.profile);

    if (rawMain === undefined) {
        return [`profile "${settings.profile}" is unknown; the profiles are ${profileIds().join(', ')}`];
    }

    let main = rawMain;
    const problems: string[] = [];

    if (main.runtime === 'endpoint') {
        const resolved = resolveEndpointProfile(main, options?.openWeights, options?.qualifications);

        if (!resolved.ok) {
            problems.push(resolved.reason);
        } else {
            main = resolved.profile;
        }
    }

    const sub = settings.subagentProfile === null ? main : findProfile(settings.subagentProfile);

    if (!main.efforts.includes(settings.effort)) {
        problems.push(`effort "${settings.effort}" is not one that ${main.id} takes; its efforts are ${main.efforts.join(', ')}`);
    }

    if (sub === undefined) {
        problems.push(`subagent profile "${settings.subagentProfile}" is unknown; the profiles for ${main.runtime} are ${subagentProfileIds(main).join(', ')}`);
    } else if (sub.runtime !== main.runtime) {
        problems.push(`subagent profile "${sub.id}" runs on ${sub.runtime}, but the main agent runs on ${main.runtime}; the profiles for ${main.runtime} are ${subagentProfileIds(main).join(', ')}`);
    } else if (sub.model === null && sub.runtime !== 'endpoint') {
        problems.push(`subagent profile "${sub.id}" has no confirmed model ID`);
    } else if (settings.subagentEffort !== null && !sub.efforts.includes(settings.subagentEffort)) {
        problems.push(`subagent effort "${settings.subagentEffort}" is not one that ${sub.id} takes; its efforts are ${sub.efforts.join(', ')}`);
    }

    const abilities = runtimeAbilities[main.runtime];

    if (settings.subagentProfile !== null && !abilities.subagentModel) {
        problems.push(`the runner can't set the model of subagents on ${main.runtime}; leave the subagent profile out`);
    }

    if (settings.subagentEffort !== null && settings.subagentEffort !== settings.effort && !abilities.subagentEffort) {
        problems.push(`subagents on ${main.runtime} take the main agent's effort, ${settings.effort}; leave the subagent effort out`);
    }

    return problems;
}

/**
 * What the runner can set on each runtime. A setting that a runtime can't enforce is refused, so that
 * a run never records a choice that the agents did not get.
 */
export const runtimeAbilities: Record<Runtime, {
    /** The runner can name the model that subagents use. */
    subagentModel: boolean;
    /** The runner can give subagents an effort that differs from the main agent's. */
    subagentEffort: boolean;
    /** The agent can receive a message while its turn runs. Without this, a message waits for the turn to end, or stops the turn. */
    liveMessages: boolean;
    /** The runtime driver can enforce read-only role confinement without granting write/commit capabilities. */
    readOnlyEnforcement: boolean;
}> = {
    // From Claude Code's documentation and one test: CLAUDE_CODE_SUBAGENT_MODEL with CLAUDE_CODE_SUBAGENT_MODEL_FORCE, and a second
    // user message on stream-json input. CLAUDE_CODE_EFFORT_LEVEL sets one effort for the main agent and its subagents.
    claude: { subagentModel: true, subagentEffort: false, liveMessages: true, readOnlyEnforcement: true },
    // From the source of Codex 0.169: agents.default_subagent_model and agents.default_subagent_reasoning_effort. They are defaults; the
    // main agent can name another model or effort when it starts a subagent, so the task prompt tells it not to. codex exec reads
    // its input one time, so a message waits for the end of the turn.
    codex: { subagentModel: true, subagentEffort: true, liveMessages: false, readOnlyEnforcement: true },
    // From agy 1.5.12 and five tests: a subagent runs on the main agent's model, and no setting names another. A message
    // sent on agy's input during a turn waits for the turn to end, so the runner sends it as the next turn's message.
    agy: { subagentModel: false, subagentEffort: false, liveMessages: false, readOnlyEnforcement: true },
    grok: { subagentModel: false, subagentEffort: false, liveMessages: false, readOnlyEnforcement: false },
    endpoint: { subagentModel: false, subagentEffort: false, liveMessages: false, readOnlyEnforcement: true },
};

/** The profiles a main agent's subagents can use: those of its runtime that have a model ID. */
export function subagentProfileIds(main: Profile): string[] {
    return allProfiles().filter((profile) => profile.runtime === main.runtime && profile.model !== null).map((profile) => profile.id);
}

/** Why a profile can't run yet, or null when it can. */
export function unrunnableReason(profile: Profile): string | null {
    if (profile.runtime === 'endpoint' && (profile.model === null || profile.deploymentDigest === undefined)) {
        return `endpoint profile "${profile.id}" is an unbound stub (requires a qualified repository binding)`;
    }

    if (profile.model === null) {
        return `profile "${profile.id}" has no confirmed model ID`;
    }

    if (!drivenRuntimes.has(profile.runtime)) {
        return `profile "${profile.id}" runs on ${profile.runtime}, which has no driver yet`;
    }

    if (profile.effort === 'fixed' && (profile.runtime !== 'endpoint' || profile.inference !== 'fixed')) {
        return `profile "${profile.id}" uses effort "fixed" which is only permitted on qualified fixed-inference endpoints`;
    }

    return null;
}

/**
 * Validates that an unknown JSON value satisfies every required field and invariant of a signed
 * `QualificationRecord` (PL-2 R-1). Returns a descriptive problem string, or `null` when valid.
 */
export function qualificationRecordProblem(value: unknown): string | null {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return 'record must be a non-null JSON object';
    }

    const rec = value as Record<string, unknown>;
    const requiredStrings = [
        'deploymentDigest',
        'model',
        'producer',
        'hostingProvider',
        'family',
        'revision',
        'tokenizerDigest',
        'chatTemplateDigest',
        'serverBuild',
        'priceRevision',
    ] as const;

    for (const key of requiredStrings) {
        const val = rec[key];

        if (typeof val !== 'string' || val.trim() === '') {
            return `missing or empty string field "${key}"`;
        }
    }

    if (rec['quantization'] !== null && (typeof rec['quantization'] !== 'string' || rec['quantization'].trim() === '')) {
        return 'field "quantization" must be null or a non-empty string';
    }

    if (rec['structuredMode'] !== 'json_schema' && rec['structuredMode'] !== 'tool_call' && rec['structuredMode'] !== 'grammar') {
        return 'field "structuredMode" must be json_schema, tool_call, or grammar';
    }

    if (typeof rec['maxContextTokens'] !== 'number' || !Number.isInteger(rec['maxContextTokens']) || rec['maxContextTokens'] <= 0) {
        return 'field "maxContextTokens" must be a positive integer';
    }

    if (rec['maxOutputTokensField'] !== 'max_completion_tokens' && rec['maxOutputTokensField'] !== 'max_tokens') {
        return 'field "maxOutputTokensField" must be max_completion_tokens or max_tokens';
    }

    if (rec['cancellationAdapter'] !== 'http-abort-status' && rec['cancellationAdapter'] !== 'worker-supervision') {
        return 'field "cancellationAdapter" must be http-abort-status or worker-supervision';
    }

    if (!Array.isArray(rec['roles']) || rec['roles'].length === 0 || !rec['roles'].every((r) => typeof r === 'string' && r.trim() !== '')) {
        return 'field "roles" must be a non-empty array of non-empty strings';
    }

    const nonNegNumbers = [
        'inputMicroUsdPerMillion',
        'cachedInputMicroUsdPerMillion',
        'outputMicroUsdPerMillion',
        'measuredPeakVramBytes',
        'measuredPeakHostBytes',
    ] as const;

    for (const key of nonNegNumbers) {
        const val = rec[key];

        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
            return `field "${key}" must be a finite non-negative number`;
        }
    }

    return null;
}

/** Type guard verifying that `value` is a complete, valid `QualificationRecord` (PL-2 R-1). */
export function isValidQualificationRecord(value: unknown): value is QualificationRecord {
    return qualificationRecordProblem(value) === null;
}

/**
 * Resolves an endpoint profile stub against repository `openWeights` bindings and signed
 * `QualificationRecord`s BEFORE `settingsProblems`, `planRun`, bench, extension, live settings,
 * or watch continuation (PL-2 R-1). An unbound or unqualified stub is rejected.
 */
export function resolveEndpointProfile(
    profile: Profile,
    openWeights: OpenWeightsConfig | null | undefined,
    qualifications: Readonly<Record<string, QualificationRecord>> = {},
): { ok: true; profile: Profile; binding: EndpointBinding; qualification: QualificationRecord } | { ok: false; reason: string } {
    if (profile.runtime !== 'endpoint') {
        return { ok: false, reason: `profile "${profile.id}" is not an endpoint profile` };
    }

    if (openWeights === null || openWeights === undefined) {
        return { ok: false, reason: `endpoint profile "${profile.id}" requires openWeights configuration in ladstack.json` };
    }

    const bindingName = profile.binding;

    if (bindingName === undefined || !Object.hasOwn(openWeights.bindings, bindingName)) {
        return { ok: false, reason: `endpoint profile "${profile.id}" references unknown binding "${bindingName ?? ''}"` };
    }

    const binding = openWeights.bindings[bindingName]!;

    if (!openWeights.allowedOrigins.includes(binding.origin)) {
        return { ok: false, reason: `binding "${bindingName}" origin "${binding.origin}" is not in openWeights.allowedOrigins` };
    }

    if (binding.qualification === null) {
        return { ok: false, reason: `binding "${bindingName}" has null qualification digest (stub disabled)` };
    }

    const qualification = Object.prototype.hasOwnProperty.call(qualifications, binding.qualification)
        ? qualifications[binding.qualification]
        : undefined;

    if (qualification === undefined) {
        return { ok: false, reason: `binding "${bindingName}" qualification "${binding.qualification}" has no signed QualificationRecord` };
    }

    const recordProblem = qualificationRecordProblem(qualification);

    if (recordProblem !== null) {
        return { ok: false, reason: `binding "${bindingName}" QualificationRecord is invalid: ${recordProblem}` };
    }

    if (qualification.deploymentDigest !== binding.qualification) {
        return { ok: false, reason: `binding "${bindingName}" qualification digest mismatch` };
    }

    if (profile.effort === 'fixed' && profile.inference !== 'fixed') {
        return { ok: false, reason: `profile "${profile.id}" cannot use effort "fixed" without inference="fixed"` };
    }

    const resolved: Profile = {
        ...profile,
        model: qualification.model,
        deploymentDigest: qualification.deploymentDigest,
    };

    return { ok: true, profile: resolved, binding, qualification };
}

/** Why a profile cannot launch a task with the declared authority (`allowed`), or null when eligible. */
export function roleEligibilityProblem(profile: Profile, allowed: Allowed): string | null {
    const base = unrunnableReason(profile);

    if (base !== null) return base;

    if (allowed === 'read-only' && !runtimeAbilities[profile.runtime].readOnlyEnforcement) {
        return `runtime "${profile.runtime}" cannot enforce read-only confinement for profile "${profile.id}"`;
    }

    return null;
}
