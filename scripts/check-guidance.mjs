#!/usr/bin/env node
// Structural check for guidance/. Rebuilds PRINCIPLES.md, lenses/INDEX.md,
// sieves/INDEX.md, and domains/INDEX.md from frontmatter and fails when the
// committed copies differ, then checks frontmatter, references, and banned
// phrasing, and that the punch-list schema's mode, lens, sieve, and domain enums
// match the guidance files. The fixture punch lists are validated by npm test.
//
// Usage: node scripts/check-guidance.mjs [--write]

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const guidance = join(root, 'guidance');
const write = process.argv.includes('--write');
const errors = [];

const FIELDS = new Set(['name', 'applies', 'paths', 'pairsWith', 'proof', 'scopes', 'lens', 'words']);
const DOMAIN_SECTIONS = ['Hazards', 'Invariants and their tests', 'Standards', 'Compliance questions'];
const PROOFS = ['test', 'seam', 'mutation', 'argument'];
const SCOPES = ['spec', 'diff', 'app'];
const MAINTAINER_FILES = new Set(['README.md', 'NOTICE.md']);
const REASONING_REQUEST = /show (me |your )?(chain[- ]of[- ]thought|private reasoning)|reveal (your )?(chain[- ]of[- ]thought|private reasoning)|think step by step and (show|explain)/i;

const fail = (file, message) => errors.push(`${relative(root, file)}: ${message}`);
const read = (file) => readFileSync(file, 'utf8');
const code = (items) => items.map((item) => `\`${item}\``).join(', ');

function markdownIn(dir) {
    return readdirSync(join(guidance, dir))
        .filter((name) => name.endsWith('.md') && name !== 'INDEX.md')
        .sort()
        .map((name) => join(guidance, dir, name));
}

function walk(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
    );
}

function parseFrontmatter(file) {
    const text = read(file);
    const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);

    if (!match) {
        fail(file, 'missing frontmatter');
        return { meta: {}, body: text };
    }

    const meta = {};

    for (const line of match[1].split('\n')) {
        const field = line.match(/^(\w+):\s*(.*)$/);

        if (!field || !FIELDS.has(field[1])) {
            fail(file, `unexpected frontmatter line "${line}"`);
            continue;
        }

        const [, key, value] = field;
        meta[key] = value.startsWith('[')
            ? value.replace(/^\[|\]$/g, '').split(',').map((item) => item.trim()).filter(Boolean)
            : value;
    }

    return { meta, body: match[2] };
}

function loadEntries(dir) {
    return markdownIn(dir).map((file) => {
        const id = basename(file, '.md');
        const { meta, body } = parseFrontmatter(file);
        const heading = body.match(/^# (.+)$/m);

        if (meta.name !== id) fail(file, `name must be "${id}"`);
        if (!meta.applies) fail(file, 'applies is required');
        if (!heading) fail(file, 'missing a "# " title');

        for (const key of ['paths', 'pairsWith', 'scopes', 'words']) {
            if (key in meta && !Array.isArray(meta[key])) fail(file, `${key} must be a [list]`);
        }

        return { file, id, meta, body, title: heading ? heading[1] : id };
    });
}

const principles = loadEntries('principles');
const modes = loadEntries('modes');
const lenses = loadEntries('lenses');
const sieves = loadEntries('sieves');
const domains = loadEntries('domains');
const modeIds = new Set(modes.map((mode) => mode.id));
const lensIds = new Set(lenses.map((lens) => lens.id));
const ids = new Set([...modeIds, ...lensIds, ...sieves.map((sieve) => sieve.id), ...domains.map((domain) => domain.id)]);

for (const domain of domains) {
    if (modeIds.has(domain.id) || lensIds.has(domain.id) || sieves.some((sieve) => sieve.id === domain.id)) fail(domain.file, 'shares its name with a playbook, a lens, or a sieve');
    if (!Array.isArray(domain.meta.words) || domain.meta.words.length === 0) fail(domain.file, 'words must list the words in a task that call for this domain');

    for (const section of DOMAIN_SECTIONS) {
        if (!domain.body.split('\n').includes(`## ${section}`)) fail(domain.file, `missing its "## ${section}" section`);
    }
}

for (const sieve of sieves) {
    const scopes = sieve.meta.scopes;

    if (modeIds.has(sieve.id) || lensIds.has(sieve.id)) fail(sieve.file, 'shares its name with a playbook or a lens');
    if (!PROOFS.includes(sieve.meta.proof)) fail(sieve.file, `proof must be one of ${code(PROOFS)}`);
    if (!lensIds.has(sieve.meta.lens)) fail(sieve.file, `lens names unknown lens ${sieve.meta.lens}`);

    if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((scope) => !SCOPES.includes(scope))) {
        fail(sieve.file, `scopes must list one or more of ${code(SCOPES)}`);
    }

    for (const label of ['Discover', 'Prove', 'Repair']) {
        if (!sieve.body.split('\n').some((line) => line.startsWith(`- **${label}:** `) && line.length > label.length + 10)) {
            fail(sieve.file, `missing its "- **${label}:**" line`);
        }
    }
}

