import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    applyOptionalTranslation,
    computeTranslationCatalogDigest,
    computeVocabularyDigest,
    escapeUnknownIdentifier,
    evaluatePairedTranslationTrial,
    evaluateTranslationTrial,
    renderOperatorCard,
    validateFormalFinding,
} from '../src/cards.ts';
import type {
    CardVocabulary,
    FormalFindingEnvelope,
    PairedTranslationRecord,
    SubjectEvidenceRecord,
    VettedTranslationCatalog,
} from '../src/cards.ts';
import { defaultRiskBar } from '../src/risk.ts';
import type { RepositoryConfig } from '../src/config.ts';
import { taskPrompt } from '../src/prompt.ts';
import type { PunchList } from '../src/punch-list.ts';
import { buildScorecard, renderScorecard } from '../src/report.ts';
import { decodePhase, phaseContractForTask } from '../src/result.ts';
import { computeCatalogDigest } from '../src/rules.ts';
import type { RuleOutcome, ValueCatalog } from '../src/rules.ts';
import type { PunchListRun, RunState } from '../src/state.ts';

function buildFixture() {
    const catCore: Omit<ValueCatalog, 'catalogDigest'> = {
        timezone: 'America/Denver',
        foldPolicy: 'first',
        gapPolicy: 'shift_forward',
        roundingMode: 'half_up',
        slots: {
            amount: { kind: 'money', unit: 'USD', currency: 'USD', scale: 2 },
            status: { kind: 'enum', unit: 'state', allowedValues: ['accepted', 'rejected'] },
        },
    };
    const catalog: ValueCatalog = { ...catCore, catalogDigest: computeCatalogDigest(catCore) };

    const vocabCore: Omit<CardVocabulary, 'vocabularyDigest'> = {
        timezone: 'America/Denver',
        actors: { manager: 'Schedule Manager' },
        actions: { override_shift: { label: 'overrode a settled shift', screen: 'Shift Editor', polarity: 'affirmative' } },
        consequences: { double_pay: 'same worked hours were paid twice' },
        triggers: { save_overlap: 'saving an overlapping override on a settled shift' },
        frequencyBases: { routine_payroll: 'occurs every pay period when overrides overlap' },
        units: { USD_MINOR: 'USD cents', state: 'status' },
        unresolvedChoices: {
            'choice-settled-policy': {
                choiceId: 'choice-settled-policy',
                prompt: 'How should overrides on settled shifts behave?',
                options: [
                    { id: 'opt-refuse', label: 'Refuse override' },
                    { id: 'opt-append-correction', label: 'Create linked correction entry' },
                ],
                recommendation: 'opt-append-correction',
            },
        },
    };
    const vocab: CardVocabulary = { ...vocabCore, vocabularyDigest: computeVocabularyDigest(vocabCore) };

    const subjectOid = 'a'.repeat(40);
    const evidenceIndex: Record<string, SubjectEvidenceRecord> = {
        'obs-1': { ref: 'obs-1', subjectOid, summary: 'Pest overlap assertion failed', reachable: true },
        'obs-other-subject': { ref: 'obs-other-subject', subjectOid: 'b'.repeat(40), summary: 'different tree', reachable: true },
    };
    const authorityExpectations: Record<string, RuleOutcome> = {
        'RULE-NO-OVERLAP': {
            decision: 'refuse',
            facts: [
                { slot: 'status', unit: 'state', value: 'rejected' },
                { slot: 'amount', unit: 'USD', value: '0.00' },
            ],
        },
    };
    const finding: FormalFindingEnvelope = {
        findingId: 'F-PAY-1',
        attempt: ['run-r2', 0, 'audit', 1],
        lens: 'MONEY',
        severity: 'critical',
        likelihood: 'routine',
        confidence: 'confirmed',
        modality: 'must_not',
        triggerRef: 'save_overlap',
        frequencyBasisRef: 'routine_payroll',
        subjectOid,
        location: null,
        payload: {
            rule: 'RULE-NO-OVERLAP',
            actorRef: 'manager',
            actionRef: 'override_shift',
            inputs: [{ slot: 'amount', unit: 'USD', value: '120.00' }],
            observed: {
                decision: 'allow',
                facts: [
                    { slot: 'status', unit: 'state', value: 'accepted' },
                    { slot: 'amount', unit: 'USD', value: '120.00' },
                ],
            },
            expected: {
                decision: 'refuse',
                facts: [
                    { slot: 'status', unit: 'state', value: 'rejected' },
                    { slot: 'amount', unit: 'USD_MINOR', value: '0' },
                ],
            },
            consequenceRef: 'double_pay',
            evidenceRefs: [{ ref: 'obs-1', basis: 'observed' }],
            unresolvedChoiceIds: [],
        },
    };

    const templates: VettedTranslationCatalog['templates'] = {
        'plain-v1': {
            templateId: 'plain-v1',
            pattern: '[{{severity}}] {{lead}} {{actor}} {{action}} on {{screen}} ({{zone}}). {{conditions}} {{happened}} {{shouldHappen}} {{choice}} Options: {{options}}. Recommended: {{recommendation}}.',
            allowedVariants: {
                lead: [
                    { id: 'v-good', polarity: 'affirmative', modality: 'must_not', text: 'Summary:' },
                    { id: 'v-smuggled-facts', polarity: 'affirmative', modality: 'must_not', text: 'transferred 50 EUR in UTC' },
                    { id: 'v-negated', polarity: 'negated', modality: 'must_not', text: 'Summary:' },
                    { id: 'v-negated-prose', polarity: 'affirmative', modality: 'must_not', text: 'did not occur:' },
                    { id: 'v-unit-change', polarity: 'affirmative', modality: 'must_not', text: 'Summary:', unitOverride: 'EUR_MINOR' },
                    { id: 'v-reversed-opts', polarity: 'affirmative', modality: 'must_not', text: 'Summary:', optionOrderOverride: ['Fix', 'Accept'] },
                ],
            },
        },
        'incomplete-tpl': {
            templateId: 'incomplete-tpl',
            pattern: '[{{severity}}] {{actor}} {{action}}.',
            allowedVariants: {
                lead: [{ id: 'v-good', polarity: 'affirmative', modality: 'must_not', text: 'Summary:' }],
            },
        },
    };
    const translationCatalog: VettedTranslationCatalog = {
        catalogDigest: computeTranslationCatalogDigest({ templates }),
        templates,
    };

    return { catalog, vocab, subjectOid, evidenceIndex, authorityExpectations, finding, translationCatalog };
}

