import type { Git } from './git.ts';
import type { Package } from './punch-list.ts';

export interface DependencyReport {
    /** Packages added to a manifest that the punch list didn't plan, as "manager name". */
    unplanned: string[];
    /** Code that runs at install time: a newly allowed Composer plugin or an npm package with install scripts. */
    installTime: string[];
    composerLockChanged: boolean;
    npmLockChanged: boolean;
}

function packageNames(json: string | null, sections: string[]): Set<string> {
    if (json === null) {
        return new Set();
    }

    const document = JSON.parse(json) as Record<string, Record<string, unknown> | undefined>;

    return new Set(sections.flatMap((section) => Object.keys(document[section] ?? {})));
}

function allowedPlugins(json: string | null): Set<string> {
    if (json === null) {
        return new Set();
    }

    const plugins = ((JSON.parse(json) as { config?: { 'allow-plugins'?: Record<string, unknown> | boolean } }).config?.['allow-plugins']) ?? {};

    return new Set(typeof plugins === 'object' ? Object.entries(plugins).filter(([, allowed]) => allowed === true).map(([name]) => name) : []);
}

function installScriptPackages(lock: string | null): Set<string> {
    if (lock === null) {
        return new Set();
    }

    const packages = (JSON.parse(lock) as { packages?: Record<string, { hasInstallScript?: boolean }> }).packages ?? {};

    return new Set(Object.entries(packages).filter(([, entry]) => entry.hasInstallScript === true).map(([path]) => path.replace(/^.*node_modules\//, '')));
}

/** Compares the manifests and lockfiles at a task's start with HEAD. */
export function dependencyReport(git: Git, start: string, planned: Package[]): DependencyReport {
    const plannedNames = new Set(planned.map((entry) => `${entry.manager} ${entry.name}`));
    const added = (before: Set<string>, after: Set<string>): string[] => [...after].filter((name) => !before.has(name));
    const composerBefore = git.fileAt(start, 'composer.json');
    const composerAfter = git.fileAt('HEAD', 'composer.json');
    const npmBefore = git.fileAt(start, 'package.json');
    const npmAfter = git.fileAt('HEAD', 'package.json');
    const npmSections = ['dependencies', 'devDependencies', 'optionalDependencies'];
    const newComposer = added(packageNames(composerBefore, ['require', 'require-dev']), packageNames(composerAfter, ['require', 'require-dev']));
    const newNpm = added(packageNames(npmBefore, npmSections), packageNames(npmAfter, npmSections));

    return {
        unplanned: [...newComposer.map((name) => `composer ${name}`), ...newNpm.map((name) => `npm ${name}`)].filter((name) => !plannedNames.has(name)),
        installTime: [
            ...added(allowedPlugins(composerBefore), allowedPlugins(composerAfter)).map((name) => `Composer plugin ${name}`),
            ...added(installScriptPackages(git.fileAt(start, 'package-lock.json')), installScriptPackages(git.fileAt('HEAD', 'package-lock.json')))
                .map((name) => `npm install script in ${name}`),
        ],
        composerLockChanged: git.fileAt(start, 'composer.lock') !== git.fileAt('HEAD', 'composer.lock'),
        npmLockChanged: git.fileAt(start, 'package-lock.json') !== git.fileAt('HEAD', 'package-lock.json'),
    };
}

export type ComposerSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface ComposerAdvisory {
    package: string;
    severity: ComposerSeverity;
    title: string;
    advisoryId?: string;
    cve?: string | null;
}

export type ComposerAuditStatus = 'clean' | 'advisory' | 'blocked' | 'unavailable';

export interface ComposerAuditClassification {
    status: ComposerAuditStatus;
    advisories: ComposerAdvisory[];
    critical: string[];
    abandoned: string[];
    reason: string | null;
}

const recognizedComposerSeverities: ReadonlySet<string> = new Set(['critical', 'high', 'medium', 'low']);

interface ParsedComposerAuditReport {
    advisories: ComposerAdvisory[];
    critical: string[];
    abandoned: string[];
}

/**
 * Shared strict parser for `composer audit --format=json` reports used by BOTH
 * `classifyComposerAudit` and `criticalComposerAdvisories` (AU-30).
 * Validates root object, `advisories` shape/severities/titles, and `abandoned` shape.
 */
function parseStrictComposerAuditReport(
    output: string,
    allowLeadingNoise: boolean,
): { ok: true; report: ParsedComposerAuditReport } | { ok: false; reason: string } {
    const raw = output.trim();
    let jsonSlice: string;

    if (allowLeadingNoise) {
        const start = output.indexOf('{');

        if (start === -1) {
            return { ok: false, reason: 'composer audit output did not contain a JSON object' };
        }

        jsonSlice = output.slice(start);
    } else {
        if (raw === '' || !raw.startsWith('{')) {
            return { ok: false, reason: 'composer audit stdout did not contain a JSON object' };
        }

        jsonSlice = raw;
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(jsonSlice) as unknown;
    } catch {
        return { ok: false, reason: 'composer audit output contained malformed JSON' };
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, reason: 'composer audit JSON root must be an object' };
    }

    const record = parsed as Record<string, unknown>;

    if (!Object.prototype.hasOwnProperty.call(record, 'advisories')) {
        return { ok: false, reason: 'composer audit JSON is missing required "advisories" field' };
    }

    const advisoriesRaw = record['advisories'];
    const advisories: ComposerAdvisory[] = [];

    if (Array.isArray(advisoriesRaw)) {
        if (advisoriesRaw.length > 0) {
            return { ok: false, reason: 'composer audit "advisories" array must be empty when no advisories exist' };
        }
    } else if (advisoriesRaw !== null && typeof advisoriesRaw === 'object') {
        for (const [pkg, list] of Object.entries(advisoriesRaw as Record<string, unknown>)) {
            if (!Array.isArray(list)) {
                return { ok: false, reason: `composer audit advisories entry for "${pkg}" must be an array` };
            }

            for (const entry of list) {
                if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
                    return { ok: false, reason: `composer audit advisory item for "${pkg}" must be an object` };
                }

                const item = entry as Record<string, unknown>;
                const severity = typeof item['severity'] === 'string' ? item['severity'].toLowerCase() : '';

                if (!recognizedComposerSeverities.has(severity)) {
                    return { ok: false, reason: `composer audit reported unrecognized severity "${String(item['severity'])}" for "${pkg}"` };
                }

                const title = typeof item['title'] === 'string' && item['title'].trim() !== '' ? item['title'].trim() : '';

                if (title === '') {
                    return { ok: false, reason: `composer audit advisory for "${pkg}" is missing a title` };
                }

                advisories.push({
                    package: pkg,
                    severity: severity as ComposerSeverity,
                    title,
                    ...(typeof item['advisoryId'] === 'string' ? { advisoryId: item['advisoryId'] } : {}),
                    ...(typeof item['cve'] === 'string' || item['cve'] === null ? { cve: item['cve'] as string | null } : {}),
                });
            }
        }
    } else {
        return { ok: false, reason: 'composer audit "advisories" field has an unrecognized shape' };
    }

    const abandoned: string[] = [];

    if (Object.prototype.hasOwnProperty.call(record, 'abandoned') && record['abandoned'] !== undefined) {
        const abandonedRaw = record['abandoned'];

        if (Array.isArray(abandonedRaw)) {
            for (const item of abandonedRaw) {
                if (typeof item !== 'string' || item.trim() === '') {
                    return { ok: false, reason: 'composer audit "abandoned" array contains a non-string entry' };
                }
                abandoned.push(item.trim());
            }
        } else if (abandonedRaw !== null && typeof abandonedRaw === 'object') {
            for (const [pkg, replacement] of Object.entries(abandonedRaw as Record<string, unknown>)) {
                if (replacement !== null && typeof replacement !== 'string') {
                    return { ok: false, reason: `composer audit "abandoned" entry for "${pkg}" has an invalid replacement value` };
                }
                abandoned.push(replacement === null ? pkg : `${pkg} (replaced by ${replacement})`);
            }
        } else {
            return { ok: false, reason: 'composer audit "abandoned" field has an unrecognized shape' };
        }
    }

    const critical = advisories
        .filter((advisory) => advisory.severity === 'critical')
        .map((advisory) => `${advisory.package}: ${advisory.title}`);

    return { ok: true, report: { advisories, critical, abandoned } };
}

/**
 * Fail-closed classification of `composer audit --format=json` output.
 * Parses machine stdout independently of wrapper stderr, validates documented clean/advisory/abandoned
 * shapes and recognized severities, preserves non-critical ratings, and checks Composer's documented
 * exit bitmask (0 = clean, 1 = advisories, 2 = abandoned, 3 = advisories + abandoned).
 * Malformed JSON, truncated stdout, unrecognized severity or shape, timeout/signal, or contradictory
 * exit code yields `unavailable` (never silently treated as clean `[]`).
 */
export function classifyComposerAudit(input: {
    stdout: string;
    stderr?: string;
    exitCode: number;
    truncated?: boolean;
    timedOut?: boolean;
    signal?: NodeJS.Signals | null;
}): ComposerAuditClassification {
    const unavailable = (reason: string): ComposerAuditClassification => ({
        status: 'unavailable',
        advisories: [],
        critical: [],
        abandoned: [],
        reason,
    });

    if (input.timedOut === true) return unavailable('composer audit timed out');
    if (input.signal !== undefined && input.signal !== null) return unavailable(`composer audit terminated by signal ${input.signal}`);
    if (input.truncated === true) return unavailable('composer audit stdout was truncated');
    if (input.exitCode < 0 || input.exitCode > 3) return unavailable(`composer audit exited with invocation error code ${input.exitCode}`);

    const parsed = parseStrictComposerAuditReport(input.stdout, false);

    if (!parsed.ok) {
        return unavailable(parsed.reason);
    }

    const { advisories, critical, abandoned } = parsed.report;

    // Validate documented Composer exit bitmask: bit 0 = advisories, bit 1 = abandoned.
    const expectedExit = (advisories.length > 0 ? 1 : 0) | (abandoned.length > 0 ? 2 : 0);

    if (input.exitCode !== expectedExit) {
        return unavailable(`composer audit exit code ${input.exitCode} contradicts parsed report (expected ${expectedExit})`);
    }

    if (critical.length > 0) {
        return { status: 'blocked', advisories, critical, abandoned, reason: `${critical.length} critical advisory(s) found` };
    }

    if (advisories.length > 0 || abandoned.length > 0) {
        return { status: 'advisory', advisories, critical, abandoned, reason: null };
    }

    return { status: 'clean', advisories, critical, abandoned, reason: null };
}

/**
 * The packages a composer audit --format=json report marks critical.
 * Routes through the exact same strict report parser as `classifyComposerAudit` (AU-30),
 * rejecting malformed JSON, unrecognized `advisories` OR `abandoned` shapes, missing titles,
 * or unrecognized severities instead of silently returning `[]`.
 */
export function criticalComposerAdvisories(output: string): string[] {
    const parsed = parseStrictComposerAuditReport(output, true);

    if (!parsed.ok) {
        throw new Error(parsed.reason);
    }

    return parsed.report.critical;
}
