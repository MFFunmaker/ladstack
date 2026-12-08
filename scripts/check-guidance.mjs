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

// Installed dependencies of the reference code are not guidance.
const SKIPPED_DIRECTORIES = new Set(['vendor', 'node_modules']);

function walk(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (!entry.isDirectory()) return [join(dir, entry.name)];

        return SKIPPED_DIRECTORIES.has(entry.name) ? [] : walk(join(dir, entry.name));
    });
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
        'These files are not legal advice, and a provision in them can be out of date. The [README](../../README.md#the-domain-guidance-is-not-legal-advice) of LAD Stack states what that means for a reader.',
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

// The architecture standard defines each rule once as **PREFIX-NN**, followed by one enforcement
// tag in parentheses. Every citation of a rule, in any guidance file, must name a rule that the
// standard defines.
const architectureFile = join(guidance, 'LARAVEL_DDD_ARCHITECTURE.md');
const ENFORCEMENT_TAGS = new Set(['arch', 'phpstan', 'test', 'review']);
const ruleMatches = [...read(architectureFile).matchAll(/\*\*([A-Z]{2,5}-\d{2})\*\*(?: \(([^)]*)\))?/g)];
const ruleDefinitions = ruleMatches.map(([, id]) => id);
const ruleIds = new Set(ruleDefinitions);

for (const id of ruleIds) {
    if (ruleDefinitions.filter((defined) => defined === id).length > 1) fail(architectureFile, `defines rule ${id} more than once`);
}

for (const [, id, tag] of ruleMatches) {
    if (tag === undefined) fail(architectureFile, `defines rule ${id} with no enforcement tag`);
    else if (!ENFORCEMENT_TAGS.has(tag)) fail(architectureFile, `gives rule ${id} the unknown enforcement tag (${tag})`);
}

if (ruleIds.size === 0) fail(architectureFile, 'defines no rule IDs');

// Any token shaped like PREFIX-NN (2-5 uppercase letters, dash, 2 digits) must name a defined rule
// ID, unless its prefix names an external standard (PSR-12, UTF-16). Checking the shape directly
// (rather than only known prefixes) catches misspelled prefixes like PBU-01. The check reads the
// guidance markdown and the reference code, where comments and test messages cite rules.
const EXTERNAL_STANDARD_PREFIXES = new Set(['PSR', 'RFC', 'ISO', 'UTF', 'UTC']);
// Skip time offsets such as UTC-07:00 (`:\d\d`) while catching misspelled rule prefixes like PBU-01.
const ruleShapedToken = /(?<![A-Za-z0-9_-])([A-Z]{2,5}-\d{2})(?![A-Za-z0-9_:-])/g;
const isExternalStandard = (id) => EXTERNAL_STANDARD_PREFIXES.has(id.split('-')[0]);

for (const id of ruleIds) {
    if (isExternalStandard(id)) fail(architectureFile, `defines rule ${id} with the prefix of an external standard`);
}

// A rule ID has exactly two digits. A token with the prefix of a defined rule and another number
// of digits (ENT-6, ENT-100, DUR-008) does not have the shape above, so it gets its own check.
const rulePrefixes = new Set([...ruleIds].map((id) => id.split('-')[0]));
const prefixedNumberToken = /(?<![A-Za-z0-9_-])([A-Z]{2,5})-(\d+)(?![A-Za-z0-9_-])/g;

function checkRuleCitations(file, text) {
    for (const [, id] of text.matchAll(ruleShapedToken)) {
        if (!ruleIds.has(id) && !isExternalStandard(id)) fail(file, `cites unknown rule ${id}`);
    }

    for (const [token, prefix, digits] of text.matchAll(prefixedNumberToken)) {
        if (rulePrefixes.has(prefix) && digits.length !== 2) fail(file, `cites ${token}, but a rule ID has two digits`);
    }
}

for (const file of walk(guidance).filter((path) => /\.(php|neon)$/.test(path))) {
    checkRuleCitations(file, read(file));
}

