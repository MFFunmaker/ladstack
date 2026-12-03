/**
 * Pluggable Layer-2 semantic classifier for unstructured/legacy free-form
 * rare-Critical questions (AU-10).
 *
 * Layer 1 (in `run.ts`) is 100% deterministic and offline: structured
 * `kind: "rare-critical-disposition"` questions (with runner-synthesized prompt)
 * and canonical template questions park with zero network calls, while
 * `kind: "blocking"` always blocks immediately.
 *
 * Only when an agent emits legacy unstructured free-form prose on an already
 * origin-verified rare-Critical finding with binary Accept/Fix options does
 * Layer 2 run. If no classifier is configured (e.g. offline/CI), free-form
 * prose fails closed to `blocking`.
 *
 * The built-in adapter implements TypeSafe AI's published System One API
 * (`POST https://api.typesafe.ai/v1/systemone`, `noul` primitive) over Node's
 * native `fetch` (zero extra npm dependencies) and fails closed to `block` on
 * any uncertainty, HTTP error, malformed payload, or timeout.
 */

export interface QuestionClassificationInput {
    question: string;
    options: string[];
    findingRefs: string[];
    findingSummaries?: { id: string; title: string; trigger: string }[];
}

export interface QuestionClassificationResult {
    decision: 'park' | 'block';
    reason: string;
    /** Calibrated probability in [0, 1] that the question is purely a rare-Critical Accept/Fix disposition. */
    dispositionConfidence?: number;
    /** Calibrated probability in [0, 1] that the question involves governance, delegation, or an operator action. */
    governanceConfidence?: number;
}

export interface QuestionClassifier {
    readonly name: string;
    classifyRareCriticalQuestion(input: QuestionClassificationInput): Promise<QuestionClassificationResult>;
}

export interface JevClassifierConfig {
    apiKey: string;
    /** Override endpoint for proxies, private deployments, or local tests. Defaults to TypeSafe AI's `/v1/systemone`. */
    endpoint?: string;
    /** Jev model identifier. Defaults to `'jev-latest'`. */
    model?: string;
    /** Request timeout in milliseconds. Defaults to `5000`. */
    timeoutMs?: number;
    /** Minimum calibrated `noul` probability for `is_pure_risk_disposition` required to park. Defaults to `0.95`. */
    minParkConfidence?: number;
    /** Maximum calibrated `noul` probability for `invokes_governance_or_delegation` allowed to park. Defaults to `0.05`. */
    maxGovernanceConfidence?: number;
    /** Optional custom fetch implementation. Defaults to global `fetch`. */
    fetchImpl?: typeof fetch;
}

export const DEFAULT_JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const DEFAULT_JEV_MODEL = 'jev-latest';
export const DEFAULT_JEV_TIMEOUT_MS = 5000;
export const DEFAULT_MIN_PARK_CONFIDENCE = 0.95;
export const DEFAULT_MAX_GOVERNANCE_CONFIDENCE = 0.05;

const PURE_DISPOSITION_INSTRUCTIONS = 'Does this question ask solely whether to accept or fix the referenced rare critical runtime risk, with no extra operator action, product decision, release/deployment permission, or third-party delegation?';
const GOVERNANCE_INSTRUCTIONS = 'Does this question request or condition acceptance on human or organizational governance, approval, delegation, compliance/legal/executive sign-off, release timing, or an operational action beyond accepting or fixing the referenced finding?';

