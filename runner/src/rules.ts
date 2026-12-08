import { digestOfJson } from './kernel.ts';
import type { AttemptKey, Digest, Oid } from './kernel.ts';
import { describeSchemaErrors, rulesShape } from './schemas.ts';

export const MAX_FINITE_CELLS = 4096;
export const MAX_FUZZ_SEQUENCE_LENGTH = 8;
export const MAX_FUZZ_SEEDS = 64;
export const MAX_FUZZ_SHRINK_REPLAYS = 64;
export const MAX_FUZZ_DURATION_MS = 5 * 60 * 1000;

export interface RuleFact {
    slot: string;
    unit: string;
    value: string;
}

export interface RuleOutcome {
    decision: 'allow' | 'refuse' | 'return';
    facts: readonly RuleFact[];
}

export interface RuleAxis {
    id: string;
    values: readonly string[];
}

export interface AxisAssignment {
    axis: string;
    value: string;
}

export interface RuleCell {
    actor: string;
    action: string;
    given: readonly AxisAssignment[];
}

export interface RuleCondition {
    axis: string;
    anyOf: readonly string[];
}

export interface RuleControl {
    id: string;
    at: RuleCell;
    authorityRef: string;
    expectedObservation: RuleOutcome;
}

export interface OwnerChoiceOption {
    id: string;
    expectedObservation: RuleOutcome;
}

export interface OwnerChoice {
    id: string;
    options: readonly OwnerChoiceOption[];
}

export interface NeighborControlRef {
    from: RuleCell;
    controlId: string;
}

export interface RuleRowBase {
    id: string;
    authorityRef: string;
    rank: number;
    actor: string;
    action: string;
    unit: string;
    precondition: readonly RuleCondition[];
    neighborControl: NeighborControlRef;
}

export type RuleRow =
    | (RuleRowBase & { expectedObservation: RuleOutcome; ownerChoice?: undefined })
    | (RuleRowBase & { ownerChoice: OwnerChoice; expectedObservation?: undefined });

export interface FiniteContract {
    version: 1;
    obligationId: string;
    publicEntry: string;
    authorityDigest: Digest;
    deploymentDigest: Digest;
    catalogDigest: Digest;
    actors: readonly string[];
    actions: readonly string[];
    axes: readonly RuleAxis[];
    controls: readonly RuleControl[];
    rows: readonly RuleRow[];
}

export interface AuthorityPassage {
    ref: string;
    digest: Digest;
    governingScope: string;
    rank: number;
    byteRange: readonly [start: number, end: number];
}

export interface DeploymentManifest {
    publicEntry: string;
    exclusions: Record<string, { authorityRef: string; reason: string }>;
}

export interface SecondObserverDerivation {
    publicEntry: string;
    axes: readonly RuleAxis[];
}

export type SlotKind = 'money' | 'duration' | 'datetime' | 'enum' | 'integer' | 'boolean' | 'string';

export interface SlotSpec {
    kind: SlotKind;
    /** Canonical unit (e.g. 'USD', 'seconds', 'rfc3339', 'enum', 'count'). */
    unit: string;
    /** For money slots: ISO 4217 code and minor-unit decimal places (e.g. 2 for cents). */
    currency?: string;
    scale?: number;
    /** For enum slots: permitted canonical values. */
    allowedValues?: readonly string[];
}

export interface ValueCatalog {
    catalogDigest: Digest;
    /** Pinned IANA timezone (e.g. 'America/Denver', 'UTC'). */
    timezone: string;
    /** Pinned DST repeated-hour policy. */
    foldPolicy: 'first' | 'second' | 'reject';
    /** Pinned DST missing-hour policy. */
    gapPolicy: 'shift_forward' | 'reject';
    /** Pinned monetary rounding mode. */
    roundingMode: 'half_up' | 'half_to_even';
    slots: Record<string, SlotSpec>;
}

export type CellReachability =
    | { kind: 'reachable'; fixtureId: string; publicInputs?: Record<string, unknown> }
    | { kind: 'excluded'; authorityRef: string; reason: string }
    | { kind: 'unknown'; reason: string };

export interface CanonicalOutcome {
    decision: 'allow' | 'refuse' | 'return';
    facts: readonly RuleFact[];
    digest: Digest;
}

export type CellDispositionKind = 'settled' | 'owner_choice' | 'contradiction' | 'gap' | 'excluded' | 'unknown';

export interface CompiledCell {
    cellKey: string;
    cell: RuleCell;
    reachability: CellReachability;
    disposition: CellDispositionKind;
    governingRowIds: readonly string[];
    shadowedRowIds: readonly string[];
    minRank: number | null;
    settledOutcome: CanonicalOutcome | null;
    ownerChoiceOptions: readonly CanonicalOutcome[];
    /** First reachable separating input in canonical order when disposition is contradiction/gap/owner_choice. */
    separatingInput: RuleCell | null;
    reason: string;
}

export interface SettledExecutionPacket {
    attemptKey: AttemptKey;
    obligationId: string;
    rowId: string;
    baseTree: Oid;
    scope: readonly string[];
    publicInputs: Record<string, unknown>;
    expectedObservation: CanonicalOutcome;
    neighborControlId: string;
    allowedCheckIds: readonly string[];
    testBinding: {
        assertionDigest: Digest;
        fixtureDigest: Digest;
        environmentId: string;
        baseTree: Oid;
    };
}

export interface CompileFiniteContractResult {
    ok: boolean;
    status: 'compiled' | 'unverified_partition' | 'invalid';
    totalCells: number;
    errors: readonly string[];
    cells: readonly CompiledCell[];
    settledCells: readonly CompiledCell[];
    unsettledCells: readonly CompiledCell[];
    contradictions: readonly CompiledCell[];
    ownerChoices: readonly CompiledCell[];
    gaps: readonly CompiledCell[];
    qualifiedNeighborControls: readonly { rowId: string; controlId: string; changedDimension: string }[];
    heldRowIds: readonly string[];
}

/** Computes canonical catalog digest over all pinned catalog semantics. */
export function computeCatalogDigest(catalog: Omit<ValueCatalog, 'catalogDigest'>): Digest {
    return digestOfJson({
        timezone: catalog.timezone,
        foldPolicy: catalog.foldPolicy,
        gapPolicy: catalog.gapPolicy,
        roundingMode: catalog.roundingMode,
        slots: catalog.slots,
    });
}

/** Exact xorshift32 generator (seeds 1..64, shifts 13, 17, 5) required by Blueprint Section 5 (PL-3 R-1). */
export function xorshift32Next(state: number): number {
    let x = state >>> 0;

    if (x === 0) x = 1;
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;

    return x >>> 0;
}

const SHA256_RE = /^[a-f0-9]{64}$/;
const VALID_FOLD_POLICIES = new Set<ValueCatalog['foldPolicy']>(['first', 'second', 'reject']);
const VALID_GAP_POLICIES = new Set<ValueCatalog['gapPolicy']>(['shift_forward', 'reject']);
const VALID_ROUNDING_MODES = new Set<ValueCatalog['roundingMode']>(['half_up', 'half_to_even']);
const RFC3339_PARTS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const ALLOWED_DATETIME_UNITS = new Set(['rfc3339', 'iso8601', 'iso', 'utc_ms', 'timestamp']);

/** Validates that a timezone string is a real IANA timezone recognized by the runtime's TZDB. */
export function isValidIanaTimezone(tz: string): boolean {
    if (typeof tz !== 'string' || tz.trim() === '' || tz !== tz.trim()) return false;
    // Reject bare fixed offsets like "+05:00" or abbreviations like "MST"
    if (/^[+-]\d/.test(tz)) return false;
    if (tz !== 'UTC' && !tz.includes('/')) return false;

    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });

        return true;
    } catch {
        return false;
    }
}

/** Parses an arbitrary-precision signed decimal string into an exact reduced BigInt fraction `{ num, den }`. */
export function parseExactDecimalFraction(raw: string): { num: bigint; den: bigint } {
    const trimmed = raw.trim();

    if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
        throw new Error(`invalid exact decimal value "${raw}"`);
    }

    const neg = trimmed.startsWith('-');
    const unsigned = trimmed.replace(/^[+-]/, '');
    const [wholePart, fracPart = ''] = unsigned.split('.');
    const den = 10n ** BigInt(fracPart.length);
    const magnitude = BigInt(`${wholePart}${fracPart}`);

    return { num: neg ? -magnitude : magnitude, den };
}

/** Parses a decimal string into exact scaled integer BigInt minor units without ever using binary floats. */
export function parseExactScaledDecimal(raw: string, scale: number): bigint {
    const { num, den } = parseExactDecimalFraction(raw);
    const scaleFactor = 10n ** BigInt(scale);
    const scaled = num * scaleFactor;

    if (scaled % den !== 0n) {
        throw new Error(`value "${raw}" exceeds allowed scale ${scale}`);
    }

    return scaled / den;
}

