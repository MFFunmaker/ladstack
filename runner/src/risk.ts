/**
 * The risk bar of a repository: what the application runs on, the conditions that therefore cannot occur, and which
 * findings an agent fixes, which go to a person to judge, and which are only recorded as known limits. Without it,
 * reviews report rare cases as Critical or High, every fix gets reviewed again, and the work never ends.
 */

export type Severity = 'critical' | 'high' | 'medium' | 'low';
export type Likelihood = 'deliberate' | 'routine' | 'uncommon' | 'rare';

/**
 * fix: an agent fixes it in the run.
 * person: a person reads what it affects and how it happens, and decides whether it is a defect worth fixing.
 * record: a known limit; listed for a person, never fixed unless a person asks.
 */
export type FindingRoute = 'fix' | 'person' | 'record';

export interface RiskBar {
    /** What the application runs on and who uses it, in plain words. Agents read it to judge which conditions can occur. */
    deployment: string | null;
    /** Conditions that cannot occur in this deployment. A defect that needs one of them is not a finding. */
    impossible: string[];
    /** The likelihoods at which an agent fixes a finding of each severity. */
    fix: Record<Severity, Likelihood[]>;
    /** The likelihoods at which a finding of each severity goes to a person to judge. Every other finding is recorded. */
    person: Record<Severity, Likelihood[]>;
}

export const severities: Severity[] = ['critical', 'high', 'medium', 'low'];
export const likelihoods: Likelihood[] = ['deliberate', 'routine', 'uncommon', 'rare'];

/** Fix Critical and High findings that are not rare; send rare ones to a person; record Medium and Low ones. */
export const defaultRiskBar: RiskBar = {
    deployment: null,
    impossible: [],
    fix: { critical: ['deliberate', 'routine', 'uncommon'], high: ['deliberate', 'routine', 'uncommon'], medium: [], low: [] },
    person: { critical: ['rare'], high: ['rare'], medium: [], low: [] },
};

/** Reads ladstack.json's risk object. Returns the bar and the problems; a missing part keeps its default. */
export function parseRiskBar(raw: unknown): { bar: RiskBar; problems: string[] } {
    const problems: string[] = [];

    if (raw === undefined) return { bar: defaultRiskBar, problems };
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { bar: defaultRiskBar, problems: ['risk must be an object'] };

    const value = raw as Record<string, unknown>;
    const matrix = (key: 'fix' | 'person'): Record<Severity, Likelihood[]> => {
        const given = value[key];

        if (given === undefined) return defaultRiskBar[key];

        const result = { critical: [], high: [], medium: [], low: [] } as Record<Severity, Likelihood[]>;

        if (typeof given !== 'object' || given === null || Array.isArray(given)) {
            problems.push(`risk.${key} must map a severity to a list of likelihoods`);

            return defaultRiskBar[key];
        }

        for (const [severity, list] of Object.entries(given)) {
            if (!severities.includes(severity as Severity) || !Array.isArray(list) || !list.every((item) => likelihoods.includes(item as Likelihood))) {
                problems.push(`risk.${key}.${severity} must be a severity (${severities.join(', ')}) with a list of likelihoods (${likelihoods.join(', ')})`);
                continue;
            }

            result[severity as Severity] = list as Likelihood[];
        }

        return result;
    };

    if (value['deployment'] !== undefined && typeof value['deployment'] !== 'string') problems.push('risk.deployment must be text');
    if (value['impossible'] !== undefined && !(Array.isArray(value['impossible']) && value['impossible'].every((item) => typeof item === 'string'))) problems.push('risk.impossible must be a list of conditions');

    const bar: RiskBar = {
        deployment: typeof value['deployment'] === 'string' ? value['deployment'] : null,
        impossible: Array.isArray(value['impossible']) ? (value['impossible'] as string[]) : [],
        fix: matrix('fix'),
        person: matrix('person'),
    };

    for (const severity of severities) {
        const both = bar.fix[severity].filter((likelihood) => bar.person[severity].includes(likelihood));

        if (both.length > 0) problems.push(`risk: ${severity} at ${both.join(', ')} is both fixed and sent to a person; choose one`);
    }

    return { bar, problems };
}

/** Where a finding goes under the bar. A finding without a likelihood, from a run saved before it had one, counts as routine. */
export function findingRoute(finding: { severity: Severity; likelihood?: Likelihood | undefined }, bar: RiskBar): FindingRoute {
    const likelihood = finding.likelihood ?? 'routine';

    if (bar.fix[finding.severity].includes(likelihood)) return 'fix';
    if (bar.person[finding.severity].includes(likelihood)) return 'person';

    return 'record';
}

/**
 * Effective routing for inventory and dispatch: rare Critical findings ALWAYS enter the judge
 * inventory (`person`), even if a repository customizes its risk matrix.
 */
export function effectiveFindingRoute(finding: { severity: Severity; likelihood?: Likelihood | undefined }, bar: RiskBar): FindingRoute {
    if (finding.severity === 'critical' && finding.likelihood === 'rare') {
        return 'person';
    }

    return findingRoute(finding, bar);
}

/**
 * Whether an agent automatically fixes a finding during an in-progress run.
 * Rare Critical findings are never auto-remediated — they do not stall active work and instead hold
 * publication on one grouped candidate-bound Accept/Fix operator decision.
 */
export function autoFix(finding: { severity: Severity; likelihood?: Likelihood | undefined }, bar: RiskBar): boolean {
    return !(finding.severity === 'critical' && finding.likelihood === 'rare') && findingRoute(finding, bar) === 'fix';
}

function cells(matrix: Record<Severity, Likelihood[]>): string {
    const parts = severities.filter((severity) => matrix[severity].length > 0).map((severity) => `${severity} when ${matrix[severity].join(', ')}`);

    return parts.length === 0 ? 'none' : parts.join('; ');
}

/** The prompt section that gives every agent the deployment, the conditions that cannot occur, and the bar. */
export function riskSection(bar: RiskBar): string[] {
    return [
        '## The application and its risk bar',
        '',
        ...(bar.deployment === null ? [] : [`The application: ${bar.deployment}`, '']),
        ...(bar.impossible.length === 0
            ? []
            : [
                'These conditions cannot occur here. A defect that needs one of them is not a finding: don\'t report it, don\'t write a note about it, and don\'t write a test for it. Give only their count in your summary.',
                '',
                ...bar.impossible.map((condition) => `- ${condition}`),
                '',
            ]),
        'Rate each finding as `principles/rate-a-finding.md` says. The runner routes it by its severity and likelihood:',
        `- **Fixed in the run:** ${cells(bar.fix)}. A task that fixes findings fixes only these, and rare Critical findings are never auto-remediated.`,
        `- **Sent to a person to judge:** ${cells(bar.person)}. Rare Critical findings never pause active feature work; all unresolved Critical findings hold publication at the end on one grouped Accept/Fix decision. Report each with \`fixed\` false, and fill in \`affects\` and \`trigger\` so that a person who knows the application's screens, not its code, can decide whether it is a defect.`,
        '- **Recorded as a known limit:** every other finding. Report it with `fixed` false; nobody fixes it unless a person asks.',
        '',
        'When a choice concerns only a case that goes to a person or is recorded, take the option that matches the existing code, list it in `decisions`, and don\'t ask.',
        '',
    ];
}
