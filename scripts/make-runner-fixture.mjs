#!/usr/bin/env node
// Creates the throwaway repository that fixtures/runner/farewell.json runs
// against: a tiny Node module with main and develop, a spec with requirement
// IDs, and a ladstack.json whose gate is node --test.
//
// Usage: node scripts/make-runner-fixture.mjs <empty-directory>

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const target = process.argv[2];

if (target === undefined) {
    console.error('Usage: node scripts/make-runner-fixture.mjs <empty-directory>');
    process.exit(1);
}

const root = resolve(target);

if (existsSync(root) && readdirSync(root).length > 0) {
    console.error(`${root} isn't empty.`);
    process.exit(1);
}

const files = {
    'README.md': '# Greeter\n\nA tiny module the LAD Stack runner fixture builds on.\n',
    'package.json': `${JSON.stringify({ name: 'greeter', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
    'src/greet.mjs': "export function greet(name) {\n    return `Hello, ${name}.`;\n}\n",
    'test/greet.test.mjs': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { greet } from '../src/greet.mjs';\n\ntest('greets by name', () => {\n    assert.equal(greet('Ada'), 'Hello, Ada.');\n});\n",
    'docs/spec.md': [
        '# Farewell',
        '',
        'The greeter can also say goodbye.',
        '',
        '- **R-1.** `farewell(name)` returns `Goodbye, <name>.` for a caller who passes a name.',
        '- **R-2.** `farewell` trims the name, and throws a `RangeError` when the trimmed name is empty, so no caller gets `Goodbye, .`.',
        '',
    ].join('\n'),
    'ladstack.json': `${JSON.stringify({
        gate: ['node --test'],
        defaultProfile: 'anthropic-opus-5.5',
        requirementTests: { paths: ['test'], tag: '\\[{id}\\]', run: 'node --test --test-name-pattern="{idsPattern}"' },
    }, null, 2)}\n`,
    '.gitignore': 'node_modules/\n',
};

for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
}

const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });

git('init', '--quiet', '--initial-branch=main');
git('add', '--all');
git('commit', '--quiet', '-m', ':tada: Start the greeter');
git('branch', 'develop');
git('switch', '--quiet', 'develop');

console.log(`Created ${root} on develop. Run: lad run fixtures/runner/farewell.json --repo ${root}`);