/** Strictly parses an RFC 3339 timestamp, validating civil calendar date/time bounds before UTC conversion. */
export function parseStrictRfc3339UtcMs(raw: string): number {
    const m = RFC3339_PARTS_RE.exec(raw.trim());

    if (m === null) {
        throw new Error(`datetime value "${raw}" must be RFC 3339 with explicit UTC or offset`);
    }

    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    const frac = m[7] ?? '';
    const offsetSign = m[9];
    const offsetHour = m[10] !== undefined ? Number(m[10]) : 0;
    const offsetMin = m[11] !== undefined ? Number(m[11]) : 0;

    if (month < 1 || month > 12 || day < 1 || day > 31) {
        throw new Error(`invalid civil calendar date in datetime "${raw}"`);
    }
    if (hour > 23 || minute > 59 || second > 59) {
        throw new Error(`invalid civil wall-clock time in datetime "${raw}"`);
    }
    if (offsetHour > 23 || offsetMin > 59) {
        throw new Error(`invalid UTC offset in datetime "${raw}"`);
    }

    // Verify the exact civil date exists (rejects 2026-02-30, 2026-04-31, non-leap 2025-02-29, etc.)!
    const probe = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));

    if (
        probe.getUTCFullYear() !== year
        || probe.getUTCMonth() + 1 !== month
        || probe.getUTCDate() !== day
    ) {
        throw new Error(`nonexistent civil calendar date in datetime "${raw}"`);
    }

    const msFrac = frac === '' ? 0 : Number(frac.slice(0, 3).padEnd(3, '0'));
    const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, msFrac);
    const offsetMs = (offsetHour * 60 + offsetMin) * 60_000;
    const signedOffset = offsetSign === '-' ? -offsetMs : offsetMs;

    return localAsUtc - signedOffset;
}

/** Normalizes a single `RuleFact` against the pinned typed `ValueCatalog` (exact money, duration, zoned datetime, enum). */
export function normalizeRuleFact(fact: RuleFact, catalog: ValueCatalog): RuleFact {
    const spec = catalog.slots[fact.slot];

    if (spec === undefined) {
        throw new Error(`unknown catalog slot "${fact.slot}"`);
    }

    const raw = fact.value.trim();

    if (raw === '' || /[\r\n]/.test(fact.value)) {
        throw new Error(`blank or multiline value for slot "${fact.slot}"`);
    }

    switch (spec.kind) {
        case 'money': {
            const currency = (spec.currency ?? spec.unit).toUpperCase();
            const scale = spec.scale ?? 2;
            const unitUpper = fact.unit.toUpperCase();

            if (unitUpper === `${currency}_MINOR` || unitUpper === 'CENTS' || unitUpper === 'MINOR') {
                if (!/^[+-]?\d+$/.test(raw)) {
                    throw new Error(`money minor-unit value "${raw}" for slot "${fact.slot}" must be an integer`);
                }

                return { slot: fact.slot, unit: `${currency}_MINOR`, value: BigInt(raw).toString() };
            }

            if (unitUpper !== currency) {
                throw new Error(`currency unit mismatch for slot "${fact.slot}": expected ${currency}, got ${fact.unit}`);
            }

            const minor = parseExactScaledDecimal(raw, scale);

            return { slot: fact.slot, unit: `${currency}_MINOR`, value: minor.toString() };
        }
        case 'duration': {
            const unitLower = fact.unit.toLowerCase();
            const multByUnit: Record<string, bigint> = {
                ms: 1n,
                milliseconds: 1n,
                s: 1000n,
                sec: 1000n,
                seconds: 1000n,
                m: 60_000n,
                min: 60_000n,
                minutes: 60_000n,
                h: 3_600_000n,
                hr: 3_600_000n,
                hours: 3_600_000n,
            };
            const mult = multByUnit[unitLower];

            if (mult === undefined) {
                throw new Error(`unsupported duration unit "${fact.unit}" for slot "${fact.slot}"`);
            }

            const { num, den } = parseExactDecimalFraction(raw);
            const scaled = num * mult;

            if (scaled % den !== 0n) {
                throw new Error(`duration "${raw} ${fact.unit}" cannot be represented in exact milliseconds`);
            }

            return { slot: fact.slot, unit: 'ms', value: (scaled / den).toString() };
        }
        case 'datetime': {
            const unitLower = fact.unit.toLowerCase();

            if (fact.unit !== spec.unit && !ALLOWED_DATETIME_UNITS.has(unitLower)) {
                throw new Error(`unsupported datetime unit "${fact.unit}" for slot "${fact.slot}"`);
            }

            const ms = parseStrictRfc3339UtcMs(raw);

            return { slot: fact.slot, unit: 'utc_ms', value: String(ms) };
        }
        case 'enum': {
            if (fact.unit !== spec.unit) {
                throw new Error(`unit mismatch for enum slot "${fact.slot}": expected "${spec.unit}", got "${fact.unit}"`);
            }
            if (spec.allowedValues !== undefined && !spec.allowedValues.includes(raw)) {
                throw new Error(`value "${raw}" not in allowedValues for slot "${fact.slot}"`);
            }

            return { slot: fact.slot, unit: spec.unit, value: raw };
        }
        case 'integer': {
            if (fact.unit !== spec.unit) {
                throw new Error(`unit mismatch for integer slot "${fact.slot}": expected "${spec.unit}", got "${fact.unit}"`);
            }
            if (!/^[+-]?\d+$/.test(raw)) {
                throw new Error(`invalid integer "${raw}" for slot "${fact.slot}"`);
            }

            return { slot: fact.slot, unit: spec.unit, value: BigInt(raw).toString() };
        }
        case 'boolean': {
            if (fact.unit !== spec.unit) {
                throw new Error(`unit mismatch for boolean slot "${fact.slot}": expected "${spec.unit}", got "${fact.unit}"`);
            }
            if (raw !== 'true' && raw !== 'false') {
                throw new Error(`invalid boolean "${raw}" for slot "${fact.slot}"`);
            }

            return { slot: fact.slot, unit: spec.unit, value: raw };
        }
        case 'string': {
            if (fact.unit !== spec.unit) {
                throw new Error(`unit mismatch for string slot "${fact.slot}": expected "${spec.unit}", got "${fact.unit}"`);
            }

            return { slot: fact.slot, unit: spec.unit, value: raw };
        }
    }
}

/** Normalizes an outcome: enforces semantic-key slot uniqueness, normalizes every value, and sorts facts by slot. */
export function canonicalizeOutcome(outcome: RuleOutcome, catalog: ValueCatalog): CanonicalOutcome {
    const seenSlots = new Set<string>();
    const normalized: RuleFact[] = [];

    for (const fact of outcome.facts) {
        if (seenSlots.has(fact.slot)) {
            throw new Error(`duplicate semantic fact slot "${fact.slot}" in outcome`);
        }
        seenSlots.add(fact.slot);
        normalized.push(normalizeRuleFact(fact, catalog));
    }

    normalized.sort((a, b) => a.slot.localeCompare(b.slot));

    return {
        decision: outcome.decision,
        facts: normalized,
        digest: digestOfJson({ decision: outcome.decision, facts: normalized }),
    };
}

export function canonicalCellKey(cell: RuleCell): string {
    const sortedGiven = [...cell.given].sort((a, b) => a.axis.localeCompare(b.axis));
    const givenStr = sortedGiven.map((g) => `${g.axis}=${g.value}`).join('&');

    return `${cell.actor}|${cell.action}|${givenStr}`;
}

/**
 * Computes the single dimension differing between two cells, or returns an error when they are
 * identical or differ in more than one declared dimension.
 */
export function singleChangedDimension(from: RuleCell, to: RuleCell): { ok: true; dimension: string } | { ok: false; reason: string } {
    const diffs: string[] = [];

    if (from.actor !== to.actor) diffs.push('actor');
    if (from.action !== to.action) diffs.push('action');

    const fromMap = new Map(from.given.map((g) => [g.axis, g.value]));
    const toMap = new Map(to.given.map((g) => [g.axis, g.value]));
    const allAxes = new Set([...fromMap.keys(), ...toMap.keys()]);

    for (const axis of [...allAxes].sort()) {
        if (fromMap.get(axis) !== toMap.get(axis)) {
            diffs.push(`axis:${axis}`);
        }
    }

    if (diffs.length === 0) {
        return { ok: false, reason: 'neighbor control cell is identical to reference cell' };
    }
    if (diffs.length > 1) {
        return { ok: false, reason: `neighbor control differs in ${diffs.length} dimensions (${diffs.join(', ')}); must differ in exactly 1` };
    }

    return { ok: true, dimension: diffs[0]! };
}

function rowAppliesToCell(row: RuleRow, cell: RuleCell): boolean {
    if (row.actor !== cell.actor || row.action !== cell.action) return false;
    const givenMap = new Map(cell.given.map((g) => [g.axis, g.value]));

    for (const cond of row.precondition) {
        const val = givenMap.get(cond.axis);

        if (val === undefined || !cond.anyOf.includes(val)) return false;
    }

    return true;
}

/**
 * Compiles a closed `FiniteContract` against verified pinned authority passages, deployment manifest,
 * typed catalog, independent second-observer axis derivation, and cell reachability (PL-3 R-1).
 */
