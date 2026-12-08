import { digestOfJson } from './kernel.ts';
import type { AttemptKey, Digest, Oid } from './kernel.ts';
import { canonicalizeOutcome, computeCatalogDigest, isValidIanaTimezone, normalizeRuleFact } from './rules.ts';
import type { CanonicalOutcome, RuleFact, RuleOutcome, ValueCatalog } from './rules.ts';
import { describeSchemaErrors, findingShape } from './schemas.ts';

export const MIN_TRANSLATION_TRIAL_CARDS = 60;
export const MIN_TRANSLATION_COMPREHENSION = 0.90;
export const MIN_TRANSLATION_TIME_REDUCTION = 0.25;
export const MAX_TECHNICAL_RECALL_DROP_POINTS = 3;

export interface EvidenceRef {
    ref: string;
    basis: 'observed' | 'inferred';
}

export type ExpectedSpec = RuleOutcome | { choiceRef: string };

export interface FormalFindingPayload {
    rule: string;
    actorRef: string;
    actionRef: string;
    inputs: readonly RuleFact[];
    observed: RuleOutcome;
    expected: ExpectedSpec;
    consequenceRef: string;
    evidenceRefs: readonly EvidenceRef[];
    unresolvedChoiceIds: readonly string[];
}

export interface FormalFindingEnvelope {
    findingId: string;
    attempt: AttemptKey;
    lens: string;
    severity: 'critical' | 'high' | 'medium' | 'low';
    likelihood: 'deliberate' | 'routine' | 'uncommon' | 'rare';
    confidence: 'confirmed' | 'high-confidence' | 'hypothesis';
    modality: 'must' | 'must_not' | 'may' | 'unknown';
    triggerRef: string;
    frequencyBasisRef: string;
    subjectOid: Oid;
    /** Optional v1 location; may be null when a finding has no representable v1 file:line locus. */
    location?: string | null;
    payload: FormalFindingPayload;
}

export interface SubjectEvidenceRecord {
    ref: string;
    subjectOid: Oid;
    summary: string;
    reachable: boolean;
}

export interface UnresolvedChoiceSpec {
    choiceId: string;
    prompt: string;
    options: readonly { id: string; label: string }[];
    recommendation: string | null;
}

export interface CardVocabulary {
    vocabularyDigest: Digest;
    timezone: string;
    actors: Record<string, string>;
    actions: Record<string, { label: string; screen: string; polarity: 'affirmative' | 'negated' }>;
    consequences: Record<string, string>;
    triggers: Record<string, string>;
    frequencyBases: Record<string, string>;
    units: Record<string, string>;
    unresolvedChoices: Record<string, UnresolvedChoiceSpec>;
}

/** Computes canonical digest over all pinned vocabulary entries (including timezone!). */
export function computeVocabularyDigest(vocab: Omit<CardVocabulary, 'vocabularyDigest'>): Digest {
    return digestOfJson({
        timezone: vocab.timezone,
        actors: vocab.actors,
        actions: vocab.actions,
        consequences: vocab.consequences,
        triggers: vocab.triggers,
        frequencyBases: vocab.frequencyBases,
        units: vocab.units,
        unresolvedChoices: vocab.unresolvedChoices,
    });
}

export interface FormalFindingValidationResult {
    ok: boolean;
    classification: 'confirmed_defect' | 'question' | 'hypothesis' | 'invalid';
    errors: readonly string[];
    /** Deep-frozen immutable snapshot of the validated envelope; bound directly to `renderOperatorCard`. */
    validatedFinding: FormalFindingEnvelope | null;
    catalogDigest: Digest | null;
    canonicalInputs: readonly RuleFact[];
    canonicalObserved: CanonicalOutcome | null;
    canonicalExpected: CanonicalOutcome | null;
    resolvedChoice: UnresolvedChoiceSpec | null;
}

export interface CardSentenceTree {
    findingId: string;
    classification: 'confirmed_defect' | 'question' | 'hypothesis';
    actorId: string;
    actorLabel: string;
    actionId: string;
    actionLabel: string;
    actionPolarity: 'affirmative' | 'negated';
    screenLabel: string;
    modality: FormalFindingEnvelope['modality'];
    severity: FormalFindingEnvelope['severity'];
    likelihood: FormalFindingEnvelope['likelihood'];
    confidence: FormalFindingEnvelope['confidence'];
    currencies: readonly string[];
    zone: string;
    units: readonly string[];
    quantities: readonly { slot: string; unit: string; value: string }[];
    optionOrder: readonly string[];
    recommendation: string | null;
    whoDidWhat: string;
    underConditions: string;
    whatHappened: string;
    whatShouldHappen: string;
    remainingChoice: string;
    uncertaintyNotes: readonly string[];
    digest: Digest;
}