describe('Wave 3 formal Astra findings, immutable operator cards, and validated translation (PL-3 R-2)', () => {
    it('binds rendering to one immutable validated snapshot, validates typed inputs/modality/vocabulary digest, and delivers null-location formal findings through phase wire, remediation prompt, and report [pl-3:R-2]', () => {
        const { catalog, vocab, evidenceIndex, authorityExpectations, finding } = buildFixture();

        // 1. Valid confirmed defect with location=null validates and renders complete immutable card + full original envelope!
        const val = validateFormalFinding({
            finding,
            catalog,
            evidenceIndex,
            authorityExpectations,
            unresolvedChoices: vocab.unresolvedChoices,
        });

        assert.equal(val.ok, true);
        assert.equal(val.classification, 'confirmed_defect');

        const card = renderOperatorCard({ validation: val, vocabulary: vocab, catalog });

        assert.match(card.renderedMarkdown, /Schedule Manager/);
        assert.match(card.renderedMarkdown, /forbids/, 'must_not modality renders as forbids, not generic requires');
        assert.match(card.renderedMarkdown, /likelihood: routine/);
        assert.match(card.renderedMarkdown, /Recommended: Fix/);
        assert.equal(card.technicalEvidence.location, null);
        assert.equal(card.technicalEvidence.lens, 'MONEY');
        assert.equal(card.technicalEvidence.triggerRef, 'save_overlap');
        assert.equal(card.technicalEvidence.originalEnvelope.findingId, 'F-PAY-1');

        // Mutating the caller's original finding AFTER validation/render MUST NOT mutate the returned card!
        finding.payload.evidenceRefs[0]!.ref = 'mutated-ref';
        assert.equal(card.technicalEvidence.evidenceRefs[0]!.ref, 'obs-1');
        finding.payload.evidenceRefs[0]!.ref = 'obs-1';

        // Changing Denver to Paris under the same vocabularyDigest MUST throw!
        assert.throws(
            () => renderOperatorCard({
                validation: val,
                vocabulary: { ...vocab, timezone: 'Europe/Paris' },
                catalog,
            }),
            /vocabularyDigest mismatch/i,
        );

        // Nonnumeric multiline money input MUST fail validation!
        const badInputVal = validateFormalFinding({
            finding: {
                ...finding,
                payload: {
                    ...finding.payload,
                    inputs: [{ slot: 'amount', unit: 'USD', value: 'not-money\ninjected line' }],
                },
            },
            catalog,
            evidenceIndex,
            authorityExpectations,
            unresolvedChoices: vocab.unresolvedChoices,
        });

        assert.equal(badInputVal.ok, false);
        assert.ok(badInputVal.errors.some((e) => /input fact "amount" invalid/i.test(e)));

        // Modality `may` renders as `permits`, NOT `requires`, and choice recommendation appears visibly!
        const mayVal = validateFormalFinding({
            finding: { ...finding, modality: 'may' },
            catalog,
            evidenceIndex,
            authorityExpectations,
            unresolvedChoices: vocab.unresolvedChoices,
        });
        const mayCard = renderOperatorCard({ validation: mayVal, vocabulary: vocab, catalog });

        assert.match(mayCard.renderedMarkdown, /permits/);
        assert.doesNotMatch(mayCard.renderedMarkdown, /requires/);

        const qVal = validateFormalFinding({
            finding: {
                ...finding,
                confidence: 'high-confidence',
                modality: 'unknown',
                payload: {
                    ...finding.payload,
                    expected: { choiceRef: 'choice-settled-policy' },
                    unresolvedChoiceIds: ['choice-settled-policy'],
                },
            },
            catalog,
            evidenceIndex,
            authorityExpectations,
            unresolvedChoices: vocab.unresolvedChoices,
        });
        const qCard = renderOperatorCard({ validation: qVal, vocabulary: vocab, catalog });

        assert.match(qCard.renderedMarkdown, /Recommended: opt-append-correction/);

        // 2. End-to-end live wire + remediation prompt + report for a `location: null` formal finding!
        const contract = phaseContractForTask({
            mode: 'CLOSING_AUDIT',
            allowed: 'read-only',
            playbookDigest: 'p'.repeat(64),
            expectedStepNumbers: [1],
            expectedPaths: ['app/Pay.php'],
            isFirstAudit: true,
        });
        const decoded = decodePhase(contract, {
            reply: {
                status: 'done',
                summary: 'Audit found null-location formal defect.',
                guidanceUsed: [],
                steps: [{ step: 1, status: 'done', evidence: 'checked' }],
                findings: [],
                formalFindings: [finding],
                coverage: [{ path: 'app/Pay.php', units: ['Pay::total'], checks: 'MONEY', result: 'findings' }],
                requirementReview: [],
                walk: [],
            },
        });

        assert.equal(decoded.ok, true, decoded.ok ? '' : decoded.problems.join('; '));
        if (decoded.ok && decoded.kind === 'proposal') {
            assert.equal(decoded.result.formalFindings?.length, 1);
            assert.equal(decoded.result.formalFindings?.[0]!.location, null);

            // Remediation prompt delivers the original technical evidence for the null-location formal finding!
            const pl: PunchList = {
                schemaVersion: 1,
                id: 'pay',
                kind: 'feature',
                title: 'Pay',
                goal: 'Pay once',
                authority: [{ path: 'ladstack.json', governs: 'all' }],
                defaults: { profile: 'anthropic-opus-5.5' },
                tasks: [
                    { id: 'audit', title: 'Audit', mode: 'CLOSING_AUDIT', allowed: 'read-only', profile: 'openai-gpt-6.2-astra', steps: ['Audit'], outcomes: ['Done'] },
                    { id: 'fix', title: 'Fix', mode: 'REMEDIATION', allowed: 'code', profile: 'anthropic-opus-5.5', steps: ['Fix'], outcomes: ['Fixed'], checks: ['true'] },
                ],
            };
            const run: PunchListRun = {
                id: 'pay',
                file: '/pay.json',
                digest: 'd',
                branch: 'feature/pay',
                base: 'develop',
                after: 'hold',
                status: 'running',
                tasks: [
                    { id: 'audit', profile: 'openai-gpt-6.2-astra', status: 'done', sessionId: 's1', startCommit: 'a'.repeat(40), endCommit: 'a'.repeat(40), rounds: 0, turns: 1, result: decoded.result, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                    { id: 'fix', profile: 'anthropic-opus-5.5', status: 'pending', sessionId: null, startCommit: null, endCommit: null, rounds: 0, turns: 0, result: null, questions: [], runnerQuestion: false, nextMessage: null, failures: [], approvedPackages: [], pendingApproval: [], reverify: false },
                ],
            };
            const cfg = { gate: ['true'], frozen: [], wrapper: null, defaultProfile: 'anthropic-opus-5.5', ownerAnswers: 'docs/owners.md', requirementTests: null, risk: defaultRiskBar } as unknown as RepositoryConfig;
            const remPrompt = taskPrompt(pl, pl.tasks[1]!, run, cfg, '/repo');

            assert.match(remPrompt, /F-PAY-1/);
            assert.match(remPrompt, /RULE-NO-OVERLAP/);
            assert.match(remPrompt, /no v1 file:line locus/);

            // Scorecard report renders formal findings cleanly without crashing on null location!
            const state: RunState = {
                runId: 'run-r2',
                repository: '/repo',
                status: 'done',
                reason: null,
                createdAt: '2026-11-29T00:00:00Z',
                punchLists: [run],
            };
            const scorecard = buildScorecard(state, [], ['true'], false);
            const reportMd = renderScorecard(scorecard);

            assert.equal(scorecard.formalFindings?.length, 1);
            assert.match(reportMd, /Formal findings \(subject-bound\)/);
            assert.match(reportMd, /no v1 locus/);
        }

        assert.equal(escapeUnknownIdentifier('<script>alert(1)</script>'), '[unknown:&lt;script&gt;alert(1)&lt;/script&gt;]');
    });

    it('rejects smuggled prose facts (50 EUR in UTC), incomplete templates, malformed selections, negated/unit/option drift, and incomplete trial metrics [pl-3:R-2]', () => {
        const { catalog, vocab, evidenceIndex, authorityExpectations, finding, translationCatalog } = buildFixture();
        const val = validateFormalFinding({
            finding,
            catalog,
            evidenceIndex,
            authorityExpectations,
            unresolvedChoices: vocab.unresolvedChoices,
        });
        const card = renderOperatorCard({ validation: val, vocabulary: vocab, catalog });

        // 1. Valid vetted template with all mandatory slots accepted!
        const okRes = applyOptionalTranslation({
            card,
            selection: { templateId: 'plain-v1', phraseVariantIds: { lead: 'v-good' } },
            catalog: translationCatalog,
        });

        assert.equal(okRes.accepted, true);
        assert.match(okRes.renderedMarkdown, /America\/Denver/);
        assert.match(okRes.renderedMarkdown, /Recommended: Fix/);

        // 2. Smuggled contradicting prose ("transferred 50 EUR in UTC") MUST be rejected even with matching metadata!
        const smuggledRes = applyOptionalTranslation({
            card,
            selection: { templateId: 'plain-v1', phraseVariantIds: { lead: 'v-smuggled-facts' } },
            catalog: translationCatalog,
        });

        assert.equal(smuggledRes.accepted, false);
        assert.equal(smuggledRes.fallbackToCanonical, true);
        assert.equal(smuggledRes.renderedMarkdown, card.renderedMarkdown);

        // 3. Prose negation ("did not occur:") on an affirmative action MUST be rejected!
        const negProseRes = applyOptionalTranslation({
            card,
            selection: { templateId: 'plain-v1', phraseVariantIds: { lead: 'v-negated-prose' } },
            catalog: translationCatalog,
        });

        assert.equal(negProseRes.accepted, false);

        // 4. Incomplete template omitting conditions/recommendation MUST be rejected!
        const incompleteTplRes = applyOptionalTranslation({
            card,
            selection: { templateId: 'incomplete-tpl', phraseVariantIds: { lead: 'v-good' } },
            catalog: translationCatalog,
        });

        assert.equal(incompleteTplRes.accepted, false);
        assert.ok(incompleteTplRes.driftReasons.some((r) => /omits mandatory canonical slot/i.test(r)));

        // 5. Omitting phraseVariantIds MUST return fallback cleanly instead of throwing TypeError!
        const malformedRes = applyOptionalTranslation({
            card,
            selection: { templateId: 'plain-v1' },
            catalog: translationCatalog,
        });

        assert.equal(malformedRes.accepted, false);
        assert.equal(malformedRes.fallbackToCanonical, true);
        assert.equal(malformedRes.renderedMarkdown, card.renderedMarkdown);

        // 6. Negated polarity, unit change, reversed options, and extra field rejected!
        assert.equal(applyOptionalTranslation({ card, selection: { templateId: 'plain-v1', phraseVariantIds: { lead: 'v-negated' } }, catalog: translationCatalog }).accepted, false);
        assert.equal(applyOptionalTranslation({ card, selection: { templateId: 'plain-v1', phraseVariantIds: { lead: 'v-unit-change' } }, catalog: translationCatalog }).accepted, false);
        assert.equal(applyOptionalTranslation({ card, selection: { templateId: 'plain-v1', phraseVariantIds: { lead: 'v-reversed-opts' } }, catalog: translationCatalog }).accepted, false);
        assert.equal(applyOptionalTranslation({ card, selection: { templateId: 'plain-v1', phraseVariantIds: { lead: 'v-good' }, extraProse: 'bad' }, catalog: translationCatalog }).accepted, false);

        // 7. Trial retention gate rejects incomplete / null metrics AND measures 60 paired records directly!
        assert.equal(evaluateTranslationTrial({ changedFactCount: 0 }).retain, false, 'missing measurements must never retain');
        assert.equal(
            evaluateTranslationTrial({
                pairedCards: 60,
                changedFactCount: 0,
                comprehensionRate: 0.95,
                medianDecisionTimeReduction: 0.30,
                technicalRecallDropPoints: null as unknown as number,
            }).retain,
            false,
            'null technicalRecallDropPoints must never retain',
        );

        const paired60: PairedTranslationRecord[] = Array.from({ length: 60 }, (_, idx) => ({
            cardId: `card-${idx}`,
            changedFacts: 0,
            comprehensionCorrect: idx < 56, // 93.3% >= 90%
            canonicalDecisionMs: 20_000,
            translatedDecisionMs: 14_000, // 30% faster >= 25%
            canonicalTechnicalRecallScore: 95,
            translatedTechnicalRecallScore: 93, // 2pt drop <= 3pt
        }));
        const trialRes = evaluatePairedTranslationTrial(paired60);

        assert.equal(trialRes.retain, true);
        assert.equal(trialRes.metrics.pairedCards, 60);
        assert.equal(trialRes.metrics.changedFactCount, 0);
    });
});