export function compileFiniteContract(input: {
    contract: FiniteContract;
    authorityPassages: Record<string, AuthorityPassage>;
    deployment: DeploymentManifest;
    catalog: ValueCatalog;
    secondObserver: SecondObserverDerivation;
    reachability: (cell: RuleCell) => CellReachability;
}): CompileFiniteContractResult {
    const errors: string[] = [];
    const contract = input.contract;

    if (!rulesShape(contract)) {
        const schemaErrs = describeSchemaErrors(rulesShape.errors, (ptr) => ptr || 'contract');

        return {
            ok: false,
            status: 'invalid',
            totalCells: 0,
            errors: schemaErrs,
            cells: [],
            settledCells: [],
            unsettledCells: [],
            contradictions: [],
            ownerChoices: [],
            gaps: [],
            qualifiedNeighborControls: [],
            heldRowIds: [],
        };
    }

    // 1. Verify pinned authority bundle digest + passage integrity (identity, digest, scope, byteRange, rank)!
    const actualAuthorityDigest = digestOfJson(input.authorityPassages);

    if (actualAuthorityDigest !== contract.authorityDigest) {
        errors.push(`authorityDigest mismatch: contract=${contract.authorityDigest}, resolved=${actualAuthorityDigest}`);
    }

    for (const [key, passage] of Object.entries(input.authorityPassages)) {
        if (passage.ref !== key) {
            errors.push(`authority passage key "${key}" does not match passage.ref "${passage.ref}"`);
        }
        if (!SHA256_RE.test(passage.digest)) {
            errors.push(`authority passage "${key}" has malformed SHA-256 digest`);
        }
        if (passage.governingScope.trim() === '') {
            errors.push(`authority passage "${key}" has blank governingScope`);
        }
        if (!Array.isArray(passage.byteRange) || passage.byteRange.length !== 2 || !Number.isInteger(passage.byteRange[0]) || !Number.isInteger(passage.byteRange[1]) || passage.byteRange[0] < 0 || passage.byteRange[1] <= passage.byteRange[0]) {
            errors.push(`authority passage "${key}" has invalid byteRange [${String(passage.byteRange?.[0])}, ${String(passage.byteRange?.[1])}]`);
        }
        if (!Number.isInteger(passage.rank) || passage.rank < 0 || passage.rank > 255) {
            errors.push(`authority passage "${key}" has invalid rank ${String(passage.rank)}`);
        }
    }

    // 2. Verify pinned deployment manifest digest & publicEntry binding!
    const actualDeploymentDigest = digestOfJson(input.deployment);

    if (actualDeploymentDigest !== contract.deploymentDigest) {
        errors.push(`deploymentDigest mismatch: contract=${contract.deploymentDigest}, resolved=${actualDeploymentDigest}`);
    }
    if (input.deployment.publicEntry !== contract.publicEntry) {
        errors.push(`deployment publicEntry "${input.deployment.publicEntry}" != contract publicEntry "${contract.publicEntry}"`);
    }

    // 3. Verify pinned catalog digest, real IANA timezone, and valid fold/gap/rounding policies!
    const expectedCatalogDigest = computeCatalogDigest(input.catalog);

    if (input.catalog.catalogDigest !== expectedCatalogDigest) {
        errors.push(`catalogDigest does not match catalog contents (declared=${input.catalog.catalogDigest}, actual=${expectedCatalogDigest})`);
    }
    if (input.catalog.catalogDigest !== contract.catalogDigest) {
        errors.push(`catalogDigest mismatch: contract=${contract.catalogDigest}, catalog=${input.catalog.catalogDigest}`);
    }
    if (!isValidIanaTimezone(input.catalog.timezone)) {
        errors.push(`catalog timezone "${input.catalog.timezone}" is not a valid IANA zone in TZDB`);
    }
    if (!VALID_FOLD_POLICIES.has(input.catalog.foldPolicy)) {
        errors.push(`invalid catalog foldPolicy "${String(input.catalog.foldPolicy)}"`);
    }
    if (!VALID_GAP_POLICIES.has(input.catalog.gapPolicy)) {
        errors.push(`invalid catalog gapPolicy "${String(input.catalog.gapPolicy)}"`);
    }
    if (!VALID_ROUNDING_MODES.has(input.catalog.roundingMode)) {
        errors.push(`invalid catalog roundingMode "${String(input.catalog.roundingMode)}"`);
    }

    // 4. Semantic-key uniqueness on axes + independent second-observer derivation bound to publicEntry!
    const axisMap = new Map<string, Set<string>>();

    for (const axis of contract.axes) {
        if (axisMap.has(axis.id)) {
            errors.push(`duplicate semantic axis id "${axis.id}"`);
        } else {
            axisMap.set(axis.id, new Set(axis.values));
        }
    }

    if (input.secondObserver.publicEntry !== contract.publicEntry) {
        errors.push(`secondObserver publicEntry "${input.secondObserver.publicEntry}" != contract publicEntry "${contract.publicEntry}"`);
    }
    if (contract.axes.length > 0 && input.secondObserver.axes.length === 0) {
        errors.push('secondObserver derived zero axes for a contract that declares axes');
    }

    const observerAxisIds = new Set<string>();

    for (const obsAxis of input.secondObserver.axes) {
        observerAxisIds.add(obsAxis.id);
        const declaredValues = axisMap.get(obsAxis.id);

        if (declaredValues === undefined) {
            errors.push(`second observer derived axis "${obsAxis.id}" missing from proposed contract`);
            continue;
        }
        for (const v of obsAxis.values) {
            if (!declaredValues.has(v)) {
                errors.push(`second observer derived value "${obsAxis.id}=${v}" missing from proposed contract`);
            }
        }
    }
    for (const axis of contract.axes) {
        if (!observerAxisIds.has(axis.id)) {
            errors.push(`contract axis "${axis.id}" was not confirmed by independent second observer`);
        }
    }

    const actorSet = new Set(contract.actors);
    const actionSet = new Set(contract.actions);
    const validateCell = (cell: RuleCell, label: string): void => {
        if (!actorSet.has(cell.actor)) errors.push(`${label}: unknown actor "${cell.actor}"`);
        if (!actionSet.has(cell.action)) errors.push(`${label}: unknown action "${cell.action}"`);
        const seenAxis = new Set<string>();

        for (const g of cell.given) {
            if (seenAxis.has(g.axis)) {
                errors.push(`${label}: duplicate semantic axis selector "${g.axis}"`);
                continue;
            }
            seenAxis.add(g.axis);
            const vals = axisMap.get(g.axis);

            if (vals === undefined || !vals.has(g.value)) {
                errors.push(`${label}: invalid axis assignment "${g.axis}=${g.value}"`);
            }
        }
        if (seenAxis.size !== contract.axes.length) {
            errors.push(`${label}: cell must specify all ${contract.axes.length} declared axes (got ${seenAxis.size})`);
        }
    };

    // Compute full product cardinality BEFORE enumerating or invoking reachability!
    let totalCells = contract.actors.length * contract.actions.length;

    for (const axis of contract.axes) {
        totalCells *= axis.values.length;
    }

    if (totalCells > MAX_FINITE_CELLS) {
        return {
            ok: false,
            status: 'unverified_partition',
            totalCells,
            errors: [
                ...errors,
                `full actors × actions × axis-values product (${totalCells}) exceeds ${MAX_FINITE_CELLS} cell limit; returning unverified partition`,
            ],
            cells: [],
            settledCells: [],
            unsettledCells: [],
            contradictions: [],
            ownerChoices: [],
            gaps: [],
            qualifiedNeighborControls: [],
            heldRowIds: [],
        };
    }

    // 5. Validate controls: unique IDs, valid authorityRef, complete cell, canonical outcome, AND reachability!
    const controlMap = new Map<string, { control: RuleControl; outcome: CanonicalOutcome; reachable: boolean }>();

    for (const ctrl of contract.controls) {
        if (controlMap.has(ctrl.id)) {
            errors.push(`duplicate semantic control id "${ctrl.id}"`);
            continue;
        }
        if (input.authorityPassages[ctrl.authorityRef] === undefined) {
            errors.push(`control "${ctrl.id}" references unknown authorityRef "${ctrl.authorityRef}"`);
        }
        validateCell(ctrl.at, `control "${ctrl.id}".at`);
        const reach = input.reachability(ctrl.at);

        try {
            const canon = canonicalizeOutcome(ctrl.expectedObservation, input.catalog);

            controlMap.set(ctrl.id, { control: ctrl, outcome: canon, reachable: reach.kind === 'reachable' });
        } catch (err) {
            errors.push(`control "${ctrl.id}": ${(err as Error).message}`);
        }
    }

    // 6. Validate rows: unique IDs, authority rank verification, semantic precondition uniqueness,
    //    canonical outcomes, AND reachable reference-cell + reachable one-dimension neighbor control!
    const rowIds = new Set<string>();
    const rowOutcomes = new Map<string, CanonicalOutcome[]>();
    const qualifiedNeighborControls: { rowId: string; controlId: string; changedDimension: string }[] = [];

    for (const row of contract.rows) {
        if (rowIds.has(row.id)) {
            errors.push(`duplicate semantic row id "${row.id}"`);
            continue;
        }
        rowIds.add(row.id);

        const passage = input.authorityPassages[row.authorityRef];

        if (passage === undefined) {
            errors.push(`row "${row.id}" references unknown authorityRef "${row.authorityRef}"`);
        } else if (passage.rank !== row.rank) {
            errors.push(`row "${row.id}" rank ${row.rank} does not match authorityRef "${row.authorityRef}" precedence rank ${passage.rank}`);
        }

        if (!actorSet.has(row.actor)) errors.push(`row "${row.id}": unknown actor "${row.actor}"`);
        if (!actionSet.has(row.action)) errors.push(`row "${row.id}": unknown action "${row.action}"`);

        const seenPreAxes = new Set<string>();

        for (const cond of row.precondition) {
            if (seenPreAxes.has(cond.axis)) {
                errors.push(`row "${row.id}": duplicate semantic precondition axis "${cond.axis}"`);
                continue;
            }
            seenPreAxes.add(cond.axis);
            const vals = axisMap.get(cond.axis);

            if (vals === undefined) {
                errors.push(`row "${row.id}": unknown precondition axis "${cond.axis}"`);
            } else {
                for (const v of cond.anyOf) {
                    if (!vals.has(v)) {
                        errors.push(`row "${row.id}": unknown value "${v}" for axis "${cond.axis}"`);
                    }
                }
            }
        }

        // Validate neighborControl: `from` MUST satisfy `row`, BOTH `from` and `control.at` MUST be reachable,
        // and they MUST differ in exactly one declared dimension!
        validateCell(row.neighborControl.from, `row "${row.id}".neighborControl.from`);
        if (!rowAppliesToCell(row, row.neighborControl.from)) {
            errors.push(`row "${row.id}" neighborControl.from does not satisfy row precondition/actor/action`);
        }
        const fromReach = input.reachability(row.neighborControl.from);

        if (fromReach.kind !== 'reachable') {
            errors.push(`row "${row.id}" neighborControl.from is not reachable (kind=${fromReach.kind})`);
        }

        const ctrlEntry = controlMap.get(row.neighborControl.controlId);

        if (ctrlEntry === undefined) {
            errors.push(`row "${row.id}" references unknown neighborControl "${row.neighborControl.controlId}"`);
        } else {
            if (!ctrlEntry.reachable) {
                errors.push(`row "${row.id}" neighborControl "${row.neighborControl.controlId}" cell is not reachable`);
            }
            const diff = singleChangedDimension(row.neighborControl.from, ctrlEntry.control.at);

            if (!diff.ok) {
                errors.push(`row "${row.id}" neighborControl "${row.neighborControl.controlId}": ${diff.reason}`);
            } else if (fromReach.kind === 'reachable' && ctrlEntry.reachable && rowAppliesToCell(row, row.neighborControl.from)) {
                qualifiedNeighborControls.push({
                    rowId: row.id,
                    controlId: row.neighborControl.controlId,
                    changedDimension: diff.dimension,
                });
            }
        }

        try {
            if (row.expectedObservation !== undefined) {
                rowOutcomes.set(row.id, [canonicalizeOutcome(row.expectedObservation, input.catalog)]);
            } else {
                const optIds = new Set<string>();
                const outs: CanonicalOutcome[] = [];
                const seenDigests = new Set<string>();

                for (const opt of row.ownerChoice.options) {
                    if (optIds.has(opt.id)) {
                        throw new Error(`duplicate choice option id "${opt.id}" in ownerChoice "${row.ownerChoice.id}"`);
                    }
                    optIds.add(opt.id);
                    const canon = canonicalizeOutcome(opt.expectedObservation, input.catalog);

                    if (!seenDigests.has(canon.digest)) {
                        seenDigests.add(canon.digest);
                        outs.push(canon);
                    }
                }
                outs.sort((a, b) => a.digest.localeCompare(b.digest));
                rowOutcomes.set(row.id, outs);
            }
        } catch (err) {
            errors.push(`row "${row.id}": ${(err as Error).message}`);
        }
    }

    if (errors.length > 0) {
        return {
            ok: false,
            status: 'invalid',
            totalCells,
            errors,
            cells: [],
            settledCells: [],
            unsettledCells: [],
            contradictions: [],
            ownerChoices: [],
            gaps: [],
            qualifiedNeighborControls,
            heldRowIds: [],
        };
    }

    // 7. Enumerate cells in deterministic canonical order (actors sorted, actions sorted, axes sorted).
    const sortedActors = [...contract.actors].sort();
    const sortedActions = [...contract.actions].sort();
    const sortedAxes = [...contract.axes]
        .map((a) => ({ id: a.id, values: [...a.values].sort() }))
        .sort((a, b) => a.id.localeCompare(b.id));

    const givenCombos: AxisAssignment[][] = [[]];

    for (const axis of sortedAxes) {
        const next: AxisAssignment[][] = [];

        for (const prefix of givenCombos) {
            for (const val of axis.values) {
                next.push([...prefix, { axis: axis.id, value: val }]);
            }
        }
        givenCombos.splice(0, givenCombos.length, ...next);
    }

    const cells: CompiledCell[] = [];
    const heldRowSet = new Set<string>();

    for (const actor of sortedActors) {
        for (const action of sortedActions) {
            for (const given of givenCombos) {
                const cell: RuleCell = { actor, action, given };
                const cellKey = canonicalCellKey(cell);
                const reach = input.reachability(cell);

                if (reach.kind === 'excluded') {
                    const depExcl = input.deployment.exclusions[cellKey];

                    if (input.authorityPassages[reach.authorityRef] === undefined) {
                        errors.push(`excluded cell ${cellKey} lacks valid authorityRef "${reach.authorityRef}"`);
                    }
                    if (depExcl === undefined || depExcl.authorityRef !== reach.authorityRef) {
                        errors.push(`excluded cell ${cellKey} is not backed by pinned deployment exclusion for "${reach.authorityRef}"`);
                    }
                    cells.push({
                        cellKey,
                        cell,
                        reachability: reach,
                        disposition: 'excluded',
                        governingRowIds: [],
                        shadowedRowIds: [],
                        minRank: null,
                        settledOutcome: null,
                        ownerChoiceOptions: [],
                        separatingInput: null,
                        reason: reach.reason,
                    });
                    continue;
                }

                if (reach.kind === 'unknown') {
                    const applicable = contract.rows.filter((r) => rowAppliesToCell(r, cell));
                    const applicableIds = applicable.map((r) => r.id).sort();

                    for (const id of applicableIds) heldRowSet.add(id);
                    cells.push({
                        cellKey,
                        cell,
                        reachability: reach,
                        disposition: 'unknown',
                        governingRowIds: applicableIds,
                        shadowedRowIds: [],
                        minRank: null,
                        settledOutcome: null,
                        ownerChoiceOptions: [],
                        separatingInput: cell,
                        reason: reach.reason,
                    });
                    continue;
                }

                const applicable = contract.rows.filter((r) => rowAppliesToCell(r, cell));

                if (applicable.length === 0) {
                    cells.push({
                        cellKey,
                        cell,
                        reachability: reach,
                        disposition: 'gap',
                        governingRowIds: [],
                        shadowedRowIds: [],
                        minRank: null,
                        settledOutcome: null,
                        ownerChoiceOptions: [],
                        separatingInput: cell,
                        reason: `reachable cell ${cellKey} has no covering rule row (gap)`,
                    });
                    continue;
                }

                const minRank = Math.min(...applicable.map((r) => r.rank));
                // Sort governing & shadowed IDs canonically so compilation is 100% row-order independent!
                const governing = applicable.filter((r) => r.rank === minRank).sort((a, b) => a.id.localeCompare(b.id));
                const shadowed = applicable.filter((r) => r.rank > minRank).sort((a, b) => a.id.localeCompare(b.id));

                let intersection = new Map<Digest, CanonicalOutcome>(
                    (rowOutcomes.get(governing[0]!.id) ?? []).map((o) => [o.digest, o]),
                );

                for (let i = 1; i < governing.length; i += 1) {
                    const nextSet = new Set((rowOutcomes.get(governing[i]!.id) ?? []).map((o) => o.digest));

                    for (const digest of [...intersection.keys()]) {
                        if (!nextSet.has(digest)) {
                            intersection.delete(digest);
                        }
                    }
                }

                const surviving = [...intersection.values()].sort((a, b) => a.digest.localeCompare(b.digest));

                if (surviving.length === 1) {
                    cells.push({
                        cellKey,
                        cell,
                        reachability: reach,
                        disposition: 'settled',
                        governingRowIds: governing.map((r) => r.id),
                        shadowedRowIds: shadowed.map((r) => r.id),
                        minRank,
                        settledOutcome: surviving[0]!,
                        ownerChoiceOptions: [],
                        separatingInput: null,
                        reason: `settled uniquely at rank ${minRank} by [${governing.map((r) => r.id).join(', ')}]`,
                    });
                } else if (surviving.length > 1) {
                    for (const r of governing) heldRowSet.add(r.id);
                    cells.push({
                        cellKey,
                        cell,
                        reachability: reach,
                        disposition: 'owner_choice',
                        governingRowIds: governing.map((r) => r.id),
                        shadowedRowIds: shadowed.map((r) => r.id),
                        minRank,
                        settledOutcome: null,
                        ownerChoiceOptions: surviving,
                        separatingInput: cell,
                        reason: `owner choice required among ${surviving.length} permitted outcomes at rank ${minRank}`,
                    });
                } else {
                    for (const r of governing) heldRowSet.add(r.id);
                    cells.push({
                        cellKey,
                        cell,
                        reachability: reach,
                        disposition: 'contradiction',
                        governingRowIds: governing.map((r) => r.id),
                        shadowedRowIds: shadowed.map((r) => r.id),
                        minRank,
                        settledOutcome: null,
                        ownerChoiceOptions: [],
                        separatingInput: cell,
                        reason: `policy contradiction at rank ${minRank} between rows [${governing.map((r) => r.id).join(', ')}]`,
                    });
                }
            }
        }
    }

    if (errors.length > 0) {
        return {
            ok: false,
            status: 'invalid',
            totalCells,
            errors,
            cells,
            settledCells: [],
            unsettledCells: [],
            contradictions: [],
            ownerChoices: [],
            gaps: [],
            qualifiedNeighborControls,
            heldRowIds: [...heldRowSet].sort(),
        };
    }

    const settledCells = cells.filter((c) => c.disposition === 'settled');
    const contradictions = cells.filter((c) => c.disposition === 'contradiction');
    const ownerChoices = cells.filter((c) => c.disposition === 'owner_choice');
    const gaps = cells.filter((c) => c.disposition === 'gap');
    const unsettledCells = cells.filter((c) => c.disposition !== 'settled' && c.disposition !== 'excluded');

    return {
        ok: true,
        status: 'compiled',
        totalCells,
        errors: [],
        cells,
        settledCells,
        unsettledCells,
        contradictions,
        ownerChoices,
        gaps,
        qualifiedNeighborControls,
        heldRowIds: [...heldRowSet].sort(),
    };
}