export interface OperatorCard {
    findingId: string;
    classification: 'confirmed_defect' | 'question' | 'hypothesis';
    canonicalTree: CardSentenceTree;
    renderedMarkdown: string;
    /** Complete immutable technical evidence retained for remediators (even when location is null). */
    technicalEvidence: {
        originalEnvelope: FormalFindingEnvelope;
        findingId: string;
        attempt: AttemptKey;
        subjectOid: Oid;
        location: string | null;
        lens: string;
        rule: string;
        modality: FormalFindingEnvelope['modality'];
        likelihood: FormalFindingEnvelope['likelihood'];
        confidence: FormalFindingEnvelope['confidence'];
        triggerRef: string;
        frequencyBasisRef: string;
        consequenceRef: string;
        canonicalInputs: readonly RuleFact[];
        observed: CanonicalOutcome;
        expected: CanonicalOutcome | { choiceRef: string };
        evidenceRefs: readonly EvidenceRef[];
        unresolvedChoiceIds: readonly string[];
    };
}

export interface VettedPhraseVariant {
    id: string;
    polarity: 'affirmative' | 'negated';
    modality: FormalFindingEnvelope['modality'];
    /** Pure structural phrasing (MUST NOT contain numbers, currencies, units, timezones, or contradicting negations). */
    text: string;
    /** Optional unit remap (any unit change from canonical card MUST be rejected by the verifier). */
    unitOverride?: string;
    /** Optional option order remap (any reordered option list MUST be rejected by the verifier). */
    optionOrderOverride?: readonly string[];
    /** Optional recommendation override (any drift MUST be rejected by the verifier). */
    recommendationOverride?: string | null;
}

export interface VettedTemplate {
    templateId: string;
    /** Pattern containing all mandatory canonical slots populated ONLY by the controller. */
    pattern: string;
    allowedVariants: Record<string, readonly VettedPhraseVariant[]>;
}

export interface VettedTranslationCatalog {
    catalogDigest: Digest;
    templates: Record<string, VettedTemplate>;
}

export function computeTranslationCatalogDigest(catalog: Omit<VettedTranslationCatalog, 'catalogDigest'>): Digest {
    return digestOfJson({ templates: catalog.templates });
}

export interface TranslationSelection {
    templateId: string;
    phraseVariantIds: Record<string, string>;
}

export interface TranslationResult {
    accepted: boolean;
    fallbackToCanonical: boolean;
    driftReasons: readonly string[];
    renderedMarkdown: string;
    tree: CardSentenceTree;
}

export interface TranslationTrialMetrics {
    pairedCards: number;
    changedFactCount: number;
    comprehensionRate: number;
    medianDecisionTimeReduction: number;
    technicalRecallDropPoints: number;
}

export interface PairedTranslationRecord {
    cardId: string;
    changedFacts: number;
    comprehensionCorrect: boolean;
    canonicalDecisionMs: number;
    translatedDecisionMs: number;
    canonicalTechnicalRecallScore: number;
    translatedTechnicalRecallScore: number;
}

function deepFreezeClone<T>(value: T): T {
    const cloned = structuredClone(value);
    const freeze = (obj: unknown): void => {
        if (obj === null || typeof obj !== 'object') return;
        Object.freeze(obj);
        for (const v of Object.values(obj as Record<string, unknown>)) {
            freeze(v);
        }
    };

    freeze(cloned);

    return cloned;
}

/** Escapes unknown identifiers so untrusted strings cannot forge prose or markdown/HTML markup. */
export function escapeUnknownIdentifier(raw: string): string {
    const cleaned = escapeCardText(raw);

    return `[unknown:${cleaned}]`;
}

