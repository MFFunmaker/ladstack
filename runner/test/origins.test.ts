import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
    interpretFourCellBits,
    materializeGitFourCell,
    MIN_RULE_SHADOW_CHANGES,
    nominateCausalHypothesis,
    ProjectRuleTrial,
    runFourCellIntervention,
} from '../src/origins.ts';
import type { FourCellId, ProjectLocalRuleSpec } from '../src/origins.ts';

function runGit(cwd: string, ...args: string[]): string {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });

    assert.equal(res.status, 0, res.stderr || res.stdout);

    return res.stdout.trim();
}

describe('Wave 3 four-cell causal intervention replay and project-local rule trials (PL-3 R-4)', () => {
    it('materializes real Git four-cell trees, enforces parent/child/equivalence/reset-token/control/witness-binding invariants, and keeps failed controls or stale witnesses unresolved [pl-3:R-4]', async () => {
        // Verify exact truth table in (00, 01, 10, 11) order
        assert.equal(interpretFourCellBits('0001'), 'interaction');
        assert.equal(interpretFourCellBits('0011'), 'implicates_A');
        assert.equal(interpretFourCellBits('0101'), 'implicates_B');
        assert.equal(interpretFourCellBits('0111'), 'either_sufficient');
        assert.equal(interpretFourCellBits('1111'), 'predates_both');
        assert.equal(interpretFourCellBits('0000'), 'fails_to_reproduce');
        assert.equal(interpretFourCellBits('1010'), 'conditional_unresolved');

        // 1. Real Git four-cell materialization (`00=P`, `01=P+B`, `10=P+A`, `11=P+A+B`)!
        const repoDir = mkdtempSync(join(tmpdir(), 'lad-pl3-4cell-repo-'));
        const wtScratch = mkdtempSync(join(tmpdir(), 'lad-pl3-4cell-wt-'));

        try {
            runGit(repoDir, 'init');
            runGit(repoDir, 'config', 'user.email', 'test@example.com');
            runGit(repoDir, 'config', 'user.name', 'Test');
            writeFileSync(join(repoDir, 'a.txt'), 'base-a\n');
            writeFileSync(join(repoDir, 'b.txt'), 'base-b\n');
            runGit(repoDir, 'add', '.');
            runGit(repoDir, 'commit', '-m', 'parent P');
            const parentCommit = runGit(repoDir, 'rev-parse', 'HEAD');
            const parentTree = runGit(repoDir, 'rev-parse', 'HEAD^{tree}');

            writeFileSync(join(repoDir, 'a.txt'), 'delta-a\n');
            runGit(repoDir, 'commit', '-am', 'delta A');
            const deltaACommit = runGit(repoDir, 'rev-parse', 'HEAD');

            writeFileSync(join(repoDir, 'b.txt'), 'delta-b\n');
            runGit(repoDir, 'commit', '-am', 'delta B');
            const deltaBCommit = runGit(repoDir, 'rev-parse', 'HEAD');
            const childTree = runGit(repoDir, 'rev-parse', 'HEAD^{tree}');

            const realNomination = nominateCausalHypothesis({
                occurrence: 1,
                taskId: 'audit-fixes',
                attempt: 2,
                findingId: 'F-GIT-INT-1',
                minimizedWitnessDigest: 'w'.repeat(64),
                alternativeExplanation: 'Delta A alone or Delta B alone',
                parentOid: parentTree,
                childOid: childTree,
                deltaA: { id: deltaACommit, description: 'Delta A' },
                deltaB: { id: deltaBCommit, description: 'Delta B' },
                environmentId: 'env-git',
                checkId: 'chk-git',
                neighborCheckId: 'chk-neighbor',
                preservedSiblingCases: ['sib-1'],
                witnessSourceDigest: 's'.repeat(64),
            });

            let obsCounter = 0;
            const gitInteraction = await runFourCellIntervention({
                nomination: realNomination,
                materializeCell: async (cellId) => materializeGitFourCell({
                    repoRoot: repoDir,
                    cellId,
                    parentOid: parentCommit,
                    deltaACommit,
                    deltaBCommit,
                    tempDir: wtScratch,
                }),
                runCellCheck: async (cellId, _treeOid, repeat) => {
                    obsCounter += 1;

                    return {
                        resetToken: `reset-${cellId}-${repeat}-${obsCounter}`,
                        observationId: `obs-${cellId}-${repeat}-${obsCounter}`,
                        defectPresent: cellId === '11',
                        neighborPassed: true,
                        preservedSiblingsPassed: true,
                        sourceDigest: 's'.repeat(64),
                    };
                },
            });

            assert.equal(gitInteraction.attribution, 'interaction', gitInteraction.reason);
            assert.equal(gitInteraction.bitPattern, '0001');
            assert.equal(gitInteraction.cells.length, 4);
            assert.equal(gitInteraction.cells[0]!.treeOid, parentTree);
            assert.equal(gitInteraction.cells[3]!.treeOid, childTree);
        } finally {
            rmSync(repoDir, { recursive: true, force: true });
            rmSync(wtScratch, { recursive: true, force: true });
        }

        const baseNomination = nominateCausalHypothesis({
            occurrence: 1,
            taskId: 'audit-fixes',
            attempt: 2,
            findingId: 'F-INT-1',
            minimizedWitnessDigest: 'w'.repeat(64),
            alternativeExplanation: 'Delta A alone or Delta B alone',
            parentOid: '0'.repeat(40),
            childOid: 'c'.repeat(40),
            deltaA: { id: 'fix-A', description: 'Delta A' },
            deltaB: { id: 'fix-B', description: 'Delta B' },
            environmentId: 'env-1',
            checkId: 'pest-overlap',
            neighborCheckId: 'pest-adjacent-clean',
            preservedSiblingCases: ['case-sibling-1', 'case-sibling-2'],
            witnessSourceDigest: 's'.repeat(64),
        });
        const cellTrees: Record<FourCellId, string> = {
            '00': '0'.repeat(40),
            '01': '1'.repeat(40),
            '10': '2'.repeat(40),
            '11': 'c'.repeat(40),
        };
        let seq = 0;
        const freshTokens = (cellId: FourCellId, repeat: 1 | 2) => {
            seq += 1;

            return { resetToken: `rst-${cellId}-${repeat}-${seq}`, observationId: `obs-${cellId}-${repeat}-${seq}` };
        };

        // 2. Cell `00` differing from nominated parentOid MUST return `unresolved`!
        const wrongParent = await runFourCellIntervention({
            nomination: baseNomination,
            materializeCell: async (cellId) => ({ ok: true, treeOid: cellId === '00' ? 'f'.repeat(40) : cellTrees[cellId] }),
            runCellCheck: async (cellId, _t, repeat) => ({ ...freshTokens(cellId, repeat), defectPresent: cellId === '11', neighborPassed: true, preservedSiblingsPassed: true, sourceDigest: 's'.repeat(64) }),
        });

        assert.equal(wrongParent.attribution, 'unresolved');
        assert.match(wrongParent.reason, /cell 00.*does not match nominated parentOid/i);

        // 3. Failed neighbor control MUST keep bitPattern='0001' AND return attribution='unresolved'!
        const failedNeighbor = await runFourCellIntervention({
            nomination: baseNomination,
            materializeCell: async (cellId) => ({ ok: true, treeOid: cellTrees[cellId] }),
            runCellCheck: async (cellId, _t, repeat) => ({
                ...freshTokens(cellId, repeat),
                defectPresent: cellId === '11',
                neighborPassed: cellId !== '11',
                preservedSiblingsPassed: true,
                sourceDigest: 's'.repeat(64),
            }),
        });

        assert.equal(failedNeighbor.attribution, 'unresolved');
        assert.equal(failedNeighbor.bitPattern, '0001');
        assert.equal(failedNeighbor.neighborRejected, true);

        // 4. Regressed sibling MUST return attribution='unresolved' (preserving bitPattern='0001')!
        const regressedSibling = await runFourCellIntervention({
            nomination: baseNomination,
            materializeCell: async (cellId) => ({ ok: true, treeOid: cellTrees[cellId] }),
            runCellCheck: async (cellId, _t, repeat) => ({
                ...freshTokens(cellId, repeat),
                defectPresent: cellId === '11',
                neighborPassed: true,
                preservedSiblingsPassed: cellId !== '11',
                sourceDigest: 's'.repeat(64),
            }),
        });

        assert.equal(regressedSibling.attribution, 'unresolved');
        assert.equal(regressedSibling.bitPattern, '0001');
        assert.equal(regressedSibling.siblingRegressed, true);

        // 5. Missing OR drifted sourceDigest for a pinned witnessSourceDigest MUST set requiresWitnessRebind=true and return attribution='unresolved'!
        const omittedSourceDigest = await runFourCellIntervention({
            nomination: baseNomination,
            materializeCell: async (cellId) => ({ ok: true, treeOid: cellTrees[cellId] }),
            runCellCheck: async (cellId, _t, repeat) => ({
                ...freshTokens(cellId, repeat),
                defectPresent: cellId === '11',
                neighborPassed: true,
                preservedSiblingsPassed: true,
                // sourceDigest intentionally omitted!
            }),
        });

        assert.equal(omittedSourceDigest.attribution, 'unresolved');
        assert.equal(omittedSourceDigest.requiresWitnessRebind, true);

        // 6. Duplicate resetToken across repeats MUST fail closed (`unresolved`)!
        const dupReset = await runFourCellIntervention({
            nomination: baseNomination,
            materializeCell: async (cellId) => ({ ok: true, treeOid: cellTrees[cellId] }),
            runCellCheck: async (cellId, _t, repeat) => ({
                resetToken: 'reused-reset-token',
                observationId: `obs-${cellId}-${repeat}`,
                defectPresent: cellId === '11',
                neighborPassed: true,
                preservedSiblingsPassed: true,
                sourceDigest: 's'.repeat(64),
            }),
        });

        assert.equal(dupReset.attribution, 'unresolved');
        assert.match(dupReset.reason, /distinct independent reset/i);
    });

    it('freezes immutable rule spec, counts only distinct changes, makes withdrawal terminal, and rejects negative regressions on removal trial [pl-3:R-4]', () => {
        // 1. Mutating caller spec cannot alter frozen trial digest, and duplicate changeIds NEVER count!
        const mutableSpec = {
            ruleId: 'phpstan-no-float-money',
            kind: 'phpstan' as const,
            ruleDigest: 'r'.repeat(64),
            equivalentGuidanceId: 'MONEY-float',
        };
        const trial = new ProjectRuleTrial(mutableSpec as ProjectLocalRuleSpec);

        (mutableSpec as { ruleDigest: string }).ruleDigest = 'x'.repeat(64);
        assert.equal(trial.spec.ruleDigest, 'r'.repeat(64), 'mutating caller spec must not alter trial ruleDigest');

        assert.equal(trial.qualifyBaseline({
            flaggedDefectiveVersion: true,
            passedCorrectedVersion: true,
            passedValidNearMiss: true,
        }).ok, true);

        // Recording the SAME changeId 10 times MUST count only 1 distinct change!
        for (let i = 0; i < 10; i += 1) {
            trial.recordShadowChange({ changeId: 'same-change-id', isVerifiedGoodCase: true, ruleTriggered: false });
        }
        assert.equal(trial.shadowedChanges, 1, 'duplicate changeIds must not inflate shadow count');
        assert.equal(trial.status, 'shadowing');

        // Withdrawal on first good-case rejection is STRICTLY TERMINAL — requalifying baseline MUST fail!
        assert.equal(trial.recordShadowChange({ changeId: 'good-fail', isVerifiedGoodCase: true, ruleTriggered: true }).status, 'withdrawn');
        assert.equal(trial.qualifyBaseline({
            flaggedDefectiveVersion: true,
            passedCorrectedVersion: true,
            passedValidNearMiss: true,
        }).ok, false, 'withdrawn rule trial must NEVER be requalified');
        assert.equal(trial.status, 'withdrawn');
        assert.equal(trial.approveAdoption('operator', true, 'r'.repeat(64)).ok, false);

        // 2. Clean rule with 10 distinct shadow changes adopts with matching digest, and rejects regressionsObserved = -1!
        const goodRule = new ProjectRuleTrial({
            ruleId: 'pest-arch-immutable-settled',
            kind: 'pest_arch',
            ruleDigest: 'g'.repeat(64),
            equivalentGuidanceId: 'MONEY-settled',
        });

        assert.equal(goodRule.qualifyBaseline({
            flaggedDefectiveVersion: true,
            passedCorrectedVersion: true,
            passedValidNearMiss: true,
        }).ok, true);

        for (let i = 1; i <= MIN_RULE_SHADOW_CHANGES; i += 1) {
            goodRule.recordShadowChange({ changeId: `distinct-change-${i}`, isVerifiedGoodCase: true, ruleTriggered: false });
        }
        assert.equal(goodRule.status, 'ready_for_approval');
        assert.equal(goodRule.approveAdoption('operator', true, 'wrong-digest').ok, false);
        assert.equal(goodRule.approveAdoption('operator', true, 'g'.repeat(64)).ok, true);
        assert.equal(goodRule.status, 'adopted');

        assert.equal(
            goodRule.trialEquivalentGuidanceRemoval({
                separateTrialRun: true,
                regressionsObserved: -1,
                ownerApprovedRemoval: true,
                independentEvidenceRef: 'trial-rep-1',
            }).ok,
            false,
            'negative regressionsObserved must be rejected',
        );
        assert.equal(
            goodRule.trialEquivalentGuidanceRemoval({
                separateTrialRun: true,
                regressionsObserved: 0,
                ownerApprovedRemoval: true,
                independentEvidenceRef: 'trial-rep-2',
            }).ok,
            true,
        );
        assert.equal(goodRule.guidanceRemovalTrialStatus, 'passed');
    });
});