/**
 * Builds order-independent execution packets for settled cells only, holding work if ANY governing
 * row is held, protecting compiled identity fields from fixture overwrite, and binding the frozen
 * test assertion, fixture, environment, and tree (PL-3 R-1).
 */
export function buildSettledExecutionPackets(input: {
    attemptKey: AttemptKey;
    contract: FiniteContract;
    compiled: CompileFiniteContractResult;
    baseTree: Oid;
    scope: readonly string[];
    allowedCheckIds: readonly string[];
    environmentId: string;
    assertionDigestForCell?: (cell: CompiledCell) => Digest;
}): { packets: SettledExecutionPacket[]; heldRowIds: readonly string[] } {
    if (!input.compiled.ok) {
        return { packets: [], heldRowIds: input.compiled.heldRowIds };
    }

    const heldSet = new Set(input.compiled.heldRowIds);
    const rowById = new Map(input.contract.rows.map((r) => [r.id, r]));
    const packets: SettledExecutionPacket[] = [];

    for (const cell of input.compiled.settledCells) {
        const sortedGovIds = [...cell.governingRowIds].sort();

        if (sortedGovIds.length === 0) continue;
        // Order-independent dependency check: if ANY governing row is held by an unsettled cell, hold this cell too!
        if (sortedGovIds.some((id) => heldSet.has(id))) continue;

        const canonicalRowId = sortedGovIds[0]!;
        const row = rowById.get(canonicalRowId);

        if (row === undefined || cell.settledOutcome === null) continue;

        const fixtureExtras = cell.reachability.kind === 'reachable' && cell.reachability.publicInputs !== undefined
            ? cell.reachability.publicInputs
            : {};

        // Compiled identity fields (`actor`, `action`, `given`) are written LAST so fixture inputs can NEVER overwrite them!
        const publicInputs: Record<string, unknown> = {
            ...fixtureExtras,
            actor: cell.cell.actor,
            action: cell.cell.action,
            given: Object.fromEntries([...cell.cell.given].sort((a, b) => a.axis.localeCompare(b.axis)).map((g) => [g.axis, g.value])),
        };

        const fixtureDigest = digestOfJson({
            fixtureId: cell.reachability.kind === 'reachable' ? cell.reachability.fixtureId : null,
            publicInputs,
        });
        const assertionDigest = input.assertionDigestForCell !== undefined
            ? input.assertionDigestForCell(cell)
            : digestOfJson({
                obligationId: input.contract.obligationId,
                rowId: canonicalRowId,
                cellKey: cell.cellKey,
                expectedOutcome: cell.settledOutcome,
                neighborControlId: row.neighborControl.controlId,
            });

        packets.push({
            attemptKey: input.attemptKey,
            obligationId: input.contract.obligationId,
            rowId: canonicalRowId,
            baseTree: input.baseTree,
            scope: [...input.scope],
            publicInputs,
            expectedObservation: cell.settledOutcome,
            neighborControlId: row.neighborControl.controlId,
            allowedCheckIds: [...input.allowedCheckIds],
            testBinding: {
                assertionDigest,
                fixtureDigest,
                environmentId: input.environmentId,
                baseTree: input.baseTree,
            },
        });
    }

    return { packets, heldRowIds: [...heldSet].sort() };
}

