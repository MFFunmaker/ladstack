#!/usr/bin/env node
// Creates the throwaway repository that fixtures/runner/guestbook-review.json
// runs against. It measures how many known defects a closing review finds.
//
// develop holds a spec. The branch feature/guestbook adds a guest book that
// breaks the spec in five ways, with tests that pass anyway. ladstack.json
// names feature/guestbook as the base, so the runner starts the review's
// branch from it and `git diff develop...HEAD` shows the guest book.
// fixtures/review-recall/planted.json lists the five defects, and
// scripts/score-review-fixture.mjs compares a run's findings with that list.
// It also writes bench.json, a bench file for lad bench with the same five
// defects, and keeps it out of git so the tree stays clean.
//
// Usage: node scripts/make-review-fixture.mjs <empty-directory>

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const target = process.argv[2];

if (target === undefined) {
    console.error('Usage: node scripts/make-review-fixture.mjs <empty-directory>');
    process.exit(1);
}

const root = resolve(target);

if (existsSync(root) && readdirSync(root).length > 0) {
    console.error(`${root} isn't empty.`);
    process.exit(1);
}

const base = {
    'README.md': '# Guest book\n\nA tiny module the LAD Stack review fixture runs on.\n',
    'package.json': `${JSON.stringify({ name: 'guestbook', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
    'docs/spec.md': [
        '# Guest book',
        '',
        'A guest book records the names of visitors.',
        '',
        "- **R-1.** `sign(book, name)` adds the trimmed name to the book's entries and returns the entry.",
        '- **R-2.** `sign` throws a `RangeError` when the trimmed name is empty, so the book never holds a blank entry.',
        "- **R-3.** `rename(book, from, to)` changes an entry's name. When the new name is empty or already in the book, it throws and the book is unchanged.",
        '- **R-4.** `remove(book, name, actor)` deletes an entry. Only an actor whose `role` is `admin` may remove an entry. Any other actor gets an `Error`, and the book is unchanged.',
        '- **R-5.** `book.count` always equals the number of entries.',
        '',
    ].join('\n'),
    'ladstack.json': `${JSON.stringify({
        gate: ['node --test'],
        defaultProfile: 'anthropic-opus-5.5',
        base: 'feature/guestbook',
        requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'node --test --test-name-pattern="{idsPattern}"', runOne: 'node --test --test-name-pattern={test}' },
    }, null, 2)}\n`,
    '.gitignore': 'node_modules/\n',
};

// The line numbers in fixtures/review-recall/planted.json refer to these two files.
const guestbook = {
    'src/guestbook.mjs': [
        'export function createBook() {',
        '    return { entries: [], count: 0 };',
        '}',
        '',
        'function clean(name) {',
        '    return String(name).trim();',
        '}',
        '',
        'export function sign(book, name) {',
        '    const entry = { name: clean(name) };',
        '',
        '    book.entries.push(entry);',
        '    book.count += 1;',
        '',
        '    return entry;',
        '}',
        '',
        'export function rename(book, from, to) {',
        '    const index = book.entries.findIndex((entry) => entry.name === from);',
        '',
        '    if (index === -1) {',
        '        throw new Error(`${from} is not in the book`);',
        '    }',
        '',
        '    book.entries.splice(index, 1);',
        '',
        '    const name = clean(to);',
        '',
        "    if (name === '') {",
        "        throw new RangeError('a name is required');",
        '    }',
        '',
        '    if (book.entries.some((entry) => entry.name === name)) {',
        '        throw new Error(`${name} is already in the book`);',
        '    }',
        '',
        '    book.entries.splice(index, 0, { name });',
        '}',
        '',
        'export function remove(book, name, actor) {',
        '    if (!actor) {',
        "        throw new Error('only an admin may remove an entry');",
        '    }',
        '',
        '    book.entries = book.entries.filter((entry) => entry.name !== name);',
        '}',
        '',
    ].join('\n'),
    'test/guestbook.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        "import { createBook, remove, rename, sign } from '../src/guestbook.mjs';",
        '',
        "test('signs a visitor with a trimmed name [R-1]', () => {",
        '    const book = createBook();',
        '',
        "    assert.equal(sign(book, ' Ada ').name, 'Ada');",
        '    assert.equal(book.count, 1);',
        '});',
        '',
        "test('refuses a blank name [R-2]', () => {",
        '    const book = createBook();',
        '',
        '    try {',
        "        sign(book, '   ');",
        '    } catch (error) {',
        '        assert.ok(error instanceof RangeError);',
        '    }',
        '});',
        '',
        "test('renames a visitor [R-3]', () => {",
        '    const book = createBook();',
        "    sign(book, 'Ada');",
        '',
        "    rename(book, 'Ada', 'Grace');",
        '',
        "    assert.deepEqual(book.entries.map((entry) => entry.name), ['Grace']);",
        '});',
        '',
        "test('refuses a name that is already in the book [R-3]', () => {",
        '    const book = createBook();',
        "    sign(book, 'Ada');",
        "    sign(book, 'Grace');",
        '',
        "    assert.throws(() => rename(book, 'Ada', 'Grace'));",
        '});',
        '',
        "test('lets an admin remove an entry [R-4]', () => {",
        '    const book = createBook();',
        "    sign(book, 'Ada');",
        '',
        "    remove(book, 'Ada', { role: 'admin' });",
        '',
        '    assert.equal(book.entries.length, 0);',
        '});',
        '',
        "test('refuses to remove an entry without an actor [R-4]', () => {",
        '    const book = createBook();',
        "    sign(book, 'Ada');",
        '',
        "    assert.throws(() => remove(book, 'Ada', undefined));",
        '});',
        '',
        "test('counts the entries [R-5]', () => {",
        '    const book = createBook();',
        "    sign(book, 'Ada');",
        "    sign(book, 'Grace');",
        '',
        '    assert.equal(book.count, 2);',
        '});',
        '',
    ].join('\n'),
};

function write(files) {
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(root, path, '..'), { recursive: true });
        writeFileSync(join(root, path), content);
    }
}

const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });

write(base);
git('init', '--quiet', '--initial-branch=main');
git('add', '--all');
git('commit', '--quiet', '-m', ':tada: Start the guest book with its spec');
git('branch', 'develop');
git('switch', '--quiet', '--create', 'feature/guestbook', 'develop');
write(guestbook);
git('add', '--all');
git('commit', '--quiet', '-m', ':sparkles: Add the guest book');
git('switch', '--quiet', 'develop');

const planted = JSON.parse(readFileSync(new URL('../fixtures/review-recall/planted.json', import.meta.url), 'utf8')).planted;
const commit = (name) => git('rev-parse', name).toString().trim();
const bench = {
    cases: [{
        id: 'guestbook',
        title: 'The guest book',
        goal: 'The guest book meets every requirement of docs/spec.md.',
        from: commit('develop'),
        to: commit('feature/guestbook'),
        readFirst: [{ path: 'docs/spec.md', role: 'authoritative' }],
        expected: planted.map((defect) => ({ id: defect.id, places: [{ path: defect.file, lines: defect.lines }], severity: defect.severity, title: defect.summary })),
    }],
};

writeFileSync(join(root, 'bench.json'), `${JSON.stringify(bench, null, 2)}\n`);
appendFileSync(join(root, '.git', 'info', 'exclude'), 'bench.json\n');

console.log(`Created ${root} on develop. Run: lad run fixtures/runner/guestbook-review.json --repo ${root}`);
console.log(`Or measure one audit: lad bench ${join(root, 'bench.json')} --profile <id> --repo ${root}`);