/** Escapes displayed scalar text values cleanly against control characters and markup injection. */
export function escapeCardText(raw: string): string {
    return raw
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/[`[\]\r\n]/g, '_');
}

/**
 * Validates a `FormalFindingEnvelope` against `schema/finding.schema.json`, pinned catalog, typed
 * inputs, subject-bound observed evidence, independent authority expectations, and actual unresolved
 * choices, returning a single deep-frozen immutable snapshot for `renderOperatorCard` (PL-3 R-2).
 */
export function validateFormalFinding(input: {
    finding: FormalFindingEnvelope;
    catalog: ValueCatalog;
    evidenceIndex: Record<string, SubjectEvidenceRecord>;
    authorityExpectations: Record<string, RuleOutcome>;
    unresolvedChoices: Record<string, UnresolvedChoiceSpec>;
}): FormalFindingValidationResult {
    const errors: string[] = [];
    const frozenFinding = deepFreezeClone(input.finding);

    if (!findingShape(frozenFinding)) {
        return {
            ok: false,
            classification: 'invalid',
            errors: describeSchemaErrors(findingShape.errors, (ptr) => ptr || 'finding'),
            validatedFinding: null,
            catalogDigest: null,
            canonicalInputs: [],
            canonicalObserved: null,
            canonicalExpected: null,
            resolvedChoice: null,
        };
    }

    // 0. Verify catalog integrity & valid IANA timezone!
    const actualCatDigest = computeCatalogDigest(input.catalog);

    if (input.catalog.catalogDigest !== actualCatDigest) {
        errors.push(`catalogDigest mismatch (declared=${input.catalog.catalogDigest}, actual=${actualCatDigest})`);
    }
    if (!isValidIanaTimezone(input.catalog.timezone)) {
        errors.push(`catalog timezone "${input.catalog.timezone}" is not a valid IANA zone`);
    }

    // 1. Validate & normalize EVERY typed input fact against the pinned catalog!
    const canonicalInputs: RuleFact[] = [];
    const seenInputSlots = new Set<string>();

    for (const fact of frozenFinding.payload.inputs) {
        if (seenInputSlots.has(fact.slot)) {
            errors.push(`duplicate input slot "${fact.slot}"`);
            continue;
        }
        seenInputSlots.add(fact.slot);
        try {
            canonicalInputs.push(normalizeRuleFact(fact, input.catalog));
        } catch (err) {
            errors.push(`input fact "${fact.slot}" invalid: ${(err as Error).message}`);
        }
    }
    canonicalInputs.sort((a, b) => a.slot.localeCompare(b.slot));

    // 2. Resolve observed evidence strictly on the named subjectOid!
    let hasReachableObserved = false;

    for (const ev of frozenFinding.payload.evidenceRefs) {
        const rec = input.evidenceIndex[ev.ref];

        if (rec === undefined) {
            errors.push(`evidenceRef "${ev.ref}" does not resolve in evidenceIndex`);
            continue;
        }
        if (rec.subjectOid !== frozenFinding.subjectOid) {
            errors.push(`evidenceRef "${ev.ref}" belongs to subject ${rec.subjectOid}, not finding subject ${frozenFinding.subjectOid}`);
            continue;
        }
        if (ev.basis === 'observed' && rec.reachable) {
            hasReachableObserved = true;
        }
    }

    // 3. Canonicalize observed outcome (enforcing typed catalog + semantic slot uniqueness).
    let canonicalObserved: CanonicalOutcome | null = null;

    try {
        canonicalObserved = canonicalizeOutcome(frozenFinding.payload.observed, input.catalog);
    } catch (err) {
        errors.push(`observed outcome invalid: ${(err as Error).message}`);
    }

    // 4. Resolve expected outcome or unresolved choiceRef against independent authority!
    let canonicalExpected: CanonicalOutcome | null = null;
    let resolvedChoice: UnresolvedChoiceSpec | null = null;

    if ('choiceRef' in frozenFinding.payload.expected) {
        const choiceId = frozenFinding.payload.expected.choiceRef;
        const spec = input.unresolvedChoices[choiceId];

        if (spec === undefined) {
            errors.push(`expected.choiceRef "${choiceId}" does not name an actual unresolved choice`);
        } else {
            resolvedChoice = deepFreezeClone(spec);
        }
        if (!frozenFinding.payload.unresolvedChoiceIds.includes(choiceId)) {
            errors.push(`expected.choiceRef "${choiceId}" must also be listed in unresolvedChoiceIds`);
        }
    } else {
        try {
            canonicalExpected = canonicalizeOutcome(frozenFinding.payload.expected, input.catalog);
            const authExp = input.authorityExpectations[frozenFinding.payload.rule];

            if (authExp === undefined) {
                errors.push(`rule "${frozenFinding.payload.rule}" has no independent authority expectation`);
            } else {
                const canonAuth = canonicalizeOutcome(authExp, input.catalog);

                if (canonAuth.digest !== canonicalExpected.digest) {
                    errors.push(`expected outcome for rule "${frozenFinding.payload.rule}" disagrees with independent authority expectation`);
                }
            }
        } catch (err) {
            errors.push(`expected outcome invalid: ${(err as Error).message}`);
        }
    }

    for (const cid of frozenFinding.payload.unresolvedChoiceIds) {
        if (input.unresolvedChoices[cid] === undefined) {
            errors.push(`unresolvedChoiceId "${cid}" does not resolve to an actual unresolved choice`);
        }
    }

    // Confirmed defects REQUIRE reachable observed evidence AND a genuinely violated expectation!
    if (frozenFinding.confidence === 'confirmed') {
        if (resolvedChoice !== null) {
            errors.push('a missing policy answer (choiceRef) produces a question, not a confirmed defect');
        } else {
            if (!hasReachableObserved) {
                errors.push('confirmed defect requires at least one reachable observed evidenceRef on subjectOid');
            }
            if (canonicalObserved !== null && canonicalExpected !== null && canonicalObserved.digest === canonicalExpected.digest) {
                errors.push('confirmed defect requires observed outcome to violate expected authority outcome');
            }
        }
    }

    if (errors.length > 0) {
        return {
            ok: false,
            classification: 'invalid',
            errors,
            validatedFinding: null,
            catalogDigest: null,
            canonicalInputs: [],
            canonicalObserved,
            canonicalExpected,
            resolvedChoice,
        };
    }

    const classification = resolvedChoice !== null
        ? 'question'
        : (frozenFinding.confidence === 'confirmed' ? 'confirmed_defect' : 'hypothesis');

    return deepFreezeClone({
        ok: true,
        classification,
        errors: [],
        validatedFinding: frozenFinding,
        catalogDigest: actualCatDigest,
        canonicalInputs,
        canonicalObserved,
        canonicalExpected,
        resolvedChoice,
    });
}

function modalityVerb(modality: FormalFindingEnvelope['modality']): string {
    switch (modality) {
        case 'must': return 'requires';
        case 'must_not': return 'forbids';
        case 'may': return 'permits';
        case 'unknown': return 'does not settle';
    }
}

function formatFactList(facts: readonly RuleFact[], vocab: CardVocabulary): string {
    if (facts.length === 0) return 'none';

    return facts.map((fact) => {
        const unitLabel = vocab.units[fact.unit] !== undefined
            ? escapeCardText(vocab.units[fact.unit]!)
            : escapeUnknownIdentifier(fact.unit);

        return `${escapeCardText(fact.slot)}=${escapeCardText(fact.value)} (${unitLabel})`;
    }).join(', ');
}

/**
 * Renders an immutable-fact canonical `OperatorCard` directly from ONE deep-frozen
 * `FormalFindingValidationResult` snapshot and a digest-verified `CardVocabulary` (never accepting
 * a separate caller finding that could drift in subjectOid, inputs, or zone) (PL-3 R-2).
 */
export function renderOperatorCard(input: {
    validation: FormalFindingValidationResult;
    vocabulary: CardVocabulary;
    catalog: ValueCatalog;
}): OperatorCard {
    const val = input.validation;

    if (!val.ok || val.classification === 'invalid' || val.validatedFinding === null || val.canonicalObserved === null) {
        throw new Error(`cannot render operator card from invalid finding: ${val.errors.join('; ')}`);
    }

    const actualCatDigest = computeCatalogDigest(input.catalog);

    if (val.catalogDigest !== actualCatDigest) {
        throw new Error(`catalog changed after validation (validated=${String(val.catalogDigest)}, current=${actualCatDigest})`);
    }

    const actualVocabDigest = computeVocabularyDigest(input.vocabulary);

    if (input.vocabulary.vocabularyDigest !== actualVocabDigest) {
        throw new Error(`vocabularyDigest mismatch: vocabulary contents do not match pinned digest`);
    }
    if (!isValidIanaTimezone(input.vocabulary.timezone) || input.vocabulary.timezone !== input.catalog.timezone) {
        throw new Error(`vocabulary timezone "${input.vocabulary.timezone}" does not match pinned catalog timezone "${input.catalog.timezone}"`);
    }

    const f = deepFreezeClone(val.validatedFinding);
    const vocab = input.vocabulary;
    const actorLabel = vocab.actors[f.payload.actorRef] !== undefined
        ? escapeCardText(vocab.actors[f.payload.actorRef]!)
        : escapeUnknownIdentifier(f.payload.actorRef);
    const actionSpec = vocab.actions[f.payload.actionRef];
    const actionLabel = actionSpec !== undefined
        ? escapeCardText(actionSpec.label)
        : escapeUnknownIdentifier(f.payload.actionRef);
    const actionPolarity: 'affirmative' | 'negated' = actionSpec?.polarity ?? 'affirmative';
    const screenLabel = actionSpec !== undefined
        ? escapeCardText(actionSpec.screen)
        : escapeUnknownIdentifier(`screen:${f.payload.actionRef}`);
    const consequenceLabel = vocab.consequences[f.payload.consequenceRef] !== undefined
        ? escapeCardText(vocab.consequences[f.payload.consequenceRef]!)
        : escapeUnknownIdentifier(f.payload.consequenceRef);
    const triggerLabel = vocab.triggers[f.triggerRef] !== undefined
        ? escapeCardText(vocab.triggers[f.triggerRef]!)
        : escapeUnknownIdentifier(f.triggerRef);
    const freqLabel = vocab.frequencyBases[f.frequencyBasisRef] !== undefined
        ? escapeCardText(vocab.frequencyBases[f.frequencyBasisRef]!)
        : escapeUnknownIdentifier(f.frequencyBasisRef);

    const allFacts: RuleFact[] = [
        ...val.canonicalInputs,
        ...val.canonicalObserved.facts,
        ...(val.canonicalExpected?.facts ?? []),
    ];
    const quantities = allFacts
        .map((fact) => ({ slot: fact.slot, unit: fact.unit, value: fact.value }))
        .sort((a, b) => a.slot.localeCompare(b.slot) || a.unit.localeCompare(b.unit) || a.value.localeCompare(b.value));
    const units = [...new Set(quantities.map((q) => q.unit))].sort();
    const currencies = [...new Set(
        allFacts
            .map((fact) => input.catalog.slots[fact.slot]?.currency)
            .filter((c): c is string => typeof c === 'string' && c !== ''),
    )].sort();

    const choiceSpec = val.resolvedChoice;
    const optionOrder = choiceSpec !== null
        ? choiceSpec.options.map((o) => o.id)
        : ['Accept', 'Fix'];
    const recommendation = choiceSpec !== null ? choiceSpec.recommendation : 'Fix';

    const uncertaintyNotes: string[] = [];

    if (f.confidence !== 'confirmed') {
        uncertaintyNotes.push(`confidence=${f.confidence} (unconfirmed)`);
    }
    if (f.modality === 'unknown') {
        uncertaintyNotes.push('policy modality is unknown');
    }
    if (f.payload.evidenceRefs.every((e) => e.basis === 'inferred')) {
        uncertaintyNotes.push('evidence is inferred, not directly observed');
    }
    if (f.payload.unresolvedChoiceIds.length > 0) {
        uncertaintyNotes.push(`unresolved choices: ${f.payload.unresolvedChoiceIds.map(escapeCardText).join(', ')}`);
    }

    const recText = recommendation === null ? 'none' : escapeCardText(recommendation);
    const whoDidWhat = `${actorLabel} performed ${actionLabel} on ${screenLabel}.`;
    const underConditions = `Trigger: ${triggerLabel} (${freqLabel}; likelihood: ${f.likelihood}; zone: ${vocab.timezone}); inputs: ${formatFactList(val.canonicalInputs, vocab)}.`;
    const whatHappened = `System returned ${val.canonicalObserved.decision} (${formatFactList(val.canonicalObserved.facts, vocab)}), causing: ${consequenceLabel}.`;
    const whatShouldHappen = val.canonicalExpected !== null
        ? `Authority (${escapeCardText(f.payload.rule)}, modality=${f.modality}) ${modalityVerb(f.modality)} ${val.canonicalExpected.decision} (${formatFactList(val.canonicalExpected.facts, vocab)}).`
        : `No settled authority rule covers ${escapeCardText(f.payload.rule)} (modality=${f.modality}); operator policy decision required (${escapeCardText(choiceSpec!.choiceId)}).`;
    const remainingChoice = choiceSpec !== null
        ? `${escapeCardText(choiceSpec.prompt)} Options (in order): ${choiceSpec.options.map((o) => `${escapeCardText(o.id)} (${escapeCardText(o.label)})`).join(' | ')}. Recommended: ${recText}.`
        : `Choose an action (in order): ${optionOrder.join(' | ')}. Recommended: ${recText}.`;

    const treeCore = {
        findingId: f.findingId,
        classification: val.classification,
        actorId: f.payload.actorRef,
        actorLabel,
        actionId: f.payload.actionRef,
        actionLabel,
        actionPolarity,
        screenLabel,
        modality: f.modality,
        severity: f.severity,
        likelihood: f.likelihood,
        confidence: f.confidence,
        currencies,
        zone: vocab.timezone,
        units,
        quantities,
        optionOrder,
        recommendation,
        whoDidWhat,
        underConditions,
        whatHappened,
        whatShouldHappen,
        remainingChoice,
        uncertaintyNotes,
    };

    const canonicalTree: CardSentenceTree = {
        ...treeCore,
        digest: digestOfJson(treeCore),
    };

    const renderedMarkdown = [
        `### [${f.severity.toUpperCase()} · ${f.likelihood}] ${escapeCardText(f.findingId)} (${val.classification})`,
        `- **Who did what:** ${whoDidWhat}`,
        `- **Under which conditions:** ${underConditions}`,
        `- **What happened:** ${whatHappened}`,
        `- **What should happen:** ${whatShouldHappen}`,
        `- **Choice remaining:** ${remainingChoice}`,
        ...(uncertaintyNotes.length > 0 ? [`- **Uncertainty:** ${uncertaintyNotes.join('; ')}`] : []),
    ].join('\n');

    return deepFreezeClone({
        findingId: f.findingId,
        classification: val.classification,
        canonicalTree,
        renderedMarkdown,
        technicalEvidence: {
            originalEnvelope: f,
            findingId: f.findingId,
            attempt: f.attempt,
            subjectOid: f.subjectOid,
            location: f.location ?? null,
            lens: f.lens,
            rule: f.payload.rule,
            modality: f.modality,
            likelihood: f.likelihood,
            confidence: f.confidence,
            triggerRef: f.triggerRef,
            frequencyBasisRef: f.frequencyBasisRef,
            consequenceRef: f.payload.consequenceRef,
            canonicalInputs: val.canonicalInputs,
            observed: val.canonicalObserved,
            expected: val.canonicalExpected ?? (f.payload.expected as { choiceRef: string }),
            evidenceRefs: [...f.payload.evidenceRefs],
            unresolvedChoiceIds: [...f.payload.unresolvedChoiceIds],
        },
    });
}