export interface ExecutedControlCheck {
    id: string;
    kind: 'known_good' | 'adverse' | 'neighbor';
    expected: RuleOutcome;
    observed: RuleOutcome;
    observationId: string;
    executedAssertions: number;
}

/**
 * Qualifies a reference cell against non-empty independently executed known-good, adverse,
 * and neighbor control observations (zero rejected sound controls) (PL-3 R-1).
 */
export function evaluateControlSuite(input: {
    catalog: ValueCatalog;
    checks: readonly ExecutedControlCheck[];
}): { ok: boolean; rejectedControls: readonly { id: string; kind: string; reason: string }[] } {
    if (input.checks.length === 0) {
        return {
            ok: false,
            rejectedControls: [{ id: '(suite)', kind: 'suite', reason: 'control suite cannot be empty' }],
        };
    }

    const hasSoundControl = input.checks.some((c) => c.kind === 'known_good' || c.kind === 'neighbor');
    const rejected: { id: string; kind: string; reason: string }[] = [];

    if (!hasSoundControl) {
        rejected.push({ id: '(suite)', kind: 'suite', reason: 'control suite requires at least one known_good or neighbor control' });
    }

    const seenObsIds = new Set<string>();

    for (const chk of input.checks) {
        if (chk.observationId.trim() === '' || seenObsIds.has(chk.observationId)) {
            rejected.push({ id: chk.id, kind: chk.kind, reason: `control "${chk.id}" lacks a unique observationId` });
            continue;
        }
        seenObsIds.add(chk.observationId);

        if (!Number.isInteger(chk.executedAssertions) || chk.executedAssertions < 1) {
            rejected.push({ id: chk.id, kind: chk.kind, reason: `control "${chk.id}" recorded zero executed assertions` });
            continue;
        }

        const exp = canonicalizeOutcome(chk.expected, input.catalog);
        const obs = canonicalizeOutcome(chk.observed, input.catalog);

        if (exp.digest !== obs.digest) {
            rejected.push({
                id: chk.id,
                kind: chk.kind,
                reason: `${chk.kind} control "${chk.id}" disagreed: expected ${exp.decision} (${exp.digest.slice(0, 12)}), observed ${obs.decision} (${obs.digest.slice(0, 12)})`,
            });
        }
    }

    return { ok: rejected.length === 0, rejectedControls: rejected };
}

// ---------------------------------------------------------------------------
// Bounded TIME/MONEY fuzzing + deterministic shrinking (PL-3 R-1)
// ---------------------------------------------------------------------------

export type TimeMoneyActionKind = 'cancel' | 'create' | 'edit' | 'keep' | 'override' | 'reassign' | 'retry' | 'split';

export interface TimeMoneyAction {
    kind: TimeMoneyActionKind;
    actor: string;
    idempotencyKey: string;
    targetId?: string;
    personId?: string;
    startUtcMs?: number;
    endUtcMs?: number;
    parentId?: string;
    amountMinor?: bigint;
    boundaryTag?: string;
}

export interface PaidPeriodRecord {
    id: string;
    personId: string;
    startUtcMs: number;
    endUtcMs: number;
    /** Reported work duration in ms (checked against exact elapsed endUtcMs - startUtcMs). */
    reportedDurationMs: number;
    parentId?: string | null;
    /** Whether this period is payable (defaults to true; payable siblings under the same parent cannot overlap!). */
    payable?: boolean;
    settled: boolean;
    /** Optional local civil start time (`YYYY-MM-DDTHH:MM:SS`) for independent DST fold/gap verification. */
    localStartIso?: string | null;
    /** If this record corrects an earlier settled record, MUST reference the original ID. */
    correctsRecordId?: string | null;
    /** Active paid flag (false if cancelled before settlement). */
    active: boolean;
}

export interface LedgerEntryRecord {
    id: string;
    amountMinor: bigint;
    correctsEntryId?: string | null;
}

