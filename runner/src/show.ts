import { branchName, effectiveAfter, provesFirst } from './punch-list.ts';
import type { Decision, Point, PunchList, Source, Task } from './punch-list.ts';

/**
 * Renders a valid punch list as Markdown in the shape of the hand-written punch lists
 * it replaces, so a person can read it top to bottom.
 */
export function renderPunchList(punchList: PunchList): string {
    const lines: string[] = [];
    const heading = (text: string): void => {
        lines.push('', `## ${text}`, '');
    };
    const bullets = (items: string[] | undefined): void => {
        for (const item of items ?? []) {
            lines.push(`- ${item}`);
        }
    };

    lines.push(`# ${punchList.title}`, '');
    lines.push(`Branch \`${branchName(punchList)}\` · after: ${effectiveAfter(punchList)}`, '');
    lines.push(`**Goal:** ${punchList.goal}`);

    if (punchList.why !== undefined) {
        lines.push('', `**Why:** ${punchList.why}`);
    }

    heading('Authority (the first wins a conflict)');
    punchList.authority.forEach((source, index) => {
        const version = source.version === undefined ? '' : ` (${source.version})`;
        const note = source.note === undefined ? '' : ` ${source.note}`;
        lines.push(`${index + 1}. \`${source.path}\`${version}: ${source.governs}.${note}`);
    });

    if ((punchList.dependsOn ?? []).length > 0) {
        heading('Depends on');
        bullets(punchList.dependsOn?.map((dependency) => `\`${dependency.punchList}\`${dependency.condition === undefined ? '' : `: ${dependency.condition}`}`));
    }

    section('Current state', punchList.currentState);

    if ((punchList.readFirst ?? []).length > 0) {
        heading('Read first');
        bullets(punchList.readFirst?.map(describeSource));
    }

    if ((punchList.deliverables ?? []).length > 0) {
        heading('Deliverables');
        punchList.deliverables?.forEach((deliverable, index) => lines.push(`${index + 1}. ${deliverable}`));
    }

    section('Expected artifacts', punchList.artifacts);
    section('Guardrails', punchList.guardrails);

    if ((punchList.dependencies ?? []).length > 0) {
        heading('Planned packages');
        bullets(punchList.dependencies?.map((dependency) => `${dependency.manager} \`${dependency.name}\` ${dependency.constraint}: ${dependency.why}`));
    }

    if ((punchList.decisions ?? []).length > 0) {
        heading('Decisions');
        for (const decision of punchList.decisions ?? []) {
            renderDecision(decision, lines);
        }
    }

    if ((punchList.openQuestions ?? []).length > 0) {
        heading('Open questions');
        for (const question of punchList.openQuestions ?? []) {
            const parts = [`**${question.id}:** ${question.question}`];

            if (question.default !== undefined) {
                parts.push(`Frozen default: ${question.default}`);
            }

            if (question.recommendation !== undefined) {
                parts.push(`Recommendation: ${question.recommendation}`);
            }

            parts.push((question.blocks ?? []).length > 0 ? `Blocks: ${question.blocks?.join(', ')}.` : 'Blocks nothing.');
            lines.push(`- ${parts.join(' ')}`);
        }
    }

    if ((punchList.requirements ?? []).length > 0) {
        const withSeverity = (punchList.requirements ?? []).some((requirement) => requirement.severity !== undefined);

        heading('Requirements');
        lines.push(
            withSeverity ? '| ID | Severity | Status | Covered by | Summary |' : '| ID | Status | Covered by | Summary |',
            withSeverity ? '| --- | --- | --- | --- | --- |' : '| --- | --- | --- | --- |',
        );
        for (const requirement of punchList.requirements ?? []) {
            const coveredBy = punchList.tasks.filter((task) => task.covers?.includes(requirement.id)).map((task) => task.id).join(', ');
            const summary = [requirement.summary, requirement.reason].filter((part) => part !== undefined).join(' ');
            const severity = withSeverity ? ` ${requirement.severity ?? ''} |` : '';
            lines.push(`| ${requirement.id} |${severity} ${requirement.status} | ${coveredBy} | ${summary} |`);
        }
    }

    if ((punchList.defaults?.checks ?? []).length > 0 || punchList.defaults?.profile !== undefined) {
        heading('Defaults');

        if (punchList.defaults?.profile !== undefined) {
            lines.push(`- Profile: ${punchList.defaults.profile}`);
        }

        bullets(punchList.defaults?.checks?.map((check) => `Check: \`${check}\``));
    }

    punchList.tasks.forEach((task, index) => renderTask(task, index, lines));

    section('Blindspots', punchList.blindspots);
    section('Verification', punchList.verification);
    heading('Done when');
    bullets(punchList.done ?? ["Every task's outcomes hold."]);
    section('Not required', punchList.notRequired);

    return `${lines.join('\n')}\n`;

    function section(title: string, items: string[] | undefined): void {
        if ((items ?? []).length > 0) {
            heading(title);
            bullets(items);
        }
    }
}

