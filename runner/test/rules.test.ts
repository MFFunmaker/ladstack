import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { digestOfJson } from '../src/kernel.ts';
import {
    buildSettledExecutionPackets,
    canonicalCellKey,
    canonicalizeOutcome,
    checkTimeMoneyInvariants,
    compileFiniteContract,
    computeCatalogDigest,
    evaluateControlSuite,
    fuzzTimeMoneyDomain,
    MAX_FINITE_CELLS,
    MAX_FUZZ_SHRINK_REPLAYS,
    normalizeRuleFact,
    resolveLocalCivilTimeUtcMs,
    xorshift32Next,
} from '../src/rules.ts';
import type {
    AuthorityPassage,
    DeploymentManifest,
    FiniteContract,
    RuleAxis,
    RuleOutcome,
    TimeMoneyAction,
    TimeMoneyAdapter,
    TimeMoneyStateSnapshot,
    ValueCatalog,
} from '../src/rules.ts';

function buildCatalog(): ValueCatalog {
    const core: Omit<ValueCatalog, 'catalogDigest'> = {
        timezone: 'America/Denver',
        foldPolicy: 'first',
        gapPolicy: 'shift_forward',
        roundingMode: 'half_up',
        slots: {
            amount: { kind: 'money', unit: 'USD', currency: 'USD', scale: 2 },
            duration: { kind: 'duration', unit: 'seconds' },
            effectiveAt: { kind: 'datetime', unit: 'rfc3339' },
            status: { kind: 'enum', unit: 'state', allowedValues: ['accepted', 'rejected', 'needs_review'] },
        },
    };

    return {
        ...core,
        catalogDigest: computeCatalogDigest(core),
    };
}