export interface TimeMoneyStateSnapshot {
    /** Canonical serialized state for complete refusal-preimage comparison. */
    stateDigest: Digest;
    periods: readonly PaidPeriodRecord[];
    ledger: readonly LedgerEntryRecord[];
    reportedLedgerTotalMinor: bigint;
    /** Optional fold/gap violation reported by adapter when local-to-UTC rule is breached. */
    foldGapViolation?: string | null;
}

export interface TimeMoneyAdapter<TState> {
    /** Pinned IANA timezone for independent DST fold/gap derivation. */
    timezone: string;
    /** Pinned DST fold policy. */
    foldPolicy: ValueCatalog['foldPolicy'];
    /** Pinned DST gap policy. */
    gapPolicy: ValueCatalog['gapPolicy'];
    /** Pinned monetary rounding rule. */
    roundingMode: ValueCatalog['roundingMode'];
    /** Pinned deterministic clock instant (RFC 3339). */
    clockIso: string;
    /** Creates a fresh clean starting state from pinned starting DB/clock/timezone/rounding. */
    resetState: () => TState;
    /** Lists currently legal actions in arbitrary order (fuzzer sorts lexically before choosing!). */
    legalActions: (state: TState) => readonly TimeMoneyAction[];
    /** Applies one action and returns whether it was accepted or refused + updated snapshot. */
    apply: (state: TState, action: TimeMoneyAction) => { decision: 'allow' | 'refuse'; snapshot: TimeMoneyStateSnapshot };
    /** Reads the current complete state snapshot without mutating state. */
    snapshot: (state: TState) => TimeMoneyStateSnapshot;
    /** Optional boundary substitutions offered to the deterministic shrinker for an action. */
    boundarySubstitutions?: (action: TimeMoneyAction) => readonly TimeMoneyAction[];
}

export interface InvariantViolation {
    actor: string;
    invariant:
        | 'elapsed_duration'
        | 'containment'
        | 'fold_gap_policy'
        | 'no_paid_overlap'
        | 'settled_immutability'
        | 'correction_reference'
        | 'exact_ledger_sum'
        | 'retry_idempotency'
        | 'refusal_preimage';
    entityId: string;
    signature: string;
    detail: string;
    stepIndex: number;
}

export interface FuzzTimeMoneyResult {
    passed: boolean;
    status: 'passed' | 'failed' | 'incomplete';
    incompleteReason?: string;
    boundaryFixturesRun: number;
    seedsRun: number;
    violation: InvariantViolation | null;
    originalSequence: readonly TimeMoneyAction[];
    minimizedSequence: readonly TimeMoneyAction[];
    shrinkReplaysUsed: number;
    doubleReplayConfirmed: boolean;
}

/** Independently computes the exact local wall-clock parts of a UTC instant in an IANA timezone. */
function localPartsInZone(utcMs: number, timeZone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
    const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));

    return {
        y: Number(parts['year']),
        mo: Number(parts['month']),
        d: Number(parts['day']),
        h: Number(parts['hour']) % 24,
        mi: Number(parts['minute']),
        s: Number(parts['second']),
    };
}

/**
 * Independently resolves a local civil timestamp (`YYYY-MM-DDTHH:MM:SS`) in `timeZone` under pinned
 * `foldPolicy` / `gapPolicy`, returning the expected UTC millisecond instant (or null if policy rejects).
 */
export function resolveLocalCivilTimeUtcMs(
    localIso: string,
    timeZone: string,
    foldPolicy: ValueCatalog['foldPolicy'],
    gapPolicy: ValueCatalog['gapPolicy'],
): { ok: true; utcMs: number; classification: 'normal' | 'fold' | 'gap' } | { ok: false; reason: string } {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(localIso.trim());

    if (m === null) {
        return { ok: false, reason: `invalid local civil timestamp "${localIso}"` };
    }
    const ty = Number(m[1]);
    const tmo = Number(m[2]);
    const td = Number(m[3]);
    const th = Number(m[4]);
    const tmi = Number(m[5]);
    const ts = Number(m[6]);
    const targetAsUtc = Date.UTC(ty, tmo - 1, td, th, tmi, ts, 0);

    // PL-3 R-1: Validate real civil calendar date/time BEFORE gap handling (rejects e.g. 2026-02-30T12:00:00!).
    const calendarCheck = new Date(targetAsUtc);

    if (
        calendarCheck.getUTCFullYear() !== ty
        || calendarCheck.getUTCMonth() + 1 !== tmo
        || calendarCheck.getUTCDate() !== td
        || calendarCheck.getUTCHours() !== th
        || calendarCheck.getUTCMinutes() !== tmi
        || calendarCheck.getUTCSeconds() !== ts
    ) {
        return { ok: false, reason: `invalid civil calendar timestamp "${localIso}"` };
    }

    // Search UTC offsets in 15-minute increments from -14h to +14h to find all exact matches (0 = gap, 1 = normal, 2 = fold).
    const matches: number[] = [];

    for (let offMin = -14 * 60; offMin <= 14 * 60; offMin += 15) {
        const candUtc = targetAsUtc - offMin * 60_000;
        const p = localPartsInZone(candUtc, timeZone);

        if (p.y === ty && p.mo === tmo && p.d === td && p.h === th && p.mi === tmi && p.s === ts) {
            if (!matches.includes(candUtc)) matches.push(candUtc);
        }
    }
    matches.sort((a, b) => a - b);

    if (matches.length === 1) {
        return { ok: true, utcMs: matches[0]!, classification: 'normal' };
    }
    if (matches.length >= 2) {
        if (foldPolicy === 'reject') {
            return { ok: false, reason: `local time "${localIso}" in ${timeZone} lies in a DST fold rejected by policy` };
        }

        return { ok: true, utcMs: foldPolicy === 'first' ? matches[0]! : matches[matches.length - 1]!, classification: 'fold' };
    }

    // Gap (missing spring-forward local time): either reject or shift forward by the ACTUAL transition width!
    if (gapPolicy === 'reject') {
        return { ok: false, reason: `local time "${localIso}" in ${timeZone} lies in a DST gap rejected by policy` };
    }

    // Derive exact transition width by measuring local UTC offset just before vs just after the gap!
    const utcOffsetMinAt = (utcMs: number): number => {
        const p = localPartsInZone(utcMs, timeZone);
        const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s, 0);

        return Math.round((asUtc - utcMs) / 60_000);
    };
    // Approximate UTC anchor around the missing wall time using the offset 12h earlier.
    const approxBeforeUtc = targetAsUtc - utcOffsetMinAt(targetAsUtc - 12 * 3_600_000) * 60_000;
    const offsetBefore = utcOffsetMinAt(approxBeforeUtc - 3 * 3_600_000);
    const offsetAfter = utcOffsetMinAt(approxBeforeUtc + 3 * 3_600_000);
    const transitionWidthMin = offsetAfter - offsetBefore;

    if (transitionWidthMin <= 0) {
        return { ok: false, reason: `local time "${localIso}" in ${timeZone} does not lie in a spring-forward DST gap` };
    }

    const shifted = new Date(targetAsUtc + transitionWidthMin * 60_000);
    const shiftedIso = `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}T${String(shifted.getUTCHours()).padStart(2, '0')}:${String(shifted.getUTCMinutes()).padStart(2, '0')}:${String(shifted.getUTCSeconds()).padStart(2, '0')}`;
    const postGap = resolveLocalCivilTimeUtcMs(shiftedIso, timeZone, foldPolicy, 'reject');

    if (!postGap.ok) {
        return { ok: false, reason: `unable to resolve shifted DST gap time "${localIso}" in ${timeZone}` };
    }

    return { ok: true, utcMs: postGap.utcMs, classification: 'gap' };
}

/** Independently computes an immutable digest of a settled period's persisted fields (never trusting caller signatures). */
function computeSettledPeriodDigest(p: PaidPeriodRecord): Digest {
    return digestOfJson({
        id: p.id,
        personId: p.personId,
        startUtcMs: p.startUtcMs,
        endUtcMs: p.endUtcMs,
        reportedDurationMs: p.reportedDurationMs,
        parentId: p.parentId ?? null,
        payable: p.payable ?? true,
        active: p.active,
        correctsRecordId: p.correctsRecordId ?? null,
        localStartIso: p.localStartIso ?? null,
    });
}