for (const entry of [...principles, ...lenses]) {
    for (const mode of entry.meta.pairsWith ?? []) {
        if (!modeIds.has(mode)) fail(entry.file, `pairsWith names unknown playbook ${mode}`);
    }
}

const generated = {
    'PRINCIPLES.md': [
        '# Principles',
        '',
        "Read a principle's file when its trigger applies, at the start or when the work reaches it.",
        '',
        ...principles.map((principle) => `- [${principle.title}](principles/${principle.id}.md): ${principle.meta.applies}`),
        '',
        'Generated from each file\'s frontmatter by `scripts/check-guidance.mjs --write`. Edit the principle files, not this list.',
        '',
    ].join('\n'),
    'lenses/INDEX.md': [
        '# Lenses',
        '',
        'Read each lens the task names, plus any whose trigger matches the files or concerns the task touches.',
        '',
        '| Lens | Applies when | Paths | Pairs with |',
        '| --- | --- | --- | --- |',
        ...lenses.map((lens) =>
            `| [\`${lens.id}\`](${lens.id}.md) | ${lens.meta.applies} | ${code(lens.meta.paths ?? [])} | ${code(lens.meta.pairsWith ?? [])} |`,
        ),
        '',
        'Generated from each lens\'s frontmatter by `scripts/check-guidance.mjs --write`. Edit the lens files, not this table.',
        '',
    ].join('\n'),
    'sieves/INDEX.md': [
        '# Sieves',
        '',
        'A sieve is one question about one class of defect. Read each sieve the task names. Read "my app" as the task\'s scope: the spec, the branch\'s changes, or the audited surface.',
        '',
        '- **Discover** lists every instance in scope, the sound ones included.',
        '- **Prove** shows that an instance is a defect, in the way the sieve\'s proof type requires:',
        '  - `test`: a failing test that reaches the defect through an entry point, not through a state that only a factory can build.',
        '  - `seam`: a failing test that needs fault injection or control over the order of execution. Where the task can\'t add the seam, give the traced sequence of events.',
        '  - `mutation`: a planted defect that the checks don\'t detect. Remove it afterward.',
        '  - `argument`: cited code and reasoning, for a person to decide.',
        '- **Repair** says where the fix belongs. The proof becomes the fix\'s regression test.',
        '',
        'Report a sieve\'s findings under its lens. Planning gives an audit task one sieve, and a closing review up to three whose triggers match what the punch list builds.',
        '',
        '| Sieve | Applies when | Proof | Scopes | Lens |',
        '| --- | --- | --- | --- | --- |',
        ...sieves.map((sieve) =>
            `| [\`${sieve.id}\`](${sieve.id}.md) | ${sieve.meta.applies} | \`${sieve.meta.proof}\` | ${code(sieve.meta.scopes ?? [])} | \`${sieve.meta.lens}\` |`,
        ),
        '',
        'Generated from each sieve\'s frontmatter by `scripts/check-guidance.mjs --write`. Edit the sieve files, not this table.',
        '',
    ].join('\n'),
    'domains/INDEX.md': [
        '# Domains',
        '',
        'A domain is a subject where an error costs money or breaks a rule. Read each domain the task names, plus any whose words match what the task touches. Each file lists its hazards, the invariants the code must keep and the tests that prove them, the standards to follow, and the compliance questions to raise.',
        '',
        'Never state that code complies with a law or a standard. In the result\'s `domainChecks`, list each standard you applied, with its source, and each compliance question that applies, with what you found, for a person to answer.',
        '',
        '| Domain | Applies when | Words |',
        '| --- | --- | --- |',
        ...domains.map((domain) => `| [\`${domain.id}\`](${domain.id}.md) | ${domain.meta.applies} | ${(domain.meta.words ?? []).join(', ')} |`),
        '',
        'Generated from each domain\'s frontmatter by `scripts/check-guidance.mjs --write`. Edit the domain files, not this table.',
        '',
    ].join('\n'),
};