function renderTask(task: Task, index: number, lines: string[]): void {
    const facts = [`mode ${task.mode}`, `allowed: ${task.allowed}`];

    if ((task.lenses ?? []).length > 0) {
        facts.push(`lenses: ${task.lenses?.join(', ')}`);
    }

    if ((task.sieves ?? []).length > 0) {
        facts.push(`sieves: ${task.sieves?.join(', ')}`);
    }

    if (provesFirst(task)) {
        facts.push('tests must fail first');
    }

    if ((task.unfreeze ?? []).length > 0) {
        facts.push(`may change frozen: ${task.unfreeze?.join(', ')}`);
    }

    if (task.profile !== undefined) {
        facts.push(`profile: ${task.profile}`);
    }

    if ((task.dependsOn ?? []).length > 0) {
        facts.push(`after: ${task.dependsOn?.join(', ')}`);
    }

    lines.push('', `## Task ${index + 1}: ${task.title} (\`${task.id}\`)`, '', facts.join(' · '));

    if (task.goal !== undefined) {
        lines.push('', `**Goal:** ${task.goal}`);
    }

    if (task.context !== undefined) {
        lines.push('', task.context);
    }

    const list = (title: string, items: string[] | undefined): void => {
        if ((items ?? []).length > 0) {
            lines.push('', `**${title}:**`);
            for (const item of items ?? []) {
                lines.push(`- ${item}`);
            }
        }
    };

    list('Read first', task.readFirst?.map(describeSource));
    list('Assumptions', task.assumptions?.map((assumption) => `${assumption.premise}${assumption.verifyFirst ? ' (verify before editing)' : ''}`));
    list('Ask before', task.askBefore);
    list('In scope', task.inScope);
    list('Out of scope', task.outOfScope);

    if (task.blastRadius !== undefined) {
        lines.push('', `**Blast radius:** ${task.blastRadius}`);
    }

    lines.push('', '**Steps:**');
    pointLines(task.steps, lines);
    list('Outcomes', task.outcomes);
    list('Checks', task.checks?.map((check) => `\`${check}\``));
    list('Stop if', task.stopIf);

    if ((task.covers ?? []).length > 0) {
        lines.push('', `**Covers:** ${task.covers?.join(', ')}`);
    }
}

function renderDecision(decision: Decision, lines: string[]): void {
    const title = decision.title === undefined ? '' : ` ${decision.title}`;
    const facts = [decision.basis === 'default' ? 'default adopted' : 'decided', decision.date].filter((fact) => fact !== undefined).join(' ');
    const source = decision.source === undefined ? '' : ` (\`${decision.source}\`)`;

    lines.push(`- **${decision.id}${title}** (${facts}): ${decision.decision}${source}`);

    for (const point of decision.details ?? []) {
        if (typeof point === 'string') {
            lines.push(`  - ${point}`);
        } else {
            lines.push(`  - ${point.text}`, ...point.items.map((item) => `    - ${item}`));
        }
    }

    if (decision.rationale !== undefined) {
        lines.push(`  - Rationale: ${decision.rationale}`);
    }
}

function pointLines(points: Point[], lines: string[]): void {
    for (const point of points) {
        if (typeof point === 'string') {
            lines.push(`- ${point}`);
        } else {
            lines.push(`- ${point.text}`, ...point.items.map((item) => `  - ${item}`));
        }
    }
}

function describeSource(source: Source): string {
    const sections = (source.sections ?? []).length > 0 ? ` ${source.sections?.join(', ')}` : '';
    const note = source.note === undefined ? '' : `: ${source.note}`;

    return `\`${source.path}\`${sections} (${source.role})${note}`;
}