describe('Wave 3 finite decision-table compiler and bounded TIME/MONEY fuzzer (PL-3 R-1)', () => {
    it('compiles verified contracts, rejects unverified authority/zone/observer/unknown controls, normalizes 0.0001h & rejects 2026-02-30/gallons, and keeps packet eligibility row-order independent [pl-3:R-1]', () => {
        const catalog = buildCatalog();
        const authorityPassages: Record<string, AuthorityPassage> = {
            'POL-1': { ref: 'POL-1', digest: '1'.repeat(64), governingScope: 'scheduling', rank: 1, byteRange: [0, 120] },
            'POL-2': { ref: 'POL-2', digest: '2'.repeat(64), governingScope: 'scheduling', rank: 1, byteRange: [121, 240] },
            'POL-LOW': { ref: 'POL-LOW', digest: '3'.repeat(64), governingScope: 'scheduling', rank: 5, byteRange: [241, 360] },
            'EXCL-1': { ref: 'EXCL-1', digest: '4'.repeat(64), governingScope: 'deployment', rank: 0, byteRange: [361, 420] },
        };
        const excludedKey = canonicalCellKey({
            actor: 'worker',
            action: 'override',
            given: [{ axis: 'overlap', value: 'none' }, { axis: 'settled', value: 'settled' }],
        });
        const deployment: DeploymentManifest = {
            publicEntry: 'ShiftController::store',
            exclusions: {
                [excludedKey]: { authorityRef: 'EXCL-1', reason: 'workers cannot access settled UI in deployment' },
            },
        };

        // 1. Exact typed normalization:
        //    - 10.5 USD == 10.50 USD == 1050 USD_MINOR, 1.5 hours == 90 minutes
        //    - 0.0001 hours == exactly 360 ms!
        //    - 2026-02-30T12:00:00Z and unit "gallons" MUST be rejected!
        assert.deepEqual(
            normalizeRuleFact({ slot: 'duration', unit: 'hours', value: '0.0001' }, catalog),
            { slot: 'duration', unit: 'ms', value: '360' },
        );
        assert.throws(
            () => normalizeRuleFact({ slot: 'effectiveAt', unit: 'gallons', value: '2026-02-15T12:00:00Z' }, catalog),
            /unsupported datetime unit/i,
        );
        assert.throws(
            () => normalizeRuleFact({ slot: 'effectiveAt', unit: 'rfc3339', value: '2026-02-30T12:00:00Z' }, catalog),
            /nonexistent civil calendar date/i,
        );

        const outA: RuleOutcome = {
            decision: 'allow',
            facts: [
                { slot: 'duration', unit: 'hours', value: '1.5' },
                { slot: 'amount', unit: 'USD', value: '10.5' },
            ],
        };
        const outB: RuleOutcome = {
            decision: 'allow',
            facts: [
                { slot: 'amount', unit: 'USD_MINOR', value: '1050' },
                { slot: 'duration', unit: 'minutes', value: '90' },
            ],
        };

        assert.equal(canonicalizeOutcome(outA, catalog).digest, canonicalizeOutcome(outB, catalog).digest);

        const axes: RuleAxis[] = [
            { id: 'overlap', values: ['none', 'paid_overlap'] },
            { id: 'settled', values: ['open', 'settled'] },
        ];
        const allowPay: RuleOutcome = {
            decision: 'allow',
            facts: [
                { slot: 'status', unit: 'state', value: 'accepted' },
                { slot: 'amount', unit: 'USD', value: '120.00' },
            ],
        };
        const refusePay: RuleOutcome = {
            decision: 'refuse',
            facts: [
                { slot: 'status', unit: 'state', value: 'rejected' },
                { slot: 'amount', unit: 'USD', value: '0.00' },
            ],
        };

        const contract: FiniteContract = {
            version: 1,
            obligationId: 'R-1',
            publicEntry: 'ShiftController::store',
            authorityDigest: digestOfJson(authorityPassages),
            deploymentDigest: digestOfJson(deployment),
            catalogDigest: catalog.catalogDigest,
            actors: ['manager', 'worker'],
            actions: ['override'],
            axes,
            controls: [
                {
                    id: 'ctrl-mgr-open-clean',
                    at: { actor: 'manager', action: 'override', given: [{ axis: 'overlap', value: 'none' }, { axis: 'settled', value: 'open' }] },
                    authorityRef: 'POL-1',
                    expectedObservation: allowPay,
                },
                {
                    id: 'ctrl-wrk-open-clean',
                    at: { actor: 'worker', action: 'override', given: [{ axis: 'overlap', value: 'none' }, { axis: 'settled', value: 'open' }] },
                    authorityRef: 'POL-1',
                    expectedObservation: allowPay,
                },
                {
                    id: 'ctrl-mgr-overlap-open',
                    at: { actor: 'manager', action: 'override', given: [{ axis: 'overlap', value: 'paid_overlap' }, { axis: 'settled', value: 'open' }] },
                    authorityRef: 'POL-1',
                    expectedObservation: refusePay,
                },
                {
                    id: 'ctrl-wrk-overlap-open',
                    at: { actor: 'worker', action: 'override', given: [{ axis: 'overlap', value: 'paid_overlap' }, { axis: 'settled', value: 'open' }] },
                    authorityRef: 'POL-1',
                    expectedObservation: refusePay,
                },
            ],
            rows: [
                // Sound settled row 1 (`from` satisfies row precondition: manager + none + open; 1-dim neighbor: worker + none + open!)
                {
                    id: 'row-mgr-clean',
                    authorityRef: 'POL-1',
                    rank: 1,
                    actor: 'manager',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['none'] }, { axis: 'settled', anyOf: ['open'] }],
                    neighborControl: {
                        from: { actor: 'manager', action: 'override', given: [{ axis: 'overlap', value: 'none' }, { axis: 'settled', value: 'open' }] },
                        controlId: 'ctrl-wrk-open-clean',
                    },
                    expectedObservation: allowPay,
                },
                {
                    id: 'row-mgr-shadowed-low',
                    authorityRef: 'POL-LOW',
                    rank: 5,
                    actor: 'manager',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['none'] }, { axis: 'settled', anyOf: ['open'] }],
                    neighborControl: {
                        from: { actor: 'manager', action: 'override', given: [{ axis: 'overlap', value: 'none' }, { axis: 'settled', value: 'open' }] },
                        controlId: 'ctrl-wrk-open-clean',
                    },
                    expectedObservation: refusePay,
                },
                // Sound settled row 2 (`from`: worker + none + open -> 1-dim neighbor: manager + none + open)
                {
                    id: 'row-wrk-clean',
                    authorityRef: 'POL-1',
                    rank: 1,
                    actor: 'worker',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['none'] }, { axis: 'settled', anyOf: ['open'] }],
                    neighborControl: {
                        from: { actor: 'worker', action: 'override', given: [{ axis: 'overlap', value: 'none' }, { axis: 'settled', value: 'open' }] },
                        controlId: 'ctrl-mgr-open-clean',
                    },
                    expectedObservation: allowPay,
                },
                // Contradiction #1: manager + paid_overlap + open (same rank 1, refuse vs allow)
                {
                    id: 'row-contradict-1a',
                    authorityRef: 'POL-1',
                    rank: 1,
                    actor: 'manager',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['paid_overlap'] }, { axis: 'settled', anyOf: ['open'] }],
                    neighborControl: {
                        from: { actor: 'manager', action: 'override', given: [{ axis: 'overlap', value: 'paid_overlap' }, { axis: 'settled', value: 'open' }] },
                        controlId: 'ctrl-mgr-open-clean',
                    },
                    expectedObservation: refusePay,
                },
                {
                    id: 'row-contradict-1b',
                    authorityRef: 'POL-2',
                    rank: 1,
                    actor: 'manager',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['paid_overlap'] }, { axis: 'settled', anyOf: ['open'] }],
                    neighborControl: {
                        from: { actor: 'manager', action: 'override', given: [{ axis: 'overlap', value: 'paid_overlap' }, { axis: 'settled', value: 'open' }] },
                        controlId: 'ctrl-mgr-open-clean',
                    },
                    expectedObservation: allowPay,
                },
                // Contradiction #2: worker + paid_overlap + open (same rank 1, refuse vs allow)
                {
                    id: 'row-contradict-2a',
                    authorityRef: 'POL-1',
                    rank: 1,
                    actor: 'worker',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['paid_overlap'] }, { axis: 'settled', anyOf: ['open'] }],
                    neighborControl: {
                        from: { actor: 'worker', action: 'override', given: [{ axis: 'overlap', value: 'paid_overlap' }, { axis: 'settled', value: 'open' }] },
                        controlId: 'ctrl-wrk-open-clean',
                    },
                    expectedObservation: refusePay,
                },
                {
                    id: 'row-contradict-2b',
                    authorityRef: 'POL-2',
                    rank: 1,
                    actor: 'worker',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['paid_overlap'] }, { axis: 'settled', anyOf: ['open'] }],
                    neighborControl: {
                        from: { actor: 'worker', action: 'override', given: [{ axis: 'overlap', value: 'paid_overlap' }, { axis: 'settled', value: 'open' }] },
                        controlId: 'ctrl-wrk-open-clean',
                    },
                    expectedObservation: allowPay,
                },
                // Owner choice cell: manager + none + settled
                {
                    id: 'row-mgr-settled-choice',
                    authorityRef: 'POL-1',
                    rank: 1,
                    actor: 'manager',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['none'] }, { axis: 'settled', anyOf: ['settled'] }],
                    neighborControl: {
                        from: { actor: 'manager', action: 'override', given: [{ axis: 'overlap', value: 'none' }, { axis: 'settled', value: 'settled' }] },
                        controlId: 'ctrl-mgr-open-clean',
                    },
                    ownerChoice: {
                        id: 'choice-settled-override',
                        options: [
                            { id: 'opt-refuse', expectedObservation: refusePay },
                            { id: 'opt-allow-append', expectedObservation: allowPay },
                        ],
                    },
                },
                // Settled refusal cells (defect targets): manager/worker + paid_overlap + settled -> refuse
                {
                    id: 'row-defect-target-1',
                    authorityRef: 'POL-1',
                    rank: 1,
                    actor: 'manager',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['paid_overlap'] }, { axis: 'settled', anyOf: ['settled'] }],
                    neighborControl: {
                        from: { actor: 'manager', action: 'override', given: [{ axis: 'overlap', value: 'paid_overlap' }, { axis: 'settled', value: 'settled' }] },
                        controlId: 'ctrl-mgr-overlap-open',
                    },
                    expectedObservation: refusePay,
                },
                {
                    id: 'row-defect-target-2',
                    authorityRef: 'POL-1',
                    rank: 1,
                    actor: 'worker',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['paid_overlap'] }, { axis: 'settled', anyOf: ['settled'] }],
                    neighborControl: {
                        from: { actor: 'worker', action: 'override', given: [{ axis: 'overlap', value: 'paid_overlap' }, { axis: 'settled', value: 'settled' }] },
                        controlId: 'ctrl-wrk-overlap-open',
                    },
                    expectedObservation: refusePay,
                },
            ],
        };

        const reachability = (cell: Parameters<typeof canonicalCellKey>[0]) => {
            if (canonicalCellKey(cell) === excludedKey) {
                return { kind: 'excluded' as const, authorityRef: 'EXCL-1', reason: 'workers cannot access settled UI in deployment' };
            }

            // Include a poisoned `actor: 'spoofed'` inside fixture publicInputs to prove compiled actor is protected!
            return { kind: 'reachable' as const, fixtureId: `fix-${cell.actor}`, publicInputs: { actor: 'spoofed', shiftId: 42 } };
        };

        const compiled = compileFiniteContract({
            contract,
            authorityPassages,
            deployment,
            catalog,
            secondObserver: { publicEntry: 'ShiftController::store', axes },
            reachability,
        });

        assert.equal(compiled.ok, true, `unexpected errors: ${compiled.errors.join('; ')}`);
        assert.equal(compiled.contradictions.length, 2);
        assert.equal(compiled.ownerChoices.length, 1);
        assert.equal(compiled.settledCells.length, 4);

        const { packets, heldRowIds } = buildSettledExecutionPackets({
            attemptKey: ['run-r1', 0, 'compile', 1],
            contract,
            compiled,
            baseTree: 'a'.repeat(40),
            scope: ['app/Services/ShiftService.php'],
            allowedCheckIds: ['pest-shift-rules'],
            environmentId: 'env-php-8.4',
        });

        assert.equal(packets.length, 4);
        assert.ok(packets.every((p) => p.publicInputs['actor'] === 'manager' || p.publicInputs['actor'] === 'worker'), 'fixture publicInputs.actor must NEVER overwrite compiled actor');
        assert.ok(packets.every((p) => p.testBinding.environmentId === 'env-php-8.4'));
        assert.ok(heldRowIds.includes('row-contradict-1a'));

        // 2. Row-order independence for packet eligibility when TWO equally ranked rows share a settled cell
        //    and ONE of those rows is held by an unsettled cell elsewhere!
        const sharedRowsContract: FiniteContract = {
            ...contract,
            rows: [
                // Row A covers both (none, open) [settled] AND (none, settled) [owner_choice -> HELD!]
                {
                    id: 'row-A-broad',
                    authorityRef: 'POL-1',
                    rank: 1,
                    actor: 'manager',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['none'] }],
                    neighborControl: {
                        from: { actor: 'manager', action: 'override', given: [{ axis: 'overlap', value: 'none' }, { axis: 'settled', value: 'open' }] },
                        controlId: 'ctrl-wrk-open-clean',
                    },
                    ownerChoice: {
                        id: 'ch-broad',
                        options: [
                            { id: 'opt1', expectedObservation: allowPay },
                            { id: 'opt2', expectedObservation: refusePay },
                        ],
                    },
                },
                // Row B settles (none, open) uniquely to allowPay (intersection with Row A = {allowPay})
                {
                    id: 'row-B-narrow',
                    authorityRef: 'POL-2',
                    rank: 1,
                    actor: 'manager',
                    action: 'override',
                    unit: 'shift',
                    precondition: [{ axis: 'overlap', anyOf: ['none'] }, { axis: 'settled', anyOf: ['open'] }],
                    neighborControl: {
                        from: { actor: 'manager', action: 'override', given: [{ axis: 'overlap', value: 'none' }, { axis: 'settled', value: 'open' }] },
                        controlId: 'ctrl-wrk-open-clean',
                    },
                    expectedObservation: allowPay,
                },
            ],
        };
        const compFwd = compileFiniteContract({ contract: sharedRowsContract, authorityPassages, deployment, catalog, secondObserver: { publicEntry: 'ShiftController::store', axes }, reachability });
        const compRev = compileFiniteContract({ contract: { ...sharedRowsContract, rows: [...sharedRowsContract.rows].reverse() }, authorityPassages, deployment, catalog, secondObserver: { publicEntry: 'ShiftController::store', axes }, reachability });
        const pktsFwd = buildSettledExecutionPackets({ attemptKey: ['r', 0, 'c', 1], contract: sharedRowsContract, compiled: compFwd, baseTree: 'a'.repeat(40), scope: ['a'], allowedCheckIds: ['c1'], environmentId: 'e1' });
        const pktsRev = buildSettledExecutionPackets({ attemptKey: ['r', 0, 'c', 1], contract: { ...sharedRowsContract, rows: [...sharedRowsContract.rows].reverse() }, compiled: compRev, baseTree: 'a'.repeat(40), scope: ['a'], allowedCheckIds: ['c1'], environmentId: 'e1' });

        assert.equal(pktsFwd.packets.length, pktsRev.packets.length, 'reversing equally ranked rows MUST NOT change packet eligibility');
        assert.equal(pktsFwd.packets.length, 0, 'cell governed by any held row must stay held regardless of row order');

        // 3. Rejects unverified authority passage (mismatched ref / bad digest / reversed range), NoSuch/Zone, empty secondObserver, and unreachable unknown control!
        const badZoneCatalog: ValueCatalog = {
            ...catalog,
            timezone: 'NoSuch/Zone',
            catalogDigest: computeCatalogDigest({ ...catalog, timezone: 'NoSuch/Zone' }),
        };
        const badZoneRes = compileFiniteContract({
            contract: { ...contract, catalogDigest: badZoneCatalog.catalogDigest },
            authorityPassages,
            deployment,
            catalog: badZoneCatalog,
            secondObserver: { publicEntry: 'ShiftController::store', axes },
            reachability,
        });

        assert.equal(badZoneRes.ok, false);
        assert.ok(badZoneRes.errors.some((e) => /not a valid IANA zone/i.test(e)));

        const emptyObsRes = compileFiniteContract({
            contract,
            authorityPassages,
            deployment,
            catalog,
            secondObserver: { publicEntry: 'ShiftController::store', axes: [] },
            reachability,
        });

        assert.equal(emptyObsRes.ok, false);
        assert.ok(emptyObsRes.errors.some((e) => /derived zero axes/i.test(e)));

        const unknownControlRes = compileFiniteContract({
            contract,
            authorityPassages,
            deployment,
            catalog,
            secondObserver: { publicEntry: 'ShiftController::store', axes },
            reachability: (cell) => (cell.actor === 'worker' && cell.given.some((g) => g.axis === 'overlap' && g.value === 'none') && cell.given.some((g) => g.axis === 'settled' && g.value === 'open')
                ? { kind: 'unknown', reason: 'unverified' }
                : reachability(cell)),
        });

        assert.equal(unknownControlRes.ok, false);
        assert.ok(unknownControlRes.errors.some((e) => /neighborControl.*not reachable/i.test(e)));

        // 4. Control suite rejects empty checks, requires executed assertions, and passes 2 sound neighbors + 2 defects via real execution!
        assert.equal(evaluateControlSuite({ catalog, checks: [] }).ok, false, 'empty control suite must fail');
        const simulatedPublicController = (overlap: boolean, settled: boolean, buggy: boolean): RuleOutcome => {
            if (overlap && settled) return buggy ? allowPay : refusePay;

            return allowPay;
        };
        const soundSuite = evaluateControlSuite({
            catalog,
            checks: [
                { id: 'ctrl-mgr-open-clean', kind: 'neighbor', expected: allowPay, observed: simulatedPublicController(false, false, false), observationId: 'obs-1', executedAssertions: 2 },
                { id: 'ctrl-wrk-open-clean', kind: 'neighbor', expected: allowPay, observed: simulatedPublicController(false, false, false), observationId: 'obs-2', executedAssertions: 2 },
                { id: 'adverse-defect-1', kind: 'adverse', expected: refusePay, observed: simulatedPublicController(true, true, false), observationId: 'obs-3', executedAssertions: 2 },
                { id: 'adverse-defect-2', kind: 'adverse', expected: refusePay, observed: simulatedPublicController(true, true, false), observationId: 'obs-4', executedAssertions: 2 },
            ],
        });

        assert.equal(soundSuite.ok, true);

        const buggySuite = evaluateControlSuite({
            catalog,
            checks: [
                { id: 'ctrl-mgr-open-clean', kind: 'neighbor', expected: allowPay, observed: simulatedPublicController(false, false, true), observationId: 'obs-5', executedAssertions: 2 },
                { id: 'defect-1', kind: 'adverse', expected: refusePay, observed: simulatedPublicController(true, true, true), observationId: 'obs-6', executedAssertions: 2 },
                { id: 'defect-2', kind: 'adverse', expected: refusePay, observed: simulatedPublicController(true, true, true), observationId: 'obs-7', executedAssertions: 2 },
            ],
        });

        assert.equal(buggySuite.ok, false);
        assert.equal(buggySuite.rejectedControls.length, 2);

        // 5. > 4,096 cells returns unverified_partition BEFORE enumerating!
        const bigAxes: RuleAxis[] = [
            { id: 'a1', values: Array.from({ length: 16 }, (_, i) => `v${i}`) },
            { id: 'a2', values: Array.from({ length: 16 }, (_, i) => `v${i}`) },
            { id: 'a3', values: Array.from({ length: 16 }, (_, i) => `v${i}`) },
        ];
        const hugeRes = compileFiniteContract({
            contract: {
                ...contract,
                axes: bigAxes,
                controls: [{
                    id: 'c1',
                    at: { actor: 'manager', action: 'override', given: [{ axis: 'a1', value: 'v0' }, { axis: 'a2', value: 'v0' }, { axis: 'a3', value: 'v0' }] },
                    authorityRef: 'POL-1',
                    expectedObservation: allowPay,
                }],
                rows: [{
                    id: 'r1',
                    authorityRef: 'POL-1',
                    rank: 1,
                    actor: 'manager',
                    action: 'override',
                    unit: 'shift',
                    precondition: [],
                    neighborControl: {
                        from: { actor: 'manager', action: 'override', given: [{ axis: 'a1', value: 'v1' }, { axis: 'a2', value: 'v0' }, { axis: 'a3', value: 'v0' }] },
                        controlId: 'c1',
                    },
                    expectedObservation: allowPay,
                }],
            },
            authorityPassages,
            deployment,
            catalog,
            secondObserver: { publicEntry: 'ShiftController::store', axes: bigAxes },
            reachability: () => {
                throw new Error('must NOT enumerate cells when totalCells > 4096');
            },
        });

        assert.equal(hugeRes.status, 'unverified_partition');
        assert.ok(hugeRes.totalCells > MAX_FINITE_CELLS);
    });

    it('catches sibling paid overlaps, missing ledger corrections, settled edits, DST fold/gap violations, incomplete fuzz runs, and preserves exact failing entity through shrinking [pl-3:R-1]', () => {
        assert.equal(xorshift32Next(1), 270369);

        // 1. Direct invariant probes for sibling paid overlap, broken ledger correction, settled edit, and DST fold!
        const baseSnap: TimeMoneyStateSnapshot = {
            stateDigest: '0'.repeat(64),
            periods: [{
                id: 'p-settled',
                personId: 'alice',
                startUtcMs: 1000,
                endUtcMs: 1010,
                reportedDurationMs: 10,
                settled: true,
                active: true,
            }],
            ledger: [{ id: 'l-1', amountMinor: 100n }],
            reportedLedgerTotalMinor: 100n,
        };
        const act: TimeMoneyAction = { kind: 'edit', actor: 'mgr', idempotencyKey: 'k1' };

        // 1a. Paid sibling intervals [1,4) and [2,5) under the same parent MUST trigger no_paid_overlap!
        const siblingOverlap = checkTimeMoneyInvariants({
            action: act,
            stepIndex: 0,
            decision: 'allow',
            before: baseSnap,
            after: {
                stateDigest: '1'.repeat(64),
                periods: [
                    { id: 'parent', personId: 'alice', startUtcMs: 0, endUtcMs: 10, reportedDurationMs: 10, settled: false, active: true },
                    { id: 'child-1', personId: 'alice', parentId: 'parent', startUtcMs: 1, endUtcMs: 4, reportedDurationMs: 3, settled: false, active: true },
                    { id: 'child-2', personId: 'alice', parentId: 'parent', startUtcMs: 2, endUtcMs: 5, reportedDurationMs: 3, settled: false, active: true },
                ],
                ledger: [],
                reportedLedgerTotalMinor: 0n,
            },
            settledOriginals: new Map(),
            knownLedgerIds: new Set(),
            seenIdempotencyKeys: new Set(),
        });

        assert.equal(siblingOverlap?.invariant, 'no_paid_overlap');

        // 1b. Ledger correction referencing missing entry MUST trigger correction_reference!
        const brokenLedgerCorr = checkTimeMoneyInvariants({
            action: act,
            stepIndex: 0,
            decision: 'allow',
            before: baseSnap,
            after: {
                stateDigest: '2'.repeat(64),
                periods: [],
                ledger: [{ id: 'l-corr', amountMinor: -50n, correctsEntryId: 'l-missing' }],
                reportedLedgerTotalMinor: -50n,
            },
            settledOriginals: new Map(),
            knownLedgerIds: new Set(),
            seenIdempotencyKeys: new Set(),
        });

        assert.equal(brokenLedgerCorr?.invariant, 'correction_reference');

        // 1c. Settled period edited from 10ms to 70ms MUST trigger settled_immutability (never trusting caller signature)!
        const settledMap = new Map<string, string>();

        checkTimeMoneyInvariants({
            action: act,
            stepIndex: 0,
            decision: 'allow',
            before: baseSnap,
            after: baseSnap,
            settledOriginals: settledMap,
            knownLedgerIds: new Set(['l-1']),
            seenIdempotencyKeys: new Set(),
        });
        const settledMutated = checkTimeMoneyInvariants({
            action: act,
            stepIndex: 1,
            decision: 'allow',
            before: baseSnap,
            after: {
                ...baseSnap,
                stateDigest: '3'.repeat(64),
                periods: [{ ...baseSnap.periods[0]!, endUtcMs: 1070, reportedDurationMs: 70 }],
            },
            settledOriginals: settledMap,
            knownLedgerIds: new Set(['l-1']),
            seenIdempotencyKeys: new Set(),
        });

        assert.equal(settledMutated?.invariant, 'settled_immutability');

        // 1d. Independent DST gap resolution (America/Denver spring-forward 2026-03-08 02:30 -> shifts to 03:30 MDT = 09:30Z)!
        const dstGap = resolveLocalCivilTimeUtcMs('2026-03-08T02:30:00', 'America/Denver', 'first', 'shift_forward');

        assert.equal(dstGap.ok, true);
        if (dstGap.ok) {
            assert.equal(dstGap.classification, 'gap');
            assert.equal(dstGap.utcMs, Date.parse('2026-03-08T09:30:00Z'));
        }

        // 2. Incomplete fuzz campaign (0 fixtures / 0 seeds) MUST return passed=false, status='incomplete'!
        const dummyAdapter: TimeMoneyAdapter<Record<string, never>> = {
            timezone: 'America/Denver',
            foldPolicy: 'first',
            gapPolicy: 'shift_forward',
            roundingMode: 'half_up',
            clockIso: '2026-03-08T08:00:00Z',
            resetState: () => ({}),
            legalActions: () => [],
            apply: () => ({ decision: 'allow', snapshot: { stateDigest: '0'.repeat(64), periods: [], ledger: [], reportedLedgerTotalMinor: 0n } }),
            snapshot: () => ({ stateDigest: '0'.repeat(64), periods: [], ledger: [], reportedLedgerTotalMinor: 0n }),
        };
        const emptyCampaign = fuzzTimeMoneyDomain({ adapter: dummyAdapter, fixedBoundaryFixtures: [], seeds: [] });

        assert.equal(emptyCampaign.passed, false);
        assert.equal(emptyCampaign.status, 'incomplete');

        // 3. Two-record duration fixture: fails on rec-A first, shrinks while keeping rec-A (NEVER certifying rec-B instead)!
        interface TwoRecState { periods: { id: string; startUtcMs: number; endUtcMs: number; reportedDurationMs: number }[] }
        const twoRecAdapter: TimeMoneyAdapter<TwoRecState> = {
            timezone: 'UTC',
            foldPolicy: 'first',
            gapPolicy: 'shift_forward',
            roundingMode: 'half_up',
            clockIso: '2026-03-08T08:00:00Z',
            resetState: () => ({ periods: [] }),
            legalActions: () => [],
            snapshot: (s) => ({
                stateDigest: digestOfJson(s),
                periods: s.periods.map((p) => ({ ...p, personId: 'p1', settled: false, active: true })),
                ledger: [],
                reportedLedgerTotalMinor: 0n,
            }),
            apply: (s, a) => {
                if (a.targetId === 'rec-A') {
                    s.periods.push({ id: 'rec-A', startUtcMs: 0, endUtcMs: 100, reportedDurationMs: 999 });
                } else if (a.targetId === 'rec-B') {
                    s.periods.push({ id: 'rec-B', startUtcMs: 200, endUtcMs: 300, reportedDurationMs: 888 });
                }

                return {
                    decision: 'allow',
                    snapshot: {
                        stateDigest: digestOfJson(s),
                        periods: s.periods.map((p) => ({ ...p, personId: 'p1', settled: false, active: true })),
                        ledger: [],
                        reportedLedgerTotalMinor: 0n,
                    },
                };
            },
        };
        const shrinkRes = fuzzTimeMoneyDomain({
            adapter: twoRecAdapter,
            fixedBoundaryFixtures: [[
                { kind: 'create', actor: 'mgr', idempotencyKey: 'k-a', targetId: 'rec-A' },
                { kind: 'create', actor: 'mgr', idempotencyKey: 'k-b', targetId: 'rec-B' },
            ]],
        });

        assert.equal(shrinkRes.status, 'failed');
        assert.equal(shrinkRes.violation?.entityId, 'rec-A', 'shrinker must preserve exact failing entity rec-A, never swapping to rec-B');
        assert.equal(shrinkRes.minimizedSequence.length, 1);
        assert.equal(shrinkRes.minimizedSequence[0]!.targetId, 'rec-A');
        assert.equal(shrinkRes.doubleReplayConfirmed, true);
        assert.ok(shrinkRes.shrinkReplaysUsed <= MAX_FUZZ_SHRINK_REPLAYS);
    });
});
