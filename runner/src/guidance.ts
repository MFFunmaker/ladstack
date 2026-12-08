import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const guidanceDirectory = fileURLToPath(new URL('../../guidance/', import.meta.url));

const topLevelGuidanceDocs = [
    'LARAVEL_DDD_ARCHITECTURE.md',
    'LARAVEL_DDD_TOOLING.md',
] as const;

/** Every top-level standard doc, principle, playbook, lens, sieve, and domain file, as a path inside guidance/. The generated indexes are left out. */
export function guidanceFiles(): string[] {
    for (const file of topLevelGuidanceDocs) {
        if (!existsSync(`${guidanceDirectory}${file}`)) {
            throw new Error(`Missing bundled guidance file: guidance/${file}`);
        }
    }

    return [
        ...topLevelGuidanceDocs,
        ...['principles', 'modes', 'lenses', 'sieves', 'domains'].flatMap((folder) =>
            readdirSync(`${guidanceDirectory}${folder}`)
                .filter((name) => name.endsWith('.md') && name !== 'INDEX.md')
                .sort()
                .map((name) => `${folder}/${name}`),
        ),
    ];
}

/** Each domain's trigger words, from the words line of its frontmatter in guidance/domains. */
export function domainWords(): Record<string, string[]> {
    return Object.fromEntries(
        readdirSync(`${guidanceDirectory}domains`)
            .filter((name) => name.endsWith('.md') && name !== 'INDEX.md')
            .map((name) => {
                const line = /^words:\s*\[(.*)\]\s*$/m.exec(readFileSync(`${guidanceDirectory}domains/${name}`, 'utf8'))?.[1] ?? '';

                return [name.replace(/\.md$/, ''), line.split(',').map((word) => word.trim()).filter((word) => word !== '')];
            }),
    );
}

/**
 * The domains whose words a text mentions, each with the first word found. A word matches whole, in any case.
 * The caller leaves out the domains it already names.
 */
export function mentionedDomains(text: string, words: Record<string, string[]> = domainWords()): { domain: string; word: string }[] {
    return Object.entries(words).flatMap(([domain, list]) => {
        const word = list.find((entry) => new RegExp(`\\b${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}\\b`, 'i').test(text));

        return word === undefined ? [] : [{ domain, word }];
    });
}

/** The number of top-level numbered steps in a playbook. */
export function playbookStepCount(mode: string): number {
    const text = readFileSync(`${guidanceDirectory}modes/${mode}.md`, 'utf8');

    return text.split('\n').filter((line) => /^\d+\. /.test(line)).length;
}