const MANDATORY_TEMPLATE_SLOTS = [
    '{{severity}}',
    '{{actor}}',
    '{{action}}',
    '{{screen}}',
    '{{zone}}',
    '{{conditions}}',
    '{{happened}}',
    '{{shouldHappen}}',
    '{{choice}}',
    '{{options}}',
    '{{recommendation}}',
] as const;

const VARIANT_FORBIDDEN_PATTERNS: readonly { label: string; re: RegExp }[] = [
    { label: 'numeric_quantity', re: /\d/ },
    { label: 'currency_or_unit', re: /\b(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|cents|dollars|euros|pounds|hours|minutes|seconds)\b/i },
    { label: 'timezone_or_zone', re: /\b(?:UTC|GMT|PST|PDT|MST|MDT|CST|CDT|EST|EDT|[A-Z][a-z]+\/[A-Za-z_]+)\b/ },
];

// Matches ALL English negative contractions (both ASCII `'` and typographic `’`, e.g. don't, couldn't, hasn't,
// won't, shouldn't, wouldn't, can't, isn't, haven't, hadn't, shan't, etc.) plus explicit negation/prohibition words.
const NEGATION_WORD_RE = /\b(?:[a-z]+n['’]t|not|never|no|none|nothing|neither|nor|cannot|unable|forbid|forbids|forbidden|disallow|disallows|disallowed|prohibit|prohibits|prohibited|refuse|refuses|refused|deny|denies|denied|prevent|prevents|prevented|without|unless)\b/i;

/**
 * Applies an optional vetted template translation (`{ templateId, phraseVariantIds }`), verifying
 * selection shape, pinned catalog digest, mandatory template slots, pure structural phrasing (zero
 * smuggled quantities/currencies/zones/negations), and all 11 semantic dimensions against the
 * canonical tree. Any malformed input, missing fact, or drift falls back to the canonical card (PL-3 R-2).
 */
export function applyOptionalTranslation(input: {
    card: OperatorCard;
    selection: unknown;
    catalog: VettedTranslationCatalog;
}): TranslationResult {
    const canonical = input.card.canonicalTree;
    const driftReasons: string[] = [];

    const fallback = (): TranslationResult => ({
        accepted: false,
        fallbackToCanonical: true,
        driftReasons,
        renderedMarkdown: input.card.renderedMarkdown,
        tree: canonical,
    });

    // 1. Validate selection shape defensively (never throw TypeError on malformed selection!).
    if (input.selection === null || typeof input.selection !== 'object' || Array.isArray(input.selection)) {
        driftReasons.push('translation selection must be a plain object');

        return fallback();
    }

    const sel = input.selection as Record<string, unknown>;
    const allowedKeys = new Set(['templateId', 'phraseVariantIds']);

    for (const key of Object.keys(sel)) {
        if (!allowedKeys.has(key)) {
            driftReasons.push(`unexpected extra translation field "${key}"`);
        }
    }

    if (typeof sel['templateId'] !== 'string' || sel['templateId'].trim() === '') {
        driftReasons.push('missing non-blank templateId');

        return fallback();
    }
    if (sel['phraseVariantIds'] === null || typeof sel['phraseVariantIds'] !== 'object' || Array.isArray(sel['phraseVariantIds'])) {
        driftReasons.push('missing phraseVariantIds map');

        return fallback();
    }

    // 2. Verify vetted catalog digest!
    const actualCatalogDigest = computeTranslationCatalogDigest(input.catalog);

    if (input.catalog.catalogDigest !== actualCatalogDigest) {
        driftReasons.push('translation catalogDigest mismatch');

        return fallback();
    }

    const template = input.catalog.templates[sel['templateId']];

    if (template === undefined) {
        driftReasons.push(`unknown templateId "${sel['templateId']}"`);

        return fallback();
    }

    // 3. Verify template preserves ALL mandatory canonical slots (never drops conditions, recommendation, zone, or options!).
    for (const reqSlot of MANDATORY_TEMPLATE_SLOTS) {
        if (!template.pattern.includes(reqSlot)) {
            driftReasons.push(`template "${template.templateId}" omits mandatory canonical slot ${reqSlot}`);
        }
    }

    // Verify template static text outside `{{...}}` placeholders does not smuggle quantities/currencies/zones OR invert polarity (PL-3 R-2)!
    const staticText = template.pattern.replace(/\{\{[A-Za-z0-9_]+\}\}/g, ' ');

    for (const pat of VARIANT_FORBIDDEN_PATTERNS) {
        if (pat.re.test(staticText)) {
            driftReasons.push(`template "${template.templateId}" static text contains forbidden ${pat.label}`);
        }
    }
    if (canonical.actionPolarity === 'affirmative' && NEGATION_WORD_RE.test(staticText)) {
        driftReasons.push(`template "${template.templateId}" static text introduces negation on an affirmative action`);
    }

    // 4. Resolve and semantically verify every phrase variant!
    const phraseVariantIds = sel['phraseVariantIds'] as Record<string, unknown>;
    const resolvedTexts: Record<string, string> = {};
    const templateSlots = Object.keys(template.allowedVariants);

    for (const slot of Object.keys(phraseVariantIds)) {
        if (!templateSlots.includes(slot)) {
            driftReasons.push(`unknown phrase variant slot "${slot}"`);
        }
    }

    let translatedPolarity: 'affirmative' | 'negated' = canonical.actionPolarity;
    let translatedModality: FormalFindingEnvelope['modality'] = canonical.modality;
    const translatedUnits = [...canonical.units];
    let translatedOptionOrder = [...canonical.optionOrder];
    let translatedRecommendation = canonical.recommendation;

    for (const slot of templateSlots) {
        const chosenId = phraseVariantIds[slot];

        if (typeof chosenId !== 'string' || chosenId.trim() === '') {
            driftReasons.push(`missing required phraseVariantId for slot "${slot}"`);
            continue;
        }
        const variant = template.allowedVariants[slot]!.find((v) => v.id === chosenId);

        if (variant === undefined) {
            driftReasons.push(`unvetted phraseVariantId "${chosenId}" for slot "${slot}"`);
            continue;
        }

        // Check raw text against smuggled quantities, currencies, units, timezones, and polarity inversion!
        for (const pat of VARIANT_FORBIDDEN_PATTERNS) {
            if (pat.re.test(variant.text)) {
                driftReasons.push(`variant "${variant.id}" in slot "${slot}" contains smuggled ${pat.label} ("${variant.text}")`);
            }
        }
        if (canonical.actionPolarity === 'affirmative' && NEGATION_WORD_RE.test(variant.text)) {
            driftReasons.push(`variant "${variant.id}" in slot "${slot}" introduces negation text on an affirmative action`);
        }

        if (variant.polarity !== canonical.actionPolarity) {
            translatedPolarity = variant.polarity;
            driftReasons.push(`polarity drift in slot "${slot}": canonical=${canonical.actionPolarity}, variant=${variant.polarity}`);
        }
        if (variant.modality !== canonical.modality) {
            translatedModality = variant.modality;
            driftReasons.push(`modality drift in slot "${slot}": canonical=${canonical.modality}, variant=${variant.modality}`);
        }
        if (variant.unitOverride !== undefined && !canonical.units.includes(variant.unitOverride)) {
            translatedUnits.push(variant.unitOverride);
            driftReasons.push(`unit change drift in slot "${slot}": "${variant.unitOverride}" not in canonical units [${canonical.units.join(', ')}]`);
        }
        if (variant.optionOrderOverride !== undefined) {
            translatedOptionOrder = [...variant.optionOrderOverride];
            const sameOrder = variant.optionOrderOverride.length === canonical.optionOrder.length
                && variant.optionOrderOverride.every((opt, idx) => opt === canonical.optionOrder[idx]);

            if (!sameOrder) {
                driftReasons.push(`option order drift in slot "${slot}": canonical=[${canonical.optionOrder.join(',')}], variant=[${variant.optionOrderOverride.join(',')}]`);
            }
        }
        if (variant.recommendationOverride !== undefined && variant.recommendationOverride !== canonical.recommendation) {
            translatedRecommendation = variant.recommendationOverride;
            driftReasons.push(`recommendation drift in slot "${slot}": canonical=${String(canonical.recommendation)}, variant=${String(variant.recommendationOverride)}`);
        }

        resolvedTexts[slot] = escapeCardText(variant.text);
    }

    if (driftReasons.length > 0) {
        return fallback();
    }

    // 5. Controller inserts exact canonical values into the vetted template!
    const substitutions: Record<string, string> = {
        ...resolvedTexts,
        actor: canonical.actorLabel,
        action: canonical.actionLabel,
        screen: canonical.screenLabel,
        severity: canonical.severity.toUpperCase(),
        likelihood: canonical.likelihood,
        zone: canonical.zone,
        conditions: canonical.underConditions,
        happened: canonical.whatHappened,
        shouldHappen: canonical.whatShouldHappen,
        choice: canonical.remainingChoice,
        options: translatedOptionOrder.join(' | '),
        recommendation: translatedRecommendation === null ? 'none' : escapeCardText(translatedRecommendation),
    };

    const rendered = template.pattern.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_m, key: string) => substitutions[key] ?? escapeUnknownIdentifier(key));

    // Verify rendered output preserves every canonical currency, zone, and option token!
    for (const cur of canonical.currencies) {
        if (!rendered.includes(cur)) {
            driftReasons.push(`rendered translation dropped canonical currency "${cur}"`);
        }
    }
    if (!rendered.includes(canonical.zone)) {
        driftReasons.push(`rendered translation dropped canonical zone "${canonical.zone}"`);
    }
    for (const opt of canonical.optionOrder) {
        if (!rendered.includes(opt)) {
            driftReasons.push(`rendered translation dropped canonical option "${opt}"`);
        }
    }

    if (driftReasons.length > 0) {
        return fallback();
    }

    const translatedTree: CardSentenceTree = deepFreezeClone({
        ...canonical,
        actionPolarity: translatedPolarity,
        modality: translatedModality,
        units: translatedUnits,
        optionOrder: translatedOptionOrder,
        recommendation: translatedRecommendation,
    });

    return {
        accepted: true,
        fallbackToCanonical: false,
        driftReasons: [],
        renderedMarkdown: rendered,
        tree: translatedTree,
    };
}