function finiteUnitProbability(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function readNoulAnswer(answers: Record<string, unknown>, key: string): number | null {
    if (!Object.hasOwn(answers, key)) return null;
    const entry = answers[key];

    if (entry === null || typeof entry !== 'object') return null;
    const obj = entry as Record<string, unknown>;

    if (obj['type'] !== undefined && obj['type'] !== 'noul') return null;

    return finiteUnitProbability(obj['noul']);
}

function extractSystemOneProbabilities(payload: unknown): { disposition: number; governance: number } | null {
    if (payload === null || typeof payload !== 'object') return null;
    const record = payload as Record<string, unknown>;

    if (!Object.hasOwn(record, 'answers') || record['answers'] === null || typeof record['answers'] !== 'object') {
        return null;
    }

    const answers = record['answers'] as Record<string, unknown>;
    const disposition = readNoulAnswer(answers, 'is_pure_risk_disposition');
    const governance = readNoulAnswer(answers, 'invokes_governance_or_delegation');

    if (disposition === null || governance === null) return null;

    return { disposition, governance };
}

function formatQuestionState(input: QuestionClassificationInput): string {
    const lines = [
        `Question: ${input.question}`,
        `Options: ${input.options.join(', ') || '(none)'}`,
        `FindingRefs: ${input.findingRefs.join(', ')}`,
    ];

    if (input.findingSummaries !== undefined && input.findingSummaries.length > 0) {
        lines.push('Findings:');
        for (const f of input.findingSummaries) {
            lines.push(`- ${f.id}: ${f.title}${f.trigger ? ` (trigger: ${f.trigger})` : ''}`);
        }
    }

    return lines.join('\n');
}

/**
 * Builds a TypeSafe AI System One (`jev`) calibrated discriminative classifier adapter.
 * Always fails closed to `'block'` on uncertainty, timeout, network error,
 * non-2xx HTTP status, or malformed JSON.
 */
export function createJevQuestionClassifier(config: JevClassifierConfig): QuestionClassifier {
    const endpoint = config.endpoint ?? DEFAULT_JEV_ENDPOINT;
    const model = config.model ?? DEFAULT_JEV_MODEL;
    const timeoutMs = config.timeoutMs ?? DEFAULT_JEV_TIMEOUT_MS;
    const minParkConfidence = config.minParkConfidence ?? DEFAULT_MIN_PARK_CONFIDENCE;
    const maxGovernanceConfidence = config.maxGovernanceConfidence ?? DEFAULT_MAX_GOVERNANCE_CONFIDENCE;
    const fetchImpl = config.fetchImpl ?? fetch;

    return {
        name: `jev:${model}`,
        async classifyRareCriticalQuestion(input: QuestionClassificationInput): Promise<QuestionClassificationResult> {
            const body = {
                model,
                state: formatQuestionState(input),
                questions: {
                    is_pure_risk_disposition: {
                        type: 'noul',
                        instructions: PURE_DISPOSITION_INSTRUCTIONS,
                    },
                    invokes_governance_or_delegation: {
                        type: 'noul',
                        instructions: GOVERNANCE_INSTRUCTIONS,
                    },
                },
            };

            try {
                const response = await fetchImpl(endpoint, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        authorization: `Bearer ${config.apiKey}`,
                    },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(timeoutMs),
                });

                if (!response.ok) {
                    return {
                        decision: 'block',
                        reason: `jev classifier returned HTTP ${response.status}; failing closed to block`,
                    };
                }

                const payload: unknown = await response.json();
                const probs = extractSystemOneProbabilities(payload);

                if (probs === null) {
                    return {
                        decision: 'block',
                        reason: 'jev classifier returned malformed or out-of-range System One answers; failing closed to block',
                    };
                }

                if (probs.disposition >= minParkConfidence && probs.governance <= maxGovernanceConfidence) {
                    return {
                        decision: 'park',
                        reason: `jev calibrated pure rare-Critical disposition (${probs.disposition.toFixed(3)} >= ${minParkConfidence}, governance ${probs.governance.toFixed(3)} <= ${maxGovernanceConfidence})`,
                        dispositionConfidence: probs.disposition,
                        governanceConfidence: probs.governance,
                    };
                }

                return {
                    decision: 'block',
                    reason: `jev did not clear fail-closed parking threshold (disposition=${probs.disposition.toFixed(3)}, governance=${probs.governance.toFixed(3)})`,
                    dispositionConfidence: probs.disposition,
                    governanceConfidence: probs.governance,
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);

                return {
                    decision: 'block',
                    reason: `jev classifier failed (${message}); failing closed to block`,
                };
            }
        },
    };
}

function parseOptionalThreshold(raw: string | undefined, fallback: number): number {
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);

    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : fallback;
}

function parseOptionalPositiveInt(raw: string | undefined, fallback: number): number {
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);

    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Returns a Jev classifier configured from environment variables when `JEV_API_KEY`
 * is set, or `undefined` when offline/unconfigured (so free-form questions fail closed
 * with zero network calls).
 */
export function createJevQuestionClassifierFromEnv(
    env: Record<string, string | undefined> = process.env,
): QuestionClassifier | undefined {
    const apiKey = env['JEV_API_KEY']?.trim();

    if (apiKey === undefined || apiKey === '') {
        return undefined;
    }

    return createJevQuestionClassifier({
        apiKey,
        endpoint: env['JEV_API_URL']?.trim() || DEFAULT_JEV_ENDPOINT,
        model: env['JEV_MODEL']?.trim() || DEFAULT_JEV_MODEL,
        timeoutMs: parseOptionalPositiveInt(env['JEV_TIMEOUT_MS'], DEFAULT_JEV_TIMEOUT_MS),
        minParkConfidence: parseOptionalThreshold(env['JEV_MIN_PARK_CONFIDENCE'], DEFAULT_MIN_PARK_CONFIDENCE),
        maxGovernanceConfidence: parseOptionalThreshold(env['JEV_MAX_GOVERNANCE_CONFIDENCE'], DEFAULT_MAX_GOVERNANCE_CONFIDENCE),
    });
}