let wrote = false;

for (const [path, content] of Object.entries(generated)) {
    const file = join(guidance, path);

    if (existsSync(file) && read(file) === content) continue;

    if (write) {
        writeFileSync(file, content);
        wrote = true;
    } else {
        fail(file, 'is out of date; run node scripts/check-guidance.mjs --write');
    }
}

const models = readdirSync(join(guidance, 'models')).filter((name) => name.endsWith('.md')).sort();
const readmeFile = join(guidance, 'README.md');
const entrypointFile = join(guidance, 'ENTRYPOINT.md');

for (const name of models) {
    const file = join(guidance, 'models', name);

    if (!read(readmeFile).includes(`models/${name}`)) fail(readmeFile, `doesn't list models/${name}`);
}

for (const mode of modes) {
    if (!read(entrypointFile).includes(`\`${mode.id}\``)) fail(entrypointFile, `doesn't list playbook ${mode.id}`);
}

const schemaFile = join(root, 'schema', 'punchlist.schema.json');
const schemaDefinitions = JSON.parse(read(schemaFile)).$defs;

for (const [definition, entries] of [['mode', modes], ['lens', lenses], ['sieve', sieves], ['domain', domains]]) {
    const inGuidance = entries.map((entry) => entry.id).sort();
    const inSchema = [...schemaDefinitions[definition].enum].sort();

    if (inGuidance.join() !== inSchema.join()) {
        fail(schemaFile, `$defs.${definition} lists ${code(inSchema)}, but guidance has ${code(inGuidance)}`);
    }
}

const resultSchemaFile = join(root, 'schema', 'result.schema.json');
const findingLenses = [...JSON.parse(read(resultSchemaFile)).properties.findings.items.properties.lens.enum].sort();

if (findingLenses.join() !== lenses.map((entry) => entry.id).sort().join()) {
    fail(resultSchemaFile, `findings.lens lists ${code(findingLenses)}, which doesn't match the guidance's lenses`);
}

const checkDomains = [...JSON.parse(read(resultSchemaFile)).properties.domainChecks.items.properties.domain.enum].sort();

if (checkDomains.join() !== domains.map((entry) => entry.id).sort().join()) {
    fail(resultSchemaFile, `domainChecks.domain lists ${code(checkDomains)}, which doesn't match the guidance's domains`);
}

for (const file of walk(guidance).filter((path) => path.endsWith('.md'))) {
    const text = read(file);

    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^(https?:|mailto:|#)/.test(target)) continue;
        if (!existsSync(resolve(dirname(file), target.split('#')[0]))) fail(file, `links to missing ${target}`);
    }

    for (const [, token] of text.matchAll(/`([^`\s]+)`/g)) {
        if (/^(principles|modes|lenses|sieves|domains|models)\/[\w.-]+\.md$/.test(token) && !existsSync(join(guidance, token))) {
            fail(file, `names missing ${token}`);
        }

        if (/^[A-Z][A-Z0-9_]{2,}$/.test(token) && !ids.has(token)) fail(file, `names unknown playbook, lens, or sieve ${token}`);
    }

    if (!MAINTAINER_FILES.has(relative(guidance, file)) && text.includes('library/')) {
        fail(file, 'depends on library/, which agents never read');
    }

    if (REASONING_REQUEST.test(text)) fail(file, 'asks the model to show its reasoning');

    text.split('\n').forEach((line, index) => {
        if (/[ \t]+$/.test(line)) fail(file, `line ${index + 1} has trailing whitespace`);
    });
}

if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exit(1);
}

console.log(
    `guidance ok: ${principles.length} principles, ${modes.length} playbooks, ${lenses.length} lenses, ${sieves.length} sieves, ${domains.length} domains, ` +
        `${models.length} model notes${wrote ? '; rewrote the generated hubs' : ''}`,
);