/**
 * Evaluates whether optional language translation meets all retention criteria from Blueprint Section 5:
 * requires complete finite measurements: >= 60 paired cards, 0 changed facts, >= 90% comprehension,
 * >= 25% median time reduction, <= 3 pt technical-recall drop.
 */
export function evaluateTranslationTrial(metrics: Partial<TranslationTrialMetrics>): { retain: boolean; failures: readonly string[] } {
    const failures: string[] = [];

    if (typeof metrics.pairedCards !== 'number' || !Number.isInteger(metrics.pairedCards) || metrics.pairedCards < 0) {
        failures.push(`pairedCards must be a non-negative integer (got ${String(metrics.pairedCards)})`);
    } else if (metrics.pairedCards < MIN_TRANSLATION_TRIAL_CARDS) {
        failures.push(`pairedCards (${metrics.pairedCards}) < required ${MIN_TRANSLATION_TRIAL_CARDS}`);
    }

    if (typeof metrics.changedFactCount !== 'number' || !Number.isInteger(metrics.changedFactCount) || metrics.changedFactCount < 0) {
        failures.push(`changedFactCount must be a non-negative integer (got ${String(metrics.changedFactCount)})`);
    } else if (metrics.changedFactCount !== 0) {
        failures.push(`changedFactCount (${metrics.changedFactCount}) must be 0`);
    }

    if (typeof metrics.comprehensionRate !== 'number' || !Number.isFinite(metrics.comprehensionRate) || metrics.comprehensionRate < 0 || metrics.comprehensionRate > 1) {
        failures.push(`comprehensionRate must be a finite number in [0, 1] (got ${String(metrics.comprehensionRate)})`);
    } else if (metrics.comprehensionRate < MIN_TRANSLATION_COMPREHENSION) {
        failures.push(`comprehensionRate (${(metrics.comprehensionRate * 100).toFixed(1)}%) < required 90%`);
    }

    if (typeof metrics.medianDecisionTimeReduction !== 'number' || !Number.isFinite(metrics.medianDecisionTimeReduction) || metrics.medianDecisionTimeReduction < -1 || metrics.medianDecisionTimeReduction > 1) {
        failures.push(`medianDecisionTimeReduction must be a finite number in [-1, 1] (got ${String(metrics.medianDecisionTimeReduction)})`);
    } else if (metrics.medianDecisionTimeReduction < MIN_TRANSLATION_TIME_REDUCTION) {
        failures.push(`medianDecisionTimeReduction (${(metrics.medianDecisionTimeReduction * 100).toFixed(1)}%) < required 25%`);
    }

    if (typeof metrics.technicalRecallDropPoints !== 'number' || !Number.isFinite(metrics.technicalRecallDropPoints) || metrics.technicalRecallDropPoints < 0) {
        failures.push(`technicalRecallDropPoints must be a non-negative finite number (got ${String(metrics.technicalRecallDropPoints)})`);
    } else if (metrics.technicalRecallDropPoints > MAX_TECHNICAL_RECALL_DROP_POINTS) {
        failures.push(`technicalRecallDropPoints (${metrics.technicalRecallDropPoints}) > max allowed ${MAX_TECHNICAL_RECALL_DROP_POINTS}`);
    }

    return { retain: failures.length === 0, failures };
}