/** Checks every TIME/MONEY invariant after one action step against preimage and settled-record history. */
export function checkTimeMoneyInvariants(input: {
    action: TimeMoneyAction;
    stepIndex: number;
    decision: 'allow' | 'refuse';
    before: TimeMoneyStateSnapshot;
    after: TimeMoneyStateSnapshot;
    settledOriginals: Map<string, Digest>;
    knownLedgerIds: Set<string>;
    seenIdempotencyKeys: Set<string>;
    timezone?: string;
    foldPolicy?: ValueCatalog['foldPolicy'];
    gapPolicy?: ValueCatalog['gapPolicy'];
}): InvariantViolation | null {
    const { action, stepIndex, decision, before, after } = input;
    const fail = (invariant: InvariantViolation['invariant'], entityId: string, detail: string): InvariantViolation => ({
        actor: action.actor,
        invariant,
        entityId,
        signature: `${action.actor}:${invariant}:${entityId}`,
        detail,
        stepIndex,
    });

    // 1. Refusal preimage preservation: complete persisted state MUST equal preimage!
    if (decision === 'refuse' && after.stateDigest !== before.stateDigest) {
        return fail('refusal_preimage', action.targetId ?? action.idempotencyKey, `refused ${action.kind} mutated persisted state (${before.stateDigest.slice(0, 12)} -> ${after.stateDigest.slice(0, 12)})`);
    }

    // 2. Retry idempotency: retrying an already-applied key MUST leave state identical!
    if (action.kind === 'retry' && input.seenIdempotencyKeys.has(action.idempotencyKey) && after.stateDigest !== before.stateDigest) {
        return fail('retry_idempotency', action.idempotencyKey, `retried key "${action.idempotencyKey}" mutated state`);
    }

    // 3. Explicit adapter fold/gap violation
    if (after.foldGapViolation !== undefined && after.foldGapViolation !== null && after.foldGapViolation !== '') {
        return fail('fold_gap_policy', action.targetId ?? action.idempotencyKey, after.foldGapViolation);
    }

    const periodById = new Map(after.periods.map((p) => [p.id, p]));

    // 4. Elapsed duration, containment, independent DST fold/gap check, and period correction references
    for (const p of after.periods) {
        const elapsed = p.endUtcMs - p.startUtcMs;

        if (p.active && elapsed <= 0) {
            return fail('containment', p.id, `active period "${p.id}" has non-positive duration ${elapsed}ms`);
        }
        if (p.active && p.reportedDurationMs !== elapsed) {
            return fail('elapsed_duration', p.id, `period "${p.id}" reported ${p.reportedDurationMs}ms != exact elapsed ${elapsed}ms`);
        }
        if (p.parentId !== undefined && p.parentId !== null && p.active) {
            const parent = periodById.get(p.parentId);

            if (parent === undefined || p.startUtcMs < parent.startUtcMs || p.endUtcMs > parent.endUtcMs) {
                return fail('containment', p.id, `child period "${p.id}" [${p.startUtcMs},${p.endUtcMs}) escapes parent "${p.parentId}"`);
            }
        }
        if (p.correctsRecordId !== undefined && p.correctsRecordId !== null) {
            if (!periodById.has(p.correctsRecordId) && !input.settledOriginals.has(p.correctsRecordId)) {
                return fail('correction_reference', p.id, `correction "${p.id}" references missing original "${p.correctsRecordId}"`);
            }
        }
        if (p.localStartIso !== undefined && p.localStartIso !== null && input.timezone !== undefined && input.foldPolicy !== undefined && input.gapPolicy !== undefined) {
            const expected = resolveLocalCivilTimeUtcMs(p.localStartIso, input.timezone, input.foldPolicy, input.gapPolicy);

            if (!expected.ok) {
                return fail('fold_gap_policy', p.id, expected.reason);
            }
            if (expected.utcMs !== p.startUtcMs) {
                return fail('fold_gap_policy', p.id, `period "${p.id}" localStartIso "${p.localStartIso}" in ${input.timezone} resolved to ${p.startUtcMs}, expected ${expected.utcMs} (${expected.classification})`);
            }
        }
    }

    // 5. Settled immutability checked against independent canonical field digest (never caller-supplied signatures!)
    for (const [origId, origDigest] of input.settledOriginals.entries()) {
        const cur = periodById.get(origId);

        if (cur === undefined || !cur.settled || computeSettledPeriodDigest(cur) !== origDigest) {
            return fail('settled_immutability', origId, `settled original "${origId}" was altered or deleted`);
        }
    }
    for (const p of after.periods) {
        if (p.settled && !input.settledOriginals.has(p.id)) {
            input.settledOriginals.set(p.id, computeSettledPeriodDigest(p));
        }
    }

    // 6. No paid overlap per person across ALL active payable intervals:
    //    - top-level payable periods per personId, AND
    //    - sibling payable periods sharing the same (personId, parentId)!
    const groups = new Map<string, PaidPeriodRecord[]>();

    for (const p of after.periods) {
        if (!p.active || p.payable === false) continue;
        const groupKey = `${p.personId}\0${p.parentId ?? ''}`;
        const list = groups.get(groupKey) ?? [];

        list.push(p);
        groups.set(groupKey, list);
    }

    for (const [, list] of groups.entries()) {
        list.sort((a, b) => a.startUtcMs - b.startUtcMs || a.endUtcMs - b.endUtcMs || a.id.localeCompare(b.id));
        for (let i = 1; i < list.length; i += 1) {
            if (list[i]!.startUtcMs < list[i - 1]!.endUtcMs) {
                return fail(
                    'no_paid_overlap',
                    `${list[i - 1]!.id}|${list[i]!.id}`,
                    `person "${list[i]!.personId}" has overlapping payable periods "${list[i - 1]!.id}" and "${list[i]!.id}"`,
                );
            }
        }
    }

    // 7. Ledger correction references AND exact BigInt ledger sum!
    const currentLedgerIds = new Set(after.ledger.map((e) => e.id));
    let exactSum = 0n;

    for (const entry of after.ledger) {
        if (entry.correctsEntryId !== undefined && entry.correctsEntryId !== null) {
            if (!currentLedgerIds.has(entry.correctsEntryId) && !input.knownLedgerIds.has(entry.correctsEntryId)) {
                return fail('correction_reference', entry.id, `ledger correction "${entry.id}" references missing ledger entry "${entry.correctsEntryId}"`);
            }
        }
        exactSum += entry.amountMinor;
    }
    for (const entry of after.ledger) {
        input.knownLedgerIds.add(entry.id);
    }
    if (exactSum !== after.reportedLedgerTotalMinor) {
        return fail('exact_ledger_sum', 'ledger', `reported ledger total ${after.reportedLedgerTotalMinor} != exact sum ${exactSum}`);
    }

    if (decision === 'allow') {
        input.seenIdempotencyKeys.add(action.idempotencyKey);
    }

    return null;
}

function replaySequence<TState>(
    adapter: TimeMoneyAdapter<TState>,
    sequence: readonly TimeMoneyAction[],
): InvariantViolation | null {
    const state = adapter.resetState();
    const settledOriginals = new Map<string, Digest>();
    const knownLedgerIds = new Set<string>();
    const seenKeys = new Set<string>();
    const initial = adapter.snapshot(state);

    for (const p of initial.periods) {
        if (p.settled) settledOriginals.set(p.id, computeSettledPeriodDigest(p));
    }
    for (const entry of initial.ledger) {
        knownLedgerIds.add(entry.id);
    }

    let before = initial;

    for (let i = 0; i < sequence.length; i += 1) {
        const action = sequence[i]!;
        const { decision, snapshot: after } = adapter.apply(state, action);
        const err = checkTimeMoneyInvariants({
            action,
            stepIndex: i,
            decision,
            before,
            after,
            settledOriginals,
            knownLedgerIds,
            seenIdempotencyKeys: seenKeys,
            timezone: adapter.timezone,
            foldPolicy: adapter.foldPolicy,
            gapPolicy: adapter.gapPolicy,
        });

        if (err !== null) return err;
        before = after;
    }

    return null;
}

function actionSortKey(a: TimeMoneyAction): string {
    return JSON.stringify([
        a.kind,
        a.actor,
        a.targetId ?? '',
        a.personId ?? '',
        a.parentId ?? '',
        a.startUtcMs ?? null,
        a.endUtcMs ?? null,
        a.amountMinor?.toString() ?? '',
        a.boundaryTag ?? '',
        a.idempotencyKey,
    ]);
}

/**
 * Runs bounded TIME/MONEY fuzzing:
 * 1. Validates pinned adapter timezone, policies, clock, and non-empty qualification inputs.
 * 2. Runs fixed boundary fixtures FIRST.
 * 3. Generates sequences of up to 8 actions using xorshift32 seeds 1..64 (shifts 13, 17, 5)
 *    over completely-ordered legal choices.
 * 4. Marks incomplete campaigns (0 fixtures, < 64 seeds, or timeout) as `status: 'incomplete', passed: false`.
 * 5. On first invariant failure, shrinks deterministically within 64 replays / 5 min while preserving
 *    exact `(actor, invariant, entityId, signature)`, and replays the smallest witness TWICE from clean resets!
 */
