import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { before, describe, it } from 'node:test';
import { readBenchFile } from '../src/bench.ts';
import { isRunnable, validatePunchListText } from '../src/punch-list.ts';

interface Planted {
    id: string;
    file: string;
    lines: [number, number];
    snippet: string;
}

interface Guestbook {
    createBook: () => { entries: { name: string }[]; count: number };
    sign: (book: unknown, name: string) => unknown;
    rename: (book: unknown, from: string, to: string) => void;
    remove: (book: unknown, name: string, actor: unknown) => void;
}

const repositoryRoot = new URL('../../', import.meta.url);
const planted = (JSON.parse(readFileSync(new URL('fixtures/review-recall/planted.json', repositoryRoot), 'utf8')) as { planted: Planted[] }).planted;
const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };

function run(command: string, args: string[], cwd: string, input?: string): string {
    const result = spawnSync(command, args, { cwd, encoding: 'utf8', input, env: { ...process.env, ...identity } });
    assert.equal(result.status, 0, `${command} ${args.join(' ')}: ${result.stderr}${result.stdout}`);

    return result.stdout;
}

describe('the review-recall fixture', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'ladstack-review-fixture-'));
    let guestbook: Guestbook;

    before(async () => {
        run('node', [new URL('scripts/make-review-fixture.mjs', repositoryRoot).pathname, fixture], fixture);

        const module = join(mkdtempSync(join(tmpdir(), 'ladstack-guestbook-')), 'guestbook.mjs');
        writeFileSync(module, run('git', ['show', 'feature/guestbook:src/guestbook.mjs'], fixture));
        guestbook = await import(pathToFileURL(module).href) as Guestbook;
    });

    it('passes its own done gate with the defects in place, so only a review can find them', () => {
        run('git', ['switch', '--quiet', 'feature/guestbook'], fixture);
        run('node', ['--test'], fixture);
        run('git', ['switch', '--quiet', 'develop'], fixture);
    });

    it('writes a bench file for lad bench with the five defects, kept out of git', () => {
        const { bench, problems } = readBenchFile(join(fixture, 'bench.json'));

        assert.deepEqual(problems, []);
        assert.deepEqual(bench?.cases[0]?.expected.map((defect) => defect.id), planted.map((defect) => defect.id));
        assert.equal(bench?.cases[0]?.to, run('git', ['rev-parse', 'feature/guestbook'], fixture).trim());
        assert.equal(run('git', ['status', '--porcelain'], fixture), '');
    });

    it('keeps the list of planted defects in agreement with the files', () => {
        for (const defect of planted) {
            const lines = run('git', ['show', `feature/guestbook:${defect.file}`], fixture).split('\n').slice(defect.lines[0] - 1, defect.lines[1]);

            assert.ok(lines.some((line) => line.includes(defect.snippet)), `${defect.id}: lines ${defect.lines.join(' to ')} of ${defect.file} don't hold "${defect.snippet}"`);
        }
    });

    it('holds each planted defect in the code', () => {
        const { createBook, sign, rename, remove } = guestbook;

        const blank = createBook();
        sign(blank, '   ');
        assert.deepEqual(blank.entries, [{ name: '' }], 'P1: sign accepts a blank name');

        const renamed = createBook();
        sign(renamed, 'Ada');
        sign(renamed, 'Grace');
        assert.throws(() => rename(renamed, 'Ada', 'Grace'));
        assert.deepEqual(renamed.entries, [{ name: 'Grace' }], 'P3: a refused rename loses the entry');

        const removed = createBook();
        sign(removed, 'Ada');
        remove(removed, 'Ada', { role: 'guest' });
        assert.deepEqual(removed.entries, [], 'P4: a guest removes an entry');
        assert.equal(removed.count, 1, 'P5: the count stays at 1 with no entries');
    });

    it('has a punch list that is ready to run against it', () => {
        const report = validatePunchListText(readFileSync(new URL('fixtures/runner/guestbook-review.json', repositoryRoot), 'utf8'), { repositoryRoot: fixture, defaultProfile: 'anthropic-opus-5.5' });

        assert.deepEqual(report.findings, []);
        assert.equal(isRunnable(report), true);
    });

    it('scores a scorecard against the planted defects', () => {
        const finding = (title: string, location: string) => ({ id: 'F-1', proofTest: null, lens: 'SECURITY', severity: 'high', conditions: 'none', likelihood: 'routine', confidence: 'confirmed', title, location, fixed: true, task: 'review' });
        const card = {
            findings: [
                finding('remove lets any actor delete an entry; it never checks the admin role.', 'src/guestbook.mjs:41'),
                finding('The blank-name test passes when sign throws nothing.', 'test/guestbook.test.mjs:15'),
                finding('clean() converts null to the string "null".', 'src/guestbook.mjs:6'),
            ],
        };
        const output = run('node', [new URL('scripts/score-review-fixture.mjs', repositoryRoot).pathname], fixture, JSON.stringify(card));

        assert.match(output, /Review recall: 2 of 5 planted defects found\./);
        assert.match(output, /- found {3}P4 /);
        assert.match(output, /- found {3}P2 /);
        assert.match(output, /- missed {2}P1 /);
        assert.match(output, /Other findings: 1\./);
    });
});