function median(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);

    return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Measures translation trial metrics directly from individual paired card records and applies the retention gate. */
export function evaluatePairedTranslationTrial(records: readonly PairedTranslationRecord[]): {
    metrics: TranslationTrialMetrics;
    retain: boolean;
    failures: readonly string[];
} {
    if (records.length === 0) {
        const empty: TranslationTrialMetrics = {
            pairedCards: 0,
            changedFactCount: 0,
            comprehensionRate: 0,
            medianDecisionTimeReduction: 0,
            technicalRecallDropPoints: 0,
        };

        return { metrics: empty, ...evaluateTranslationTrial(empty) };
    }

    // PL-3 R-2: Validate EVERY individual paired measurement BEFORE computing medians/means!
    const recordErrors: string[] = [];

    for (let i = 0; i < records.length; i += 1) {
        const r = records[i]!;

        if (!Number.isInteger(r.changedFacts) || r.changedFacts < 0) {
            recordErrors.push(`record[${i}].changedFacts must be a non-negative integer`);
        }
        if (typeof r.comprehensionCorrect !== 'boolean') {
            recordErrors.push(`record[${i}].comprehensionCorrect must be a boolean`);
        }
        if (!Number.isFinite(r.canonicalDecisionMs) || r.canonicalDecisionMs <= 0) {
            recordErrors.push(`record[${i}].canonicalDecisionMs must be finite and positive`);
        }
        if (!Number.isFinite(r.translatedDecisionMs) || r.translatedDecisionMs <= 0) {
            recordErrors.push(`record[${i}].translatedDecisionMs must be finite and positive`);
        }
        if (!Number.isFinite(r.canonicalTechnicalRecallScore) || r.canonicalTechnicalRecallScore < 0 || r.canonicalTechnicalRecallScore > 100) {
            recordErrors.push(`record[${i}].canonicalTechnicalRecallScore must be finite in [0, 100]`);
        }
        if (!Number.isFinite(r.translatedTechnicalRecallScore) || r.translatedTechnicalRecallScore < 0 || r.translatedTechnicalRecallScore > 100) {
            recordErrors.push(`record[${i}].translatedTechnicalRecallScore must be finite in [0, 100]`);
        }
    }

    if (recordErrors.length > 0) {
        return {
            metrics: {
                pairedCards: records.length,
                changedFactCount: NaN,
                comprehensionRate: 0,
                medianDecisionTimeReduction: 0,
                technicalRecallDropPoints: NaN,
            },
            retain: false,
            failures: recordErrors,
        };
    }

    const changedFactCount = records.reduce((sum, r) => sum + r.changedFacts, 0);
    const comprehensionRate = records.filter((r) => r.comprehensionCorrect).length / records.length;
    const medCanonMs = median(records.map((r) => r.canonicalDecisionMs));
    const medTransMs = median(records.map((r) => r.translatedDecisionMs));
    const medianDecisionTimeReduction = medCanonMs > 0 ? (medCanonMs - medTransMs) / medCanonMs : 0;
    const meanCanonRecall = records.reduce((sum, r) => sum + r.canonicalTechnicalRecallScore, 0) / records.length;
    const meanTransRecall = records.reduce((sum, r) => sum + r.translatedTechnicalRecallScore, 0) / records.length;
    const technicalRecallDropPoints = Math.max(0, meanCanonRecall - meanTransRecall);

    const metrics: TranslationTrialMetrics = {
        pairedCards: records.length,
        changedFactCount,
        comprehensionRate,
        medianDecisionTimeReduction,
        technicalRecallDropPoints,
    };

    return { metrics, ...evaluateTranslationTrial(metrics) };
}