export function fuzzTimeMoneyDomain<TState>(input: {
    adapter: TimeMoneyAdapter<TState>;
    fixedBoundaryFixtures?: readonly (readonly TimeMoneyAction[])[];
    seeds?: readonly number[];
    maxSequenceLength?: number;
    maxShrinkReplays?: number;
    maxDurationMs?: number;
}): FuzzTimeMoneyResult {
    const startMs = Date.now();
    const maxLen = Math.min(MAX_FUZZ_SEQUENCE_LENGTH, Math.max(1, input.maxSequenceLength ?? MAX_FUZZ_SEQUENCE_LENGTH));
    const maxShrinkReplays = Math.min(MAX_FUZZ_SHRINK_REPLAYS, Math.max(0, input.maxShrinkReplays ?? MAX_FUZZ_SHRINK_REPLAYS));
    const maxDurationMs = Math.min(MAX_FUZZ_DURATION_MS, Math.max(1, input.maxDurationMs ?? MAX_FUZZ_DURATION_MS));
    const seeds = input.seeds ?? Array.from({ length: MAX_FUZZ_SEEDS }, (_, i) => i + 1);
    const fixtures = input.fixedBoundaryFixtures ?? [];

    if (!isValidIanaTimezone(input.adapter.timezone)) {
        return {
            passed: false,
            status: 'incomplete',
            incompleteReason: `invalid pinned adapter timezone "${input.adapter.timezone}"`,
            boundaryFixturesRun: 0,
            seedsRun: 0,
            violation: null,
            originalSequence: [],
            minimizedSequence: [],
            shrinkReplaysUsed: 0,
            doubleReplayConfirmed: false,
        };
    }

    try {
        parseStrictRfc3339UtcMs(input.adapter.clockIso);
    } catch (err) {
        return {
            passed: false,
            status: 'incomplete',
            incompleteReason: `invalid pinned adapter clockIso: ${(err as Error).message}`,
            boundaryFixturesRun: 0,
            seedsRun: 0,
            violation: null,
            originalSequence: [],
            minimizedSequence: [],
            shrinkReplaysUsed: 0,
            doubleReplayConfirmed: false,
        };
    }

    let boundaryFixturesRun = 0;
    let boundaryActionsExecuted = 0;
    let seedsRun = 0;
    let seedActionsExecuted = 0;
    const distinctSeeds = new Set<number>();
    let timedOut = false;
    let failingSeq: TimeMoneyAction[] | null = null;
    let firstViolation: InvariantViolation | null = null;

    // 1. Run fixed boundary fixtures FIRST.
    for (const fixture of fixtures) {
        if (Date.now() - startMs >= maxDurationMs) {
            timedOut = true;
            break;
        }
        boundaryFixturesRun += 1;
        boundaryActionsExecuted += fixture.length;
        const v = replaySequence(input.adapter, fixture);

        if (v !== null) {
            failingSeq = [...fixture];
            firstViolation = v;
            break;
        }
    }

    // 2. Run xorshift32 seeded sequences (1..64) over completely lexically ordered legal choices.
    if (failingSeq === null && !timedOut) {
        for (const seed of seeds) {
            if (Date.now() - startMs >= maxDurationMs) {
                timedOut = true;
                break;
            }
            const seed32 = seed >>> 0;

            if (Number.isSafeInteger(seed) && seed > 0 && seed32 > 0) {
                distinctSeeds.add(seed32);
            }
            seedsRun += 1;
            let rng = seed32;
            const state = input.adapter.resetState();
            const settledOriginals = new Map<string, Digest>();
            const knownLedgerIds = new Set<string>();
            const seenKeys = new Set<string>();
            let before = input.adapter.snapshot(state);

            for (const p of before.periods) {
                if (p.settled) settledOriginals.set(p.id, computeSettledPeriodDigest(p));
            }
            for (const entry of before.ledger) {
                knownLedgerIds.add(entry.id);
            }

            const seq: TimeMoneyAction[] = [];

            for (let step = 0; step < maxLen; step += 1) {
                const legal = [...input.adapter.legalActions(state)].sort((a, b) => actionSortKey(a).localeCompare(actionSortKey(b)));

                if (legal.length === 0) break;
                rng = xorshift32Next(rng);
                const chosen = legal[rng % legal.length]!;

                seq.push(chosen);
                seedActionsExecuted += 1;
                const { decision, snapshot: after } = input.adapter.apply(state, chosen);
                const v = checkTimeMoneyInvariants({
                    action: chosen,
                    stepIndex: step,
                    decision,
                    before,
                    after,
                    settledOriginals,
                    knownLedgerIds,
                    seenIdempotencyKeys: seenKeys,
                    timezone: input.adapter.timezone,
                    foldPolicy: input.adapter.foldPolicy,
                    gapPolicy: input.adapter.gapPolicy,
                });

                if (v !== null) {
                    failingSeq = seq;
                    firstViolation = v;
                    break;
                }
                before = after;
            }

            if (failingSeq !== null) break;
        }
    }

    if (failingSeq === null || firstViolation === null) {
        if (timedOut) {
            return {
                passed: false,
                status: 'incomplete',
                incompleteReason: `fuzz campaign reached time limit (${maxDurationMs}ms) before finishing all fixtures/seeds`,
                boundaryFixturesRun,
                seedsRun,
                violation: null,
                originalSequence: [],
                minimizedSequence: [],
                shrinkReplaysUsed: 0,
                doubleReplayConfirmed: false,
            };
        }
        if (
            boundaryFixturesRun === 0
            || boundaryActionsExecuted === 0
            || distinctSeeds.size < MAX_FUZZ_SEEDS
            || seedActionsExecuted === 0
        ) {
            return {
                passed: false,
                status: 'incomplete',
                incompleteReason: `qualification requires >= 1 executed boundary fixture action, ${MAX_FUZZ_SEEDS} distinct positive seeds, and >= 1 executed seeded action (ran ${boundaryFixturesRun} fixtures / ${boundaryActionsExecuted} boundary actions, ${distinctSeeds.size} distinct seeds / ${seedActionsExecuted} seeded actions)`,
                boundaryFixturesRun,
                seedsRun,
                violation: null,
                originalSequence: [],
                minimizedSequence: [],
                shrinkReplaysUsed: 0,
                doubleReplayConfirmed: false,
            };
        }

        return {
            passed: true,
            status: 'passed',
            boundaryFixturesRun,
            seedsRun,
            violation: null,
            originalSequence: [],
            minimizedSequence: [],
            shrinkReplaysUsed: 0,
            doubleReplayConfirmed: false,
        };
    }

    // 3. Deterministic shrinking preserving EXACT `(actor, invariant, entityId, signature)`!
    let best = [...failingSeq];
    let bestViolation = firstViolation;
    let shrinkReplaysUsed = 0;

    const sameFailure = (v: InvariantViolation | null): boolean => v !== null
        && v.actor === firstViolation!.actor
        && v.invariant === firstViolation!.invariant
        && v.entityId === firstViolation!.entityId
        && v.signature === firstViolation!.signature;

    const tryCandidate = (cand: TimeMoneyAction[]): boolean => {
        if (cand.length === 0 || shrinkReplaysUsed >= maxShrinkReplays || Date.now() - startMs >= maxDurationMs) {
            return false;
        }
        shrinkReplaysUsed += 1;
        const v = replaySequence(input.adapter, cand);

        if (sameFailure(v)) {
            best = cand;
            bestViolation = v!;

            return true;
        }

        return false;
    };

    // Phase A: contiguous deletions
    let improved = true;

    while (improved && best.length > 2 && shrinkReplaysUsed < maxShrinkReplays && Date.now() - startMs < maxDurationMs) {
        improved = false;
        for (let size = Math.floor(best.length / 2); size >= 2 && !improved; size -= 1) {
            for (let start = 0; start + size <= best.length; start += 1) {
                const cand = [...best.slice(0, start), ...best.slice(start + size)];

                if (tryCandidate(cand)) {
                    improved = true;
                    break;
                }
                if (shrinkReplaysUsed >= maxShrinkReplays || Date.now() - startMs >= maxDurationMs) break;
            }
        }
    }

    // Phase B: individual deletions
    improved = true;
    while (improved && best.length > 1 && shrinkReplaysUsed < maxShrinkReplays && Date.now() - startMs < maxDurationMs) {
        improved = false;
        for (let idx = 0; idx < best.length; idx += 1) {
            const cand = [...best.slice(0, idx), ...best.slice(idx + 1)];

            if (tryCandidate(cand)) {
                improved = true;
                break;
            }
            if (shrinkReplaysUsed >= maxShrinkReplays || Date.now() - startMs >= maxDurationMs) break;
        }
    }

    // Phase C: boundary substitutions
    if (input.adapter.boundarySubstitutions !== undefined) {
        for (let idx = 0; idx < best.length && shrinkReplaysUsed < maxShrinkReplays && Date.now() - startMs < maxDurationMs; idx += 1) {
            const subs = input.adapter.boundarySubstitutions(best[idx]!);

            for (const sub of subs) {
                const cand = [...best];

                cand[idx] = sub;
                if (tryCandidate(cand)) break;
                if (shrinkReplaysUsed >= maxShrinkReplays || Date.now() - startMs >= maxDurationMs) break;
            }
        }
    }

    // 4. Replay the smallest retained witness TWICE from independent clean resets, matching EXACT failure identity!
    const verify1 = replaySequence(input.adapter, best);
    const verify2 = replaySequence(input.adapter, best);
    const doubleReplayConfirmed = sameFailure(verify1) && sameFailure(verify2);

    return {
        passed: false,
        status: 'failed',
        boundaryFixturesRun,
        seedsRun,
        violation: bestViolation,
        originalSequence: failingSeq,
        minimizedSequence: best,
        shrinkReplaysUsed,
        doubleReplayConfirmed,
    };
}