for (const file of walk(guidance).filter((path) => path.endsWith('.md'))) {
    const text = read(file);

    checkRuleCitations(file, text);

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

    if (REASONING_REQUEST.test(text)) fail(file, 'asks the model to show its reasoning');

    text.split('\n').forEach((line, index) => {
        if (/[ \t]+$/.test(line)) fail(file, `line ${index + 1} has trailing whitespace`);
    });
}

// Verify template punch lists reference known profiles in runner/profiles.json.
const profilesFile = join(root, 'runner', 'profiles.json');
if (existsSync(profilesFile)) {
    const knownProfiles = new Set(Object.keys(JSON.parse(read(profilesFile))));
    const templatesDir = join(root, 'templates');
    if (existsSync(templatesDir)) {
        for (const name of readdirSync(templatesDir).filter((entry) => entry.endsWith('.json')).sort()) {
            const file = join(templatesDir, name);
            const doc = JSON.parse(read(file));
            if (doc.defaults?.profile && !knownProfiles.has(doc.defaults.profile)) {
                fail(file, `defaults.profile names unknown profile "${doc.defaults.profile}"`);
            }
            for (const task of doc.tasks ?? []) {
                if (task.profile && !knownProfiles.has(task.profile)) {
                    fail(file, `task "${task.id}" names unknown profile "${task.profile}"`);
                }
            }
        }
    }
}

// Verify verify.php's MIN_VIOLATION_FILES floor matches the committed violations/ control count,
// and confirm every (arch) rule ID appears in ArchitectureTest.php and every (phpstan) rule ID appears in phpstan.neon.
const refDir = join(guidance, 'reference', 'laravel-ddd');
const verifyFile = join(refDir, 'verify.php');
const violationsDir = join(refDir, 'violations');
const archTestFile = join(refDir, 'tests', 'Unit', 'ArchitectureTest.php');
const phpstanFile = join(refDir, 'phpstan.neon');
if (!existsSync(verifyFile)) {
    fail(refDir, 'missing verify.php');
} else if (!existsSync(violationsDir)) {
    fail(refDir, 'missing violations/ control directory');
} else {
    const floorMatch = read(verifyFile).match(/const MIN_VIOLATION_FILES = (\d+);/);
    const actualViolations = readdirSync(violationsDir).filter((entry) => entry.endsWith('.php')).length;
    if (!floorMatch) {
        fail(verifyFile, 'missing MIN_VIOLATION_FILES constant');
    } else if (Number(floorMatch[1]) !== actualViolations) {
        fail(verifyFile, `MIN_VIOLATION_FILES is ${floorMatch[1]}, but violations/ contains ${actualViolations} files`);
    }
}

if (existsSync(archTestFile) && existsSync(phpstanFile)) {
    const archTestText = read(archTestFile);
    const phpstanText = read(phpstanFile);
    const archTestTitles = [...archTestText.matchAll(/^\s*(?:test|arch)\(\s*(?:'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)")/gm)]
        .map((m) => m[1] ?? m[2] ?? '')
        .join('\n');
    const ruleTags = new Map();
    for (const [, id, tag] of read(architectureFile).matchAll(/\*\*([A-Z]{2,5}-\d{2})\*\*\s+\((\w+)\)/g)) {
        ruleTags.set(id, tag);
    }
    for (const [id, tag] of ruleTags) {
        if (tag === 'arch' && !archTestTitles.includes(id)) {
            fail(archTestFile, `missing (arch) rule ID ${id} in any test() or arch() title`);
        }
        if (tag === 'phpstan' && !phpstanText.includes(id)) {
            fail(phpstanFile, `missing (phpstan) rule ID ${id} in phpstan.neon`);
        }
    }
}

if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exit(1);
}

console.log(
    `guidance ok: ${principles.length} principles, ${modes.length} playbooks, ${lenses.length} lenses, ${sieves.length} sieves, ${domains.length} domains, ` +
        `${models.length} model notes${wrote ? '; rewrote the generated hubs' : ''}`,
);
